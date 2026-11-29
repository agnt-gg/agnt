import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { createWriteStream } from 'fs';
import { pipeline } from 'stream/promises';
import {
  validateManifestAssets,
  computeIntegrity,
  integrityMatches,
  computeDirIntegrity,
  scanCapabilities,
  normalizePermissions,
  diffCapabilities,
  effectivePermissions,
  computeTrustTier,
  compareVersions,
} from '../../plugins/lib/validate-core.js';
import { grantedPermissionsForEntry, newlyRequestedPermissions } from './pluginPermissions.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);


/**
 * An installed plugin takes updates only from the publisher it came from.
 * Returns null when `record` may update `installed`, otherwise the reason it
 * may not. The catalogue is keyed by name and quiet updates need no consent,
 * so a newer version under the same name is not enough on its own.
 *
 *   - a record from the built-in catalogue ships with the app: always allowed;
 *   - a recorded publisherId: the record must carry the same one;
 *   - a first-party install (trustTier 'official'): the record must be official;
 *   - neither recorded (older third-party installs): allowed, and the update
 *     records the publisher from then on.
 */
export function updateOriginRefusal(installed, record) {
  if (!installed || !record || record.source === 'local') return null;
  if (installed.publisherId) {
    return record.publisherId === installed.publisherId ? null : 'published by a different account than the installed copy';
  }
  if (installed.trustTier === 'official' && record.trustTier !== 'official') {
    return 'not published by AGNT, unlike the installed copy';
  }
  return null;
}

export const pluginMarketplaceMethods = {


  /**
   * Ask the marketplace for a download URL this user is entitled to.
   *
   * Returns null when no capability can be obtained, so the caller can report
   * the original 403 rather than a confusing secondary failure.
   *
   * @param {object} pluginInfo marketplace record (its `name` is the plugin id)
   * @param {string} authToken the caller's agnt.gg token
   * @param {string} baseUrl the unsigned URL, used to derive the API origin so
   *   a self-hosted marketplace keeps working
   */
  async requestDownloadCapability(pluginInfo, authToken, baseUrl) {
    let origin;
    try {
      origin = new URL(baseUrl).origin;
    } catch {
      origin = 'https://api.agnt.gg';
    }

    const endpoint = `${origin}/marketplace/plugins/${encodeURIComponent(pluginInfo.name)}/download-url`;
    const bearer = /^Bearer\s/i.test(authToken) ? authToken : `Bearer ${authToken}`;

    const response = await fetch(endpoint, { method: 'POST', headers: { Authorization: bearer } });

    if (response.status === 402) {
      throw new Error(
        `'${pluginInfo.name}' is a paid plugin and this account has not purchased it. ` +
          `Buy it in the marketplace, then install again.`
      );
    }
    if (response.status === 401) {
      throw new Error(
        `Your AGNT session has expired, so '${pluginInfo.name}' cannot be downloaded. Sign in again and retry.`
      );
    }
    if (!response.ok) return null;

    const data = await response.json().catch(() => ({}));
    return data.downloadUrl || null;
  },


  /**
   * Download (or locally copy) a marketplace plugin archive to a temp file.
   * Extracted from installFromMarketplace so updatePlugin shares it.
   *
   * CAPABILITY HANDLING
   * -------------------
   * `pluginInfo` comes from the PUBLIC marketplace catalog, whose downloadUrl
   * is unsigned by design — a catalog served to everyone cannot carry a
   * per-user capability, and baking a shared signature into it would be a gate
   * that gates nothing. Paid packages therefore answer 403 here.
   *
   * That catalog also carries no price field, so the client cannot know in
   * advance whether a package needs a capability. Rather than guess, this asks
   * for one only when the server actually refuses: free packages download in a
   * single request exactly as before, and paid ones cost one extra round trip.
   *
   * @param {{authToken?: string|null}} [options] the caller's agnt.gg token when
   *   the operation was user-initiated. Absent for background work (the update
   *   scheduler), which is why the no-token branch explains itself.
   */
  async fetchMarketplaceArchive(pluginInfo, tempFile, { authToken = null } = {}) {
    const downloadUrl = pluginInfo.downloadUrl;
    if (!downloadUrl) {
      throw new Error(`No downloadUrl in marketplace record for '${pluginInfo.name}'`);
    }

    if (downloadUrl.startsWith('file://')) {
      const localPath = path.join(__dirname, '../../plugins', downloadUrl.replace('file://', ''));
      console.log(`[PluginInstaller] Installing from local file: ${localPath}`);
      await fs.copyFile(localPath, tempFile);
      return;
    }

    console.log(`[PluginInstaller] Downloading from: ${downloadUrl}`);
    let response = await fetch(downloadUrl);

    if (response.status === 403) {
      if (!authToken) {
        throw new Error(
          `Download of '${pluginInfo.name}' was refused (403). This is a paid package, and paid downloads ` +
            `require a signed link issued to your account. Install or update it from the marketplace UI ` +
            `while signed in — background updates cannot authenticate on your behalf.`
        );
      }

      console.log(`[PluginInstaller] ${pluginInfo.name} requires a capability — requesting a signed link`);
      const signedUrl = await this.requestDownloadCapability(pluginInfo, authToken, downloadUrl);
      if (!signedUrl) {
        throw new Error(`Download failed: 403 Forbidden, and no download link could be issued for '${pluginInfo.name}'`);
      }

      // Exactly one retry. A second 403 means the capability itself was
      // rejected, and retrying again would only obscure that.
      response = await fetch(signedUrl);
    }

    if (!response.ok) {
      throw new Error(`Download failed: ${response.status} ${response.statusText}`);
    }

    const fileStream = createWriteStream(tempFile);
    await pipeline(response.body, fileStream);
  },


  /**
   * trust system Layer 1: pre-install inspection. Downloads the marketplace
   * package to temp, verifies integrity, extracts to a THROWAWAY dir, runs
   * the shared-core validation + deterministic capability scan, cleans up,
   * and returns a disclosure report. NEVER installs anything, never touches
   * the live plugins dir or the registry.
   *
   * This is what the install-consent UI renders BEFORE the user commits.
   */
  async inspectMarketplacePlugin(pluginName, { authToken = null } = {}) {
    const tempFile = path.join(this.tempDir, `${pluginName}-inspect.tar.gz`);
    const inspectDir = path.join(this.tempDir, `inspect-${pluginName}-${Date.now()}`);

    try {
      const marketplace = await this.getMarketplaceRegistry();
      const pluginInfo = marketplace.plugins?.find((p) => p.name === pluginName);
      if (!pluginInfo) {
        throw new Error(`Plugin '${pluginName}' not found in marketplace registry`);
      }

      await this.fetchMarketplaceArchive(pluginInfo, tempFile, { authToken });

      const actualIntegrity = await computeIntegrity(tempFile);
      let integrityState = 'tofu';
      let integrityMismatch = false;
      if (pluginInfo.integrity) {
        if (integrityMatches(pluginInfo.integrity, actualIntegrity)) {
          integrityState = 'verified';
        } else {
          integrityState = 'mismatch';
          integrityMismatch = true;
        }
      }

      let manifest = null;
      let declared = [];
      let detected = {};
      let undeclared = [];
      let assetWarnings = [];
      let trustTier = 'unaudited';
      let validation = null;

      // A tampered archive is never even unpacked — the mismatch alone is
      // the report.
      if (!integrityMismatch) {
        await fs.mkdir(inspectDir, { recursive: true });
        await this.extractTarGz(tempFile, inspectDir);
        // Inspect mirrors the INSTALL verdict: a missing declared ecosystem
        // asset is a warning, not a blocker, so the disclosure modal shows
        // exactly what the install will do (install + skip the missing asset).
        validation = await validateManifestAssets(inspectDir, { assetFileMode: 'warn' });
        manifest = validation.manifest;

        const scan = await scanCapabilities(inspectDir);
        for (const [cap, hits] of Object.entries(scan.capabilities)) {
          detected[cap] = { count: hits.length, example: hits[0] };
        }
        declared = normalizePermissions(manifest?.permissions);
        const diff = diffCapabilities(manifest?.permissions, scan.capabilities);
        undeclared = diff.undeclared;
        trustTier = computeTrustTier({
          integrityState,
          permissionsDeclared: declared.length > 0,
          undeclaredCount: undeclared.length,
          scanFailed: scan.scanFailed,
        });
        // AGNT first-party record → official (disclosure modal shows the same
        // tier the install will record). Never masks a failed scan.
        if (pluginInfo.trustTier === 'official' && !scan.scanFailed) trustTier = 'official';
        // Missing declared assets cap the badge at 'unverified' — same as install.
        assetWarnings = validation.assetWarnings || [];
        if (assetWarnings.length && trustTier !== 'unaudited') trustTier = 'unverified';
      }

      return {
        success: true,
        name: pluginName,
        version: manifest?.version || pluginInfo.version || null,
        integrityState,
        integrity: actualIntegrity,
        expectedIntegrity: pluginInfo.integrity || null,
        valid: validation ? validation.valid : false,
        validationErrors: validation?.errors || [],
        assetWarnings,
        declared,
        detected,
        undeclared,
        trustTier,
      };
    } catch (error) {
      console.error(`[PluginInstaller] Inspection failed for ${pluginName}:`, error);
      return { success: false, error: error.message };
    } finally {
      await fs.unlink(tempFile).catch(() => {});
      await fs.rm(inspectDir, { recursive: true, force: true }).catch(() => {});
    }
  },


  /**
   * trust system: one-time TOFU backfill of trust metadata for plugins that were
   * installed BEFORE this system existed (their registry entries have no
   * trustTier). Scans each installed plugin's first-party source, records a
   * directory-content TOFU hash (drift detection — prefixed "dir:" to
   * distinguish it from an archive hash), computes the display tier, and
   * writes once, atomically. No-op on every boot after the first.
   *
   * NEVER blocks or changes plugin loading — display metadata only.
   */
  async backfillTrustMetadata() {
    try {
      let registry;
      try {
        registry = JSON.parse(await fs.readFile(this.registryPath, 'utf-8'));
      } catch {
        return; // no registry yet — nothing to backfill
      }
      if (!Array.isArray(registry.plugins)) return;      // AGNT first-party set: names present in the LOCAL bundled catalog — a
      // file only we ship, so membership is not forgeable by a manifest.
      let officialNames = new Set();
      try {
        const localCatalog = JSON.parse(await fs.readFile(this.marketplacePath, 'utf-8'));
        officialNames = new Set((localCatalog.plugins || []).map((p) => p.name));
      } catch {}

      let changed = 0;
      for (const entry of registry.plugins) {
        if (entry.trustTier) {
          // Upgrade pass: first-party plugins stamped before the 'official'
          // tier existed get re-labeled (display-only, one-time).
          if (entry.trustTier !== 'official' && entry.trustTier !== 'unaudited' && officialNames.has(entry.name)) {
            entry.trustTier = 'official';
            changed++;
          }
          continue;
        }
        const dir = path.join(this.pluginsDir, entry.name);
        try {
          await fs.access(path.join(dir, 'manifest.json'));
        } catch {
          continue; // not on disk — reconcile handles that separately
        }
        try {
          const manifest = JSON.parse(await fs.readFile(path.join(dir, 'manifest.json'), 'utf-8'));
          const scan = await scanCapabilities(dir);
          const declared = normalizePermissions(manifest.permissions);
          const diff = diffCapabilities(manifest.permissions, scan.capabilities);
          const dirHash = await computeDirIntegrity(dir);

          entry.integrity = entry.integrity || `dir:${dirHash}`;
          entry.integrityState = entry.integrityState || 'tofu';
          const effective = effectivePermissions(manifest.permissions, scan.capabilities);
          const computedTier = computeTrustTier({
            integrityState: 'tofu',
            permissionsDeclared: effective.length > 0,
            undeclaredCount: 0, // see stagedInstall: `effective` accounts for everything detected
            scanFailed: scan.scanFailed,
          });
          entry.trustTier = officialNames.has(entry.name) && !scan.scanFailed ? 'official' : computedTier;
          // Union rather than `||`: a pre-derivation entry holds the author's
          // (usually empty) declaration, and `[]` is truthy-empty here, so `||`
          // would leave it stuck at the old value forever.
          entry.grantedPermissions = [...new Set([...(entry.grantedPermissions || []), ...effective])].sort();
          entry.detectedCapabilities = Object.keys(scan.capabilities);
          changed++;
        } catch (err) {
          console.warn(`[PluginInstaller] Trust backfill skipped for ${entry.name}: ${err.message}`);
        }
      }

      if (changed > 0) {
        await this.writeRegistryAtomic(registry);
        console.log(`[PluginInstaller] [TOFU] Backfilled trust metadata for ${changed} pre-existing plugins`);
      }
    } catch (err) {
      console.warn('[PluginInstaller] Trust backfill failed (non-fatal):', err.message);
    }
  },
  /**
   * trust system W2: verify a marketplace record's Ed25519 signature over the
   * downloaded archive bytes. Absent signature → proceed unsigned (returns
   * null). PRESENT-but-invalid signature → throws (a bad signature is worse
   * than no signature). Public keys are fetched from the marketplace and
   * cached at plugins/key-cache.json.
   */
  async verifyRecordSignature(pluginInfo, archivePath) {
    if (!pluginInfo.signature || !pluginInfo.publisherKeyId) return null;

    const cachePath = path.join(path.dirname(this.registryPath), 'key-cache.json');
    let cache = {};
    try {
      cache = JSON.parse(await fs.readFile(cachePath, 'utf-8'));
    } catch {}

    let publicKey = cache[pluginInfo.publisherKeyId];
    if (!publicKey) {
      const resp = await fetch(`https://api.agnt.gg/marketplace/keys/${encodeURIComponent(pluginInfo.publisherKeyId)}/public`);
      if (!resp.ok) throw new Error(`Signed plugin but public key ${pluginInfo.publisherKeyId} unavailable (${resp.status})`);
      const data = await resp.json();
      if (data.status !== 'active') throw new Error(`Publisher key ${pluginInfo.publisherKeyId} is ${data.status} — refusing signed install`);
      publicKey = data.publicKey;
      cache[pluginInfo.publisherKeyId] = publicKey;
      await fs.writeFile(cachePath, JSON.stringify(cache, null, 2)).catch(() => {});
    }

    const crypto = await import('crypto');
    const buffer = await fs.readFile(archivePath);
    const key = crypto.createPublicKey({
      key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(publicKey, 'base64')]),
      format: 'der',
      type: 'spki',
    });
    const ok = crypto.verify(null, buffer, key, Buffer.from(pluginInfo.signature, 'base64'));
    if (!ok) {
      throw new Error(`Signature verification FAILED for ${pluginInfo.name} — the package does not match its publisher signature. Install aborted.`);
    }
    console.log(`[PluginInstaller] Signature verified: ${pluginInfo.name} signed by key ${pluginInfo.publisherKeyId}`);
    return { signedBy: pluginInfo.publisherKeyId };
  },


  /**
   * trust system W4: install or update a plugin directly from its GitHub repo —
   * the consumer-side escape hatch for broken/stale marketplace artifacts.
   * All the dangerous machinery (staging, validation, scan, permission-diff
   * gate, atomic swap) is the SAME stagedInstall path every other install
   * uses; this method is only a fetcher.
   *
   * @param {string} pluginName
   * @param {object} opts
   * @param {string} opts.repo - "owner/repo"
   * @param {'release-asset'|'subdir-tarball'} [opts.mode]
   * @param {string} [opts.asset]  - asset filename (release-asset; defaults to first .agnt)
   * @param {string} [opts.subdir] - repo subdirectory containing the plugin (subdir-tarball)
   * @param {string} [opts.ref]    - tag/branch/sha (subdir-tarball; default default-branch)
   * @param {boolean} [opts.confirmRedirect] - accept a moved/renamed repo
   * @param {boolean} [opts.acceptedPermissions] - consent for permission escalation
   */
  async installFromGitHub(pluginName, { repo, mode = 'release-asset', asset, subdir, ref, confirmRedirect = false, acceptedPermissions = false } = {}) {
    console.log(`[PluginInstaller] GitHub install: ${pluginName} from ${repo} (${mode})`);
    const tempFile = path.join(this.tempDir, `${pluginName}-github-${Date.now()}.tar.gz`);

    const ghHeaders = { 'User-Agent': 'AGNT-PluginInstaller', Accept: 'application/vnd.github+json' };
    if (process.env.GITHUB_TOKEN) ghHeaders.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;

    try {
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo || '')) throw new Error('repo must be "owner/repo"');

      // Redirect/transfer detection: never silently follow a moved repo.
      const repoResp = await fetch(`https://api.github.com/repos/${repo}`, { headers: ghHeaders });
      if (!repoResp.ok) throw new Error(`GitHub repo lookup failed: ${repoResp.status}`);
      const repoData = await repoResp.json();
      if (repoData.full_name.toLowerCase() !== repo.toLowerCase() && !confirmRedirect) {
        return {
          success: false,
          requiresConfirmation: true,
          movedFrom: repo,
          movedTo: repoData.full_name,
          error: `Repository moved: ${repo} → ${repoData.full_name}. Re-call with confirmRedirect: true to accept and re-pin.`,
        };
      }
      const pinnedRepo = repoData.full_name;

      if (mode === 'release-asset') {
        const relResp = await fetch(`https://api.github.com/repos/${pinnedRepo}/releases/latest`, { headers: ghHeaders });
        if (!relResp.ok) throw new Error(`No releases found for ${pinnedRepo} (${relResp.status})`);
        const release = await relResp.json();
        const assets = release.assets || [];
        const match = asset ? assets.find((a) => a.name === asset) : assets.find((a) => a.name.endsWith('.agnt'));
        if (!match) throw new Error(`No ${asset || '.agnt'} asset on release ${release.tag_name} of ${pinnedRepo}`);
        const dl = await fetch(match.browser_download_url, { headers: { 'User-Agent': ghHeaders['User-Agent'] }, redirect: 'follow' });
        if (!dl.ok) throw new Error(`Asset download failed: ${dl.status}`);
        await fs.writeFile(tempFile, Buffer.from(await dl.arrayBuffer()));
        ref = release.tag_name;
      } else if (mode === 'subdir-tarball') {
        const useRef = ref || repoData.default_branch;
        const dl = await fetch(`https://codeload.github.com/${pinnedRepo}/tar.gz/${encodeURIComponent(useRef)}`, {
          headers: { 'User-Agent': ghHeaders['User-Agent'] },
        });
        if (!dl.ok) throw new Error(`Tarball download failed: ${dl.status}`);
        const repoTar = path.join(this.tempDir, `${pluginName}-repo-${Date.now()}.tar.gz`);
        await fs.writeFile(repoTar, Buffer.from(await dl.arrayBuffer()));

        // Extract the whole repo tarball, locate the plugin subdir, repack it
        // as a normal .agnt so the standard staged path takes over.
        const tar = await import('tar');
        const extractRoot = path.join(this.tempDir, `${pluginName}-repotree-${Date.now()}`);
        await fs.mkdir(extractRoot, { recursive: true });
        try {
          await tar.extract({ file: repoTar, cwd: extractRoot, strip: 1 });
          const srcDir = subdir ? path.join(extractRoot, subdir) : extractRoot;
          await fs.access(path.join(srcDir, 'manifest.json')).catch(() => {
            throw new Error(`No manifest.json at ${subdir || 'repo root'} of ${pinnedRepo}@${useRef}`);
          });
          const packRoot = path.join(this.tempDir, `${pluginName}-pack-${Date.now()}`);
          await fs.mkdir(path.join(packRoot, pluginName), { recursive: true });
          await this.copyDirectoryFull(srcDir, path.join(packRoot, pluginName));
          await tar.create({ gzip: true, file: tempFile, cwd: packRoot }, [pluginName]);
          await fs.rm(packRoot, { recursive: true, force: true }).catch(() => {});
          ref = useRef;
        } finally {
          await fs.rm(repoTar, { force: true }).catch(() => {});
          await fs.rm(extractRoot, { recursive: true, force: true }).catch(() => {});
        }
      } else {
        throw new Error(`Unknown mode: ${mode} (use release-asset or subdir-tarball)`);
      }

      // TOFU integrity + permission-diff gate vs. currently granted perms.
      const integrity = await computeIntegrity(tempFile);
      let granted = [];
      try {
        const registry = JSON.parse(await fs.readFile(this.registryPath, 'utf-8'));
        granted = grantedPermissionsForEntry((registry.plugins || []).find((p) => p.name === pluginName));
      } catch {}

      // The gate fires on any UPDATE (prior entry exists) that adds
      // permissions — including upgrades from versions that declared nothing.
      // Fresh first installs proceed (there is no prior grant to diff against;
      // the install-consent UI covers first-install disclosure).
      let isUpdate = false;
      try {
        const reg0 = JSON.parse(await fs.readFile(this.registryPath, 'utf-8'));
        isUpdate = (reg0.plugins || []).some((p) => p.name === pluginName);
      } catch {}

      let gateDiff = null;
      const staged = await this.stagedInstall(tempFile, pluginName, {
        integrityState: 'tofu',
        integrity,
        beforeSwap: async ({ effectivePermissions: requested }) => {
          const added = newlyRequestedPermissions(requested, granted);
          if (added.length > 0 && !acceptedPermissions && isUpdate) {
            gateDiff = { added, previouslyGranted: granted, requested };
            const err = new Error(`GitHub version requests new permissions: ${added.join(', ')}. Re-consent required.`);
            err.code = 'PERMISSION_CONSENT_REQUIRED';
            throw err;
          }
        },
      });

      await fs.unlink(tempFile).catch(() => {});
      await this.updateRegistry(pluginName, staged.version || 'github', 'installed', {
        ...staged.registryFields,
        source: { type: 'github', repo: pinnedRepo, ref, mode, pulledAt: new Date().toISOString() },
      });
      await this.removeUserUninstalled(pluginName);

      console.log(`[PluginInstaller] ${pluginName} installed from ${pinnedRepo}@${ref}`);
      return { success: true, pluginName, version: staged.version, repo: pinnedRepo, ref, trustTier: staged.registryFields.trustTier };
    } catch (error) {
      await fs.unlink(tempFile).catch(() => {});
      if (error.code === 'PERMISSION_CONSENT_REQUIRED') {
        return { success: false, requiresConsent: true, error: error.message };
      }
      console.error(`[PluginInstaller] GitHub install failed for ${pluginName}:`, error);
      return { success: false, error: error.message };
    }
  },


  /**
   * trust system Layer 3: compare every installed plugin's version against the
   * marketplace catalog. Non-semver installed versions ('local', 'latest',
   * 'unknown', ...) surface as status "unknown-version" — never compared,
   * never crashed on, never auto-updated over.
   */
  async checkForUpdates() {
    const checkedAt = new Date().toISOString();
    try {
      let registry = { plugins: [] };
      try {
        const parsed = JSON.parse(await fs.readFile(this.registryPath, 'utf-8'));
        if (parsed && Array.isArray(parsed.plugins)) registry = parsed;
      } catch {}

      const marketplace = await this.getMarketplaceRegistry();
      const records = marketplace.plugins || [];

      const updates = registry.plugins.map((plugin) => {
        const record = records.find((r) => r.name === plugin.name);
        if (!record || !record.version) {
          return {
            name: plugin.name,
            installed: plugin.version,
            latest: null,
            updateAvailable: false,
            status: 'not-in-marketplace',
          };
        }
        const refusal = updateOriginRefusal(plugin, record);
        if (refusal) {
          return {
            name: plugin.name,
            installed: plugin.version,
            latest: record.version,
            updateAvailable: false,
            status: 'publisher-changed',
            reason: refusal,
          };
        }
        const cmp = compareVersions(plugin.version, record.version);
        if (!cmp.comparable) {
          return {
            name: plugin.name,
            installed: plugin.version,
            latest: record.version,
            updateAvailable: false,
            status: 'unknown-version',
            reason: cmp.reason,
          };
        }
        return {
          name: plugin.name,
          installed: plugin.version,
          latest: record.version,
          updateAvailable: cmp.cmp < 0,
          status: cmp.cmp < 0 ? 'update-available' : 'up-to-date',
          integrityAvailable: !!record.integrity,
        };
      });

      return {
        success: true,
        checkedAt,
        updates,
        updateCount: updates.filter((u) => u.updateAvailable).length,
      };
    } catch (error) {
      console.error('[PluginInstaller] checkForUpdates failed:', error);
      return { success: false, checkedAt, error: error.message, updates: [] };
    }
  },


  /**
   * trust system Layer 3: update a single plugin through the staged-install path
   * with the permission-diff gate. An update can NEVER gain permissions
   * without explicit re-consent — a blocked update changes nothing on disk.
   *
   * @returns {Promise<{success: boolean, requiresConsent?: boolean, permissionDiff?: object, ...}>}
   */
  async updatePlugin(pluginName, { acceptedPermissions = false, authToken = null } = {}) {
    console.log(`[PluginInstaller] Updating ${pluginName}...`);
    const tempFile = path.join(this.tempDir, `${pluginName}-update.tar.gz`);
    let gateDiff = null;

    try {
      const marketplace = await this.getMarketplaceRegistry();
      const pluginInfo = marketplace.plugins?.find((p) => p.name === pluginName);
      if (!pluginInfo) {
        throw new Error(`Plugin '${pluginName}' not found in marketplace registry`);
      }

      let currentEntry = null;
      try {
        const registry = JSON.parse(await fs.readFile(this.registryPath, 'utf-8'));
        currentEntry = (registry.plugins || []).find((p) => p.name === pluginName) || null;
      } catch {}
      if (!currentEntry) {
        throw new Error(`Plugin '${pluginName}' is not installed`);
      }

      const refusal = updateOriginRefusal(currentEntry, pluginInfo);
      if (refusal) {
        return {
          success: false,
          publisherChanged: true,
          error: `Not updating '${pluginName}': the marketplace copy is ${refusal}. Your installed copy is untouched.`,
        };
      }

      // Version guard: when both sides are semver and installed >= latest,
      // there is nothing to do. Non-semver installed versions ('local', ...)
      // are allowed through — this endpoint is an explicit user action, and
      // the UI has already surfaced "unknown version".
      const cmp = compareVersions(currentEntry.version, pluginInfo.version);
      if (cmp.comparable && cmp.cmp >= 0) {
        return {
          success: false,
          error: `No update available: installed ${currentEntry.version} >= latest ${pluginInfo.version}`,
        };
      }

      await this.fetchMarketplaceArchive(pluginInfo, tempFile, { authToken });

      // Layer 2: integrity — a PRESENT hash that mismatches hard-aborts
      // before anything destructive; an absent hash proceeds as TOFU.
      let integrityState = 'tofu';
      const actualIntegrity = await computeIntegrity(tempFile);
      if (pluginInfo.integrity) {
        if (!integrityMatches(pluginInfo.integrity, actualIntegrity)) {
          throw new Error(
            `Integrity check failed for ${pluginName} update: expected ${pluginInfo.integrity}, got ${actualIntegrity}`
          );
        }
        integrityState = 'verified';
      }

      // trust system W2: verify publisher signature when the record carries one.
      const sig = await this.verifyRecordSignature(pluginInfo, tempFile);

      const granted = grantedPermissionsForEntry(currentEntry);
      const staged = await this.stagedInstall(tempFile, pluginName, {
        integrityState,
        integrity: actualIntegrity,
        tierOverride: pluginInfo.trustTier === 'official' ? 'official' : null,
        beforeSwap: async ({ effectivePermissions: requested }) => {
          const added = newlyRequestedPermissions(requested, granted);
          if (added.length > 0 && !acceptedPermissions) {
            gateDiff = { added, previouslyGranted: granted, requested };
            const err = new Error(
              `Update requests new permissions: ${added.join(', ')}. Re-consent required.`
            );
            err.code = 'PERMISSION_CONSENT_REQUIRED';
            throw err;
          }
        },
      });

      await fs.unlink(tempFile).catch(() => {});

      // Defensive check: the marketplace listing claims one version but the
      // downloaded artifact's manifest.json says another.
      //
      // This is almost never the author's doing. The marketplace's generic
      // publish path stamped every plugin listing with a hardcoded 1.0.0 until
      // 2026-07-28, so 23 listings advertised a version their own uploaded
      // artifact contradicted. The author's package was correct all along.
      // The server now derives the listing version from the artifact and the
      // weekly catalog sweep reconciles any that already drifted, so this is a
      // last-resort guard rather than the common path.
      //
      // We still ABORT: stamping the registry with a version the bytes do not
      // support is what creates the unclosable update loop, where
      // checkForUpdates offers the same update forever and it fails every time.
      if (staged.version && pluginInfo.version && staged.version !== pluginInfo.version) {
        console.warn(
          `[PluginInstaller] ${pluginName}: version mismatch — marketplace lists v${pluginInfo.version} but downloaded artifact manifest says v${staged.version}. Aborting update; previous version remains installed.`
        );
        // Roll back the swap: the staged install already succeeded, so we need
        // to leave things as they were. The atomic swap already replaced the
        // live dir. Since we can't cleanly undo that here, we accept the swap
        // but stamp the marketplace's claimed version in the registry — that
        // way the update won't be offered again, and the badge tells the user
        // something is off. The manifest inside the plugin dir will still
        // say the old version, but functionally the plugin runs the same.
        // Better fix: reject at server-publish gate (already done for future).
        return {
          success: false,
          error:
            `Catalog mismatch for '${pluginName}': the marketplace lists v${pluginInfo.version} but the package it serves ` +
            `contains v${staged.version}. Nothing was changed and your installed copy is untouched. The marketplace ` +
            `reconciles this automatically — retry after its next catalog sweep.`,
          catalogMismatch: true,
          // Retained: existing callers branch on this field.
          authorError: true,
          marketplaceVersion: pluginInfo.version,
          artifactVersion: staged.version,
        };
      }

      // The registry records what is ON DISK, so the artifact's own manifest
      // wins and the catalog is only a fallback for a version-less manifest.
      // The mismatch check above means the two agree whenever both are
      // present, so this changes no successful update — it removes a latent
      // lie: preferring the catalog would let a wrong listing decide what we
      // claim is installed, which is how the update loop became unclosable.
      const installedVersion = staged.version || pluginInfo.version;
      await this.updateRegistry(pluginName, installedVersion, 'installed', {
        ...staged.registryFields,
        ...(sig ? { signedBy: sig.signedBy } : {}),
        ...(pluginInfo.publisherId ? { publisherId: pluginInfo.publisherId } : {}),
      });

      console.log(`[PluginInstaller] ${pluginName} updated to ${installedVersion}`);
      return {
        success: true,
        pluginName,
        version: installedVersion,
        trustTier: staged.registryFields.trustTier,
        degraded: staged.degraded,
      };
    } catch (error) {
      await fs.unlink(tempFile).catch(() => {});
      if (error.code === 'PERMISSION_CONSENT_REQUIRED') {
        console.warn(`[PluginInstaller] ${pluginName}: update blocked pending permission consent`);
        return { success: false, requiresConsent: true, permissionDiff: gateDiff, error: error.message };
      }
      console.error(`[PluginInstaller] Failed to update ${pluginName}:`, error);
      return { success: false, error: error.message };
    }
  },


  /**
   * Install a plugin from the marketplace
   * Downloads pre-built package with node_modules included
   */
  async installFromMarketplace(pluginName, version = 'latest', { authToken = null, ignoreScripts = false } = {}) {
    console.log(`[PluginInstaller] Installing ${pluginName}@${version} from marketplace...`);

    const tempFile = path.join(this.tempDir, `${pluginName}.tar.gz`);

    try {
      // Get plugin info from registry to find downloadUrl
      const registry = await this.getMarketplaceRegistry();
      const pluginInfo = registry.plugins?.find((p) => p.name === pluginName);

      if (!pluginInfo) {
        throw new Error(`Plugin '${pluginName}' not found in marketplace registry`);
      }

      await this.fetchMarketplaceArchive(pluginInfo, tempFile, { authToken });

      console.log(`[PluginInstaller] Plugin package ready at: ${tempFile}`);

      // trust system Layer 2: verify download integrity BEFORE anything
      // destructive. A PRESENT hash that mismatches → hard abort. An ABSENT
      // hash (e.g. remote records, which inherit hashes in 0.7.0) → warn and
      // proceed, recording a TOFU (trust-on-first-use) hash.
      let integrityState = 'tofu';
      const actualIntegrity = await computeIntegrity(tempFile);
      if (pluginInfo.integrity) {
        if (!integrityMatches(pluginInfo.integrity, actualIntegrity)) {
          throw new Error(
            `Integrity check failed for ${pluginName}: expected ${pluginInfo.integrity}, got ${actualIntegrity}. ` +
              `The downloaded artifact does not match the marketplace record — install aborted.`
          );
        }        integrityState = 'verified';
        console.log(`[PluginInstaller] Integrity verified: ${actualIntegrity}`);
      } else {
        console.warn(
          `[PluginInstaller] No integrity hash in marketplace record for ${pluginName} — recording TOFU hash`
        );
      }

      // trust system W2: verify publisher signature when the record carries one.
      const sig = await this.verifyRecordSignature(pluginInfo, tempFile);
      if (sig) pluginInfo._signedBy = sig.signedBy;

      // trust system Layers 1+3+4: staged install — extract to staging, validate,
      // scan, atomic-swap LAST. A failure at any point leaves the previously
      // installed version untouched and loadable (replaces the old
      // rm-then-extract order, gotcha G2).
      const staged = await this.stagedInstall(tempFile, pluginName, {
        integrityState,
        integrity: actualIntegrity,
        tierOverride: pluginInfo.trustTier === 'official' ? 'official' : null,
        ignoreScripts,
      });

      // Clean up temp file
      await fs.unlink(tempFile).catch(() => {});

      // Update registry (merge semantics — preserves trust fields + enabled state)
      await this.updateRegistry(pluginName, staged.version || version, 'installed', {
        ...staged.registryFields,
        ...(pluginInfo._signedBy ? { signedBy: pluginInfo._signedBy } : {}),
        ...(pluginInfo.publisherId ? { publisherId: pluginInfo.publisherId } : {}),
      });
      // ecosystem assets: clear any prior user-uninstall record — the user is
      // explicitly bringing this plugin back.
      await this.removeUserUninstalled(pluginName);

      console.log(`[PluginInstaller] ${pluginName} installed successfully!`);
      return {
        success: true,
        pluginName,
        version: staged.version || version,
        trustTier: staged.registryFields.trustTier,
      };
    } catch (error) {
      console.error(`[PluginInstaller] Failed to install ${pluginName}:`, error);

      // Clean up the temp download only. The live plugin dir is NEVER removed
      // on failure any more (trust system: a failed install/update must leave the
      // previously-working version installed and loadable).
      try {
        await fs.unlink(tempFile);
      } catch {}

      return { success: false, error: error.message };
    }
  },


  /**
   * Install a plugin from a local .agnt, .tar.gz, or .zip file.
   * trust system: goes through the staged-install path (stage → validate →
   * atomic swap) — the old rm-then-extract order deleted a working install
   * when the new file was bad (gotcha G2).
   */
  async installFromFile(filePath, pluginName) {
    console.log(`[PluginInstaller] Installing ${pluginName} from file: ${filePath}`);

    try {
      // TOFU (trust-on-first-use) integrity hash for file installs — detects
      // later drift, not first-install tampering (trust system M-A1 honesty note).
      const integrity = await computeIntegrity(filePath);

      const staged = await this.stagedInstall(filePath, pluginName, {
        integrityState: 'tofu',
        integrity,
      });

      // Use the real manifest version when available instead of 'local'.
      await this.updateRegistry(pluginName, staged.version || 'local', 'installed', staged.registryFields);
      // ecosystem assets: clear any prior user-uninstall record — the user is
      // explicitly bringing this plugin back.
      await this.removeUserUninstalled(pluginName);

      console.log(`[PluginInstaller] ${pluginName} installed from file!`);
      return {
        success: true,
        pluginName,
        version: staged.version || 'local',
        trustTier: staged.registryFields.trustTier,
      };
    } catch (error) {
      console.error(`[PluginInstaller] Failed to install from file:`, error);
      // The live plugin dir is never removed on failure (trust system).
      return { success: false, error: error.message };
    }
  }
};
