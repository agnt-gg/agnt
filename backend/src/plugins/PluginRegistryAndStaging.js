import fs from 'fs/promises';
import path from 'path';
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
import { catalogPresentation } from './catalogPresentation.js';

function safeParseArray(v) {
  if (Array.isArray(v)) return v;
  if (typeof v !== 'string') return null;
  try {
    const parsed = JSON.parse(v);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function safeParseObject(v) {
  if (v && typeof v === 'object') return v;
  if (typeof v !== 'string') return null;
  try {
    const parsed = JSON.parse(v);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export const pluginRegistryAndStagingMethods = {


  async readRegistryForDefaults() {
    try {
      const registry = JSON.parse(await fs.readFile(this.registryPath, 'utf-8')) || {};
      return {
        defaultsSeeded: Array.isArray(registry.defaultsSeeded) ? registry.defaultsSeeded : [],
        userUninstalled: Array.isArray(registry.userUninstalled) ? registry.userUninstalled : [],
      };
    } catch {
      return { defaultsSeeded: [], userUninstalled: [] };
    }
  },


  async markDefaultSeeded(pluginName) {
    let registry = { plugins: [] };
    try {
      registry = JSON.parse(await fs.readFile(this.registryPath, 'utf-8')) || registry;
    } catch {}
    if (!Array.isArray(registry.plugins)) registry.plugins = [];
    if (!Array.isArray(registry.defaultsSeeded)) registry.defaultsSeeded = [];
    if (registry.defaultsSeeded.includes(pluginName)) return;
    registry.defaultsSeeded.push(pluginName);
    await this.writeRegistryAtomic(registry);
  },


  /**
   * ecosystem assets: Read the list of plugin names the user has explicitly uninstalled.
   * Stored in registry.json as `userUninstalled: [pluginName, ...]`.
   * Honored by installBundledPlugins so manually-removed plugins don't respawn.
   */
  async getUserUninstalledList() {
    try {
      const content = await fs.readFile(this.registryPath, 'utf-8');
      const registry = JSON.parse(content);
      return Array.isArray(registry?.userUninstalled) ? registry.userUninstalled : [];
    } catch {
      return [];
    }
  },


  async addUserUninstalled(pluginName) {
    let registry = { plugins: [], userUninstalled: [] };
    try {
      const content = await fs.readFile(this.registryPath, 'utf-8');
      registry = JSON.parse(content) || registry;
    } catch {}
    if (!Array.isArray(registry.plugins)) registry.plugins = [];
    if (!Array.isArray(registry.userUninstalled)) registry.userUninstalled = [];
    if (!registry.userUninstalled.includes(pluginName)) {
      registry.userUninstalled.push(pluginName);
    }
    await this.writeRegistryAtomic(registry);
  },


  async removeUserUninstalled(pluginName) {
    let registry = { plugins: [], userUninstalled: [] };
    try {
      const content = await fs.readFile(this.registryPath, 'utf-8');
      registry = JSON.parse(content) || registry;
    } catch {}
    if (!Array.isArray(registry.userUninstalled)) return;
    registry.userUninstalled = registry.userUninstalled.filter((n) => n !== pluginName);
    await this.writeRegistryAtomic(registry);
  },


  // ==========================================================================
  // trust system: registry hardening, staged installs, updates
  // ==========================================================================

  /**
   * trust system G3: atomic registry write. Write to a temp file, keep one
   * backup generation of the last-known-good registry, then rename over the
   * real path (atomic on the same volume). A crash mid-write can no longer
   * corrupt the fleet's source of truth.
   */
  async writeRegistryAtomic(registry) {
    const tmpPath = `${this.registryPath}.tmp`;
    const bakPath = `${this.registryPath}.bak`;
    await fs.writeFile(tmpPath, JSON.stringify(registry, null, 2));
    try {
      await fs.copyFile(this.registryPath, bakPath);
    } catch {
      // No existing registry yet (first run) — nothing to back up.
    }
    await fs.rename(tmpPath, this.registryPath);
  },


  /**
   * trust system: sweep leftover staging/retired directories from interrupted
   * installs. Called at startup. Staging dirs live in .temp (crash before
   * swap); .retired-* dirs live in the plugins dir (Windows file locks kept
   * a previous swap from deleting them).
   */
  async sweepStaleInstallArtifacts() {
    try {
      const tempEntries = await fs.readdir(this.tempDir, { withFileTypes: true });
      for (const entry of tempEntries) {
        if (entry.isDirectory() && entry.name.startsWith('staging-')) {
          console.warn(`[PluginInstaller] Sweeping stale staging dir: ${entry.name}`);
          await fs.rm(path.join(this.tempDir, entry.name), { recursive: true, force: true }).catch(() => {});
        }
      }
    } catch {}
    try {
      const pluginEntries = await fs.readdir(this.pluginsDir, { withFileTypes: true });
      for (const entry of pluginEntries) {
        if (entry.isDirectory() && entry.name.startsWith('.retired-')) {
          console.warn(`[PluginInstaller] Sweeping retired dir: ${entry.name}`);
          await fs.rm(path.join(this.pluginsDir, entry.name), { recursive: true, force: true }).catch(() => {});
        }
      }
    } catch {}
  },


  /**
   * Recursively copy a directory INCLUDING node_modules (unlike the legacy
   * copyDirectory). Used only by the degraded copy-over path of atomicSwap.
   */
  async copyDirectoryFull(src, dest) {
    await fs.mkdir(dest, { recursive: true });
    const entries = await fs.readdir(src, { withFileTypes: true });
    for (const entry of entries) {
      const srcPath = path.join(src, entry.name);
      const destPath = path.join(dest, entry.name);
      if (entry.isDirectory()) {
        await this.copyDirectoryFull(srcPath, destPath);
      } else {
        await fs.copyFile(srcPath, destPath);
      }
    }
  },


  /**
   * Rename with bounded retry. Windows can hold EPERM/EBUSY locks on the live
   * plugin dir because the running server has import()-ed files from it.
   */
  async renameWithRetry(from, to, pluginName, phase, attempts = 3) {
    let lastErr;
    for (let i = 0; i < attempts; i++) {
      try {
        await fs.rename(from, to);
        return;
      } catch (err) {
        lastErr = err;
        if (!['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'].includes(err.code)) throw err;
        console.warn(
          `[PluginInstaller] ${pluginName}: ${phase} rename locked (${err.code}), retry ${i + 1}/${attempts}...`
        );
        await new Promise((r) => setTimeout(r, 250 * (i + 1)));
      }
    }
    throw lastErr;
  },


  /**
   * trust system Layer 3 prerequisite: atomic swap of a fully-validated staging
   * dir into the live plugin path.
   *
   *   live → .retired-<name>-<ts>   (rename, retried)
   *   staging → live                (rename, retried; rolled back on failure)
   *   delete retired                (best-effort; boot sweep catches orphans)
   *
   * Degraded path: if the live dir is lock-pinned and cannot be renamed even
   * after retries, the staged tree is copied over it in place (logged loudly;
   * not atomic, but the staged tree is already fully validated and the
   * alternative is no update at all).
   */
  async atomicSwap(stagingPath, livePath, pluginName) {
    const retiredPath = path.join(this.pluginsDir, `.retired-${pluginName}-${Date.now()}`);
    const liveExists = await fs.access(livePath).then(() => true).catch(() => false);

    if (liveExists) {
      try {
        await this.renameWithRetry(livePath, retiredPath, pluginName, 'retire');
      } catch (err) {
        console.warn(
          `[PluginInstaller] ${pluginName}: live dir locked (${err.code}); using DEGRADED copy-over install`
        );
        await this.copyDirectoryFull(stagingPath, livePath);
        await fs.rm(stagingPath, { recursive: true, force: true }).catch(() => {});
        return { degraded: true };
      }
    }

    try {
      await this.renameWithRetry(stagingPath, livePath, pluginName, 'activate');
    } catch (err) {
      if (liveExists) {
        try {
          await fs.rename(retiredPath, livePath);
          console.warn(`[PluginInstaller] ${pluginName}: swap failed, previous version restored`);
        } catch (rollbackErr) {
          console.error(
            `[PluginInstaller] ${pluginName}: CRITICAL — rollback also failed: ${rollbackErr.message}. Previous version preserved at ${retiredPath}`
          );
        }
      }
      throw err;
    }

    if (liveExists) {
      fs.rm(retiredPath, { recursive: true, force: true }).catch(() => {});
    }
    return { degraded: false };
  },


  /**
   * trust system Layers 1+3+4: staged install. Extract to a staging dir on the
   * SAME volume, validate via the shared core, install dependencies IN
   * STAGING, run the deterministic capability scan, then atomic-swap last.
   *
   * INVARIANT (the atomic-update invariant): a failure at ANY point before the swap
   * deletes only the staging dir — the previously-installed version stays
   * on disk, registered, and loadable.
   *
   * @param {string} archivePath - .agnt/.tar.gz/.tgz/.zip package
   * @param {string} pluginName
   * @param {object} opts
   * @param {'verified'|'tofu'|'none'} [opts.integrityState]
   * @param {string|null} [opts.integrity] - SRI hash of the archive
   * @param {function|null} [opts.beforeSwap] - async hook({stagingPath, manifest,
   *   declaredPermissions, effectivePermissions, undeclared}); throw to abort
   *   with live untouched (used by the permission-diff gate). Gates must read
   *   `effectivePermissions` — `declaredPermissions` is the author's raw block
   *   and is empty for most packages, which is what made the gate inert.
   */
  async stagedInstall(archivePath, pluginName, { integrityState = 'none', integrity = null, beforeSwap = null, tierOverride = null, ignoreScripts = false } = {}) {
    const livePath = path.join(this.pluginsDir, pluginName);
    const stagingPath = path.join(this.tempDir, `staging-${pluginName}-${Date.now()}`);

    try {
      await fs.mkdir(stagingPath, { recursive: true });

      if (archivePath.endsWith('.zip')) {
        await this.extractZip(archivePath, stagingPath);
      } else if (
        archivePath.endsWith('.agnt') ||
        archivePath.endsWith('.tar.gz') ||
        archivePath.endsWith('.tgz')
      ) {
        await this.extractTarGz(archivePath, stagingPath);
      } else {
        throw new Error('Unsupported file format. Use .agnt, .tar.gz, .tgz, or .zip');
      }

      await this.ensureModuleType(stagingPath, pluginName);

      // Shared-core static validation (trust system one-core rule): manifest
      // shape, tool entryPoints, ecosystem asset files.
      // Install tolerance: tool entryPoints still hard-fail (NeuralForge
      // class — the old installer rejected those too), but a MISSING declared
      // ecosystem asset file (workflow/agent/skill/widget) is a warning, not a
      // rejection — matching the historical installer, which skipped it. This
      // is the backward-compat path for pre-trust-system packages (e.g. a
      // manifest bumped to reference a demo workflow that wasn't bundled).
      const report = await validateManifestAssets(stagingPath, { assetFileMode: 'warn' });
      if (!report.valid) {
        throw new Error(`Plugin validation failed: ${report.errors.join('; ')}`);
      }
      const assetWarnings = report.assetWarnings || [];
      if (assetWarnings.length) {
        console.warn(
          `[PluginInstaller] ${pluginName}: installing despite ${assetWarnings.length} missing declared asset(s) — they will be skipped: ${assetWarnings.join('; ')}`
        );
      }

      // Deep validation + dependency install IN STAGING — the same checks the
      // old code ran against the live dir, now run before anything goes live.
      const isValid = await this.validatePluginAt(stagingPath, pluginName, { ignoreScripts });
      if (!isValid) {
        throw new Error('Plugin validation failed');
      }

      // trust system Layer 1: deterministic capability scan (warn-grade —
      // undeclared capabilities NEVER block an install in 0.6.0).
      const scan = await scanCapabilities(stagingPath);
      const manifest = report.manifest || {};
      const declared = normalizePermissions(manifest.permissions);
      // The set this install is actually held to. Declaring is optional; the
      // scan supplies whatever the author left out, so omitting the block no
      // longer buys an exemption from consent or from the update gate.
      const effective = effectivePermissions(manifest.permissions, scan.capabilities);
      const diff = diffCapabilities(manifest.permissions, scan.capabilities);
      if (diff.undeclared.length > 0) {
        console.warn(
          `[PluginInstaller] ${pluginName}: ${diff.undeclared.join(', ')} not declared by the author — derived from the capability scan and granted explicitly`
        );
      }
      let trustTier = computeTrustTier({
        integrityState,
        permissionsDeclared: effective.length > 0,
        // Zero by construction: `effective` contains every detected capability,
        // so nothing is left unaccounted for. A missing permissions block is a
        // documentation gap, not a hole in what we grant, disclose and gate —
        // penalising it here only taught authors that the badge was noise.
        undeclaredCount: 0,
        scanFailed: scan.scanFailed,
      });
      // Tier override: AGNT first-party records are 'official' (set by the
      // bundled catalog / server publisher identity — not forgeable from a
      // plugin manifest). Never overrides a failed scan.
      if (tierOverride && !scan.scanFailed) trustTier = tierOverride;
      // A package installed with missing declared assets is never 'official'
      // or 'community' — cap it at 'unverified' so the badge surfaces the gap.
      if (assetWarnings.length && trustTier !== 'unaudited') trustTier = 'unverified';


      if (beforeSwap) {
        await beforeSwap({
          stagingPath,
          manifest,
          declaredPermissions: declared,
          effectivePermissions: effective,
          undeclared: diff.undeclared,
        });
      }

      const swap = await this.atomicSwap(stagingPath, livePath, pluginName);

      return {
        success: true,
        degraded: swap.degraded,
        version: manifest.version || null,
        manifest,
        registryFields: {
          integrity,
          integrityState,
          trustTier,
          grantedPermissions: effective,
          detectedCapabilities: Object.keys(scan.capabilities),
        },
      };
    } catch (error) {
      // Failure before/at swap: remove staging only. LIVE IS NEVER TOUCHED.
      await fs.rm(stagingPath, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  },


  /**
   * Recursively copy a directory (skips node_modules and other unnecessary files)
   * @deprecated Use installFromFile with .agnt packages instead
   */
  async copyDirectory(src, dest) {
    await fs.mkdir(dest, { recursive: true });
    const entries = await fs.readdir(src, { withFileTypes: true });

    for (const entry of entries) {
      // Skip node_modules - dependencies will be installed via npm on user's machine
      // Skip other unnecessary directories/files
      if (entry.name === 'node_modules' ||
          entry.name === '.git' ||
          entry.name === '.DS_Store' ||
          entry.name === '.npm-cache') {
        continue;
      }

      const srcPath = path.join(src, entry.name);
      const destPath = path.join(dest, entry.name);

      if (entry.isDirectory()) {
        await this.copyDirectory(srcPath, destPath);
      } else {
        await fs.copyFile(srcPath, destPath);
      }
    }
  },


  /**
   * Validate a plugin has all required files and install dependencies if needed
   */
  async validatePlugin(pluginName) {
    return this.validatePluginAt(path.join(this.pluginsDir, pluginName), pluginName);
  },


  /**
   * trust system: validate a plugin at an EXPLICIT path. Used by stagedInstall
   * to validate (and install dependencies into) a STAGING directory before
   * anything is swapped live. Same checks as the original validatePlugin —
   * just path-addressable.
   */
  async validatePluginAt(pluginPath, pluginName, { ignoreScripts = false } = {}) {
    const manifestPath = path.join(pluginPath, 'manifest.json');
    const packageJsonPath = path.join(pluginPath, 'package.json');
    const nodeModulesPath = path.join(pluginPath, 'node_modules');

    try {
      // Check manifest exists
      await fs.access(manifestPath);

      // Read manifest to check for dependencies
      const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf-8'));

      // ecosystem assets: ecosystem plugins may have agents/workflows/skills/widgets
      // and no tools. Accept either; reject only if NOTHING is declared.
      const tools = Array.isArray(manifest.tools) ? manifest.tools : [];
      const hasAnyAsset =
        tools.length > 0 ||
        (Array.isArray(manifest.agents) && manifest.agents.length > 0) ||
        (Array.isArray(manifest.workflows) && manifest.workflows.length > 0) ||
        (Array.isArray(manifest.skills) && manifest.skills.length > 0) ||
        (Array.isArray(manifest.widgets) && manifest.widgets.length > 0);
      if (!hasAnyAsset) {
        console.warn(`[PluginInstaller] ${pluginName}: manifest declares no tools/agents/workflows/skills/widgets`);
        return false;
      }

      // Validate that all tool entry points exist
      for (const tool of tools) {
        if (tool.entryPoint) {
          const toolPath = path.join(pluginPath, tool.entryPoint);
          try {
            await fs.access(toolPath);
          } catch {
            console.warn(`[PluginInstaller] ${pluginName}: Missing tool file ${tool.entryPoint} for tool ${tool.type}`);
            return false;
          }
        }
      }      // ecosystem assets: a MISSING declared asset file is TOLERATED at install
      // (warn + skip, exactly as the asset loader does) so pre-trust-era
      // packages with a dangling workflow/agent reference still install. The
      // build and server-publish gates hard-fail this class instead. A
      // malformed entry (no slug/file key) is still a real error.
      const assetChecks = [
        { arr: manifest.agents, key: 'definition', kind: 'agent' },
        { arr: manifest.workflows, key: 'definition', kind: 'workflow' },
        { arr: manifest.skills, key: 'source', kind: 'skill' },
        { arr: manifest.widgets, key: 'definition', kind: 'widget' },
      ];
      for (const { arr, key, kind } of assetChecks) {
        if (!Array.isArray(arr)) continue;
        for (const entry of arr) {
          const rel = entry?.[key];
          if (!entry?.slug || !rel) {
            console.warn(`[PluginInstaller] ${pluginName}: invalid ${kind} entry ${JSON.stringify(entry)}`);
            return false;
          }
          const abs = path.join(pluginPath, rel.replace(/^\.\//, ''));
          try {
            await fs.access(abs);
          } catch {
            console.warn(`[PluginInstaller] ${pluginName}: missing ${kind} file ${rel} for slug ${entry.slug} — installing anyway, this asset will be skipped`);
          }
        }
      }

      // Check if dependencies need to be installed
      let hasDependencies = false;
      try {
        const packageJson = JSON.parse(await fs.readFile(packageJsonPath, 'utf-8'));
        hasDependencies = packageJson.dependencies && Object.keys(packageJson.dependencies).length > 0;
      } catch {
        // No package.json - no dependencies needed
      }

      // If plugin has dependencies, ensure they are installed
      if (hasDependencies) {
        try {
          await fs.access(nodeModulesPath);
          const contents = await fs.readdir(nodeModulesPath);
          if (contents.length === 0) {
            console.log(`[PluginInstaller] ${pluginName}: node_modules is empty, installing dependencies...`);
            await this.installDependencies(pluginPath, pluginName, { ignoreScripts });
          }
        } catch {
          console.log(`[PluginInstaller] ${pluginName}: Missing node_modules, installing dependencies...`);
          await this.installDependencies(pluginPath, pluginName, { ignoreScripts });
        }
      }

      console.debug(`[PluginInstaller] ${pluginName}: Valid ✓`);
      return true;
    } catch (error) {
      console.warn(`[PluginInstaller] ${pluginName}: Invalid - ${error.message}`);
      return false;
    }
  },


  /**
   * Update the plugin registry
   */
  async updateRegistry(pluginName, version, action, extraFields = {}) {
    try {
      let registry = { plugins: [] };

      // Try to read existing registry
      try {
        const content = await fs.readFile(this.registryPath, 'utf-8');
        const parsed = JSON.parse(content);
        // Validate it has plugins array
        if (parsed && Array.isArray(parsed.plugins)) {
          registry = parsed;
        } else {
          console.warn('[PluginInstaller] Registry file corrupted, rebuilding from installed plugins');
          registry = await this.rebuildRegistry();
        }
      } catch (error) {
        if (error.code === 'ENOENT') {
          // File doesn't exist - that's fine, use default empty registry
          console.log('[PluginInstaller] Registry file not found, creating new one');
        } else {
          // Other error (parse error, etc.) - try to rebuild from filesystem
          console.warn('[PluginInstaller] Error reading registry, rebuilding:', error.message);
          registry = await this.rebuildRegistry();
        }
      }

      console.log(`[PluginInstaller] Updating registry: ${action} ${pluginName}, current plugins: ${registry.plugins.map(p => p.name).join(', ')}`);

      if (action === 'installed') {
        // trust system G1: MERGE into any existing entry instead of
        // wholesale-replacing it. Preserves trust fields (integrity,
        // trustTier, grantedPermissions, ...) and any unknown/future keys —
        // and fixes the old bug where reinstalling silently re-enabled a
        // plugin the user had disabled.
        const existing = registry.plugins.find((p) => p.name === pluginName) || {};
        registry.plugins = registry.plugins.filter((p) => p.name !== pluginName);
        registry.plugins.push({
          ...existing,
          ...extraFields,
          name: pluginName,
          version: version,
          installedAt: existing.installedAt || new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          enabled: existing.enabled !== undefined ? existing.enabled : true,
        });
      } else if (action === 'uninstalled') {
        registry.plugins = registry.plugins.filter((p) => p.name !== pluginName);
      }

      console.log(`[PluginInstaller] Writing registry with plugins: ${registry.plugins.map(p => p.name).join(', ')}`);
      await this.writeRegistryAtomic(registry);
    } catch (error) {
      console.error('[PluginInstaller] Failed to update registry:', error);
      throw error; // Re-throw so caller knows something went wrong
    }
  },


  /**
   * Rebuild registry from installed plugin directories
   */
  async rebuildRegistry() {
    const registry = { plugins: [] };
    try {
      const entries = await fs.readdir(this.pluginsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && !entry.name.startsWith('.')) {
          const manifestPath = path.join(this.pluginsDir, entry.name, 'manifest.json');
          try {
            await fs.access(manifestPath);
            // Read manifest to capture real version instead of "unknown".
            let version = 'unknown';
            try {
              const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf-8'));
              if (manifest?.version) version = manifest.version;
            } catch {}
            registry.plugins.push({
              name: entry.name,
              version,
              installedAt: new Date().toISOString(),
              enabled: true,
            });
          } catch {
            // No manifest, not a valid plugin
          }
        }
      }
      console.warn(
        '[PluginInstaller] [TOFU-REBASELINE] Registry rebuilt from disk — trust fields (integrity/trustTier/grantedPermissions) were lost and will be re-baselined on the next install/update of each plugin.'
      );
      console.log(`[PluginInstaller] Rebuilt registry with ${registry.plugins.length} plugins`);
    } catch (error) {
      console.error('[PluginInstaller] Error rebuilding registry:', error);
    }
    return registry;
  },


  /**
   * Reconcile registry.json with what's actually on disk. Updates the version
   * field of existing entries from each plugin's current manifest.json and adds
   * any installed-but-unregistered plugins. Preserves installedAt + userUninstalled.
   *
   * Called after reload so manually-edited manifest data shows up in the
   * /api/plugins/installed list endpoint without a process restart.
   */
  async syncRegistryFromInstalled() {
    let registry = { plugins: [], userUninstalled: [] };
    try {
      const content = await fs.readFile(this.registryPath, 'utf-8');
      const parsed = JSON.parse(content);
      if (parsed && typeof parsed === 'object') registry = { ...registry, ...parsed };
      if (!Array.isArray(registry.plugins)) registry.plugins = [];
      if (!Array.isArray(registry.userUninstalled)) registry.userUninstalled = [];
    } catch {}

    const existingByName = new Map(registry.plugins.map((p) => [p.name, p]));
    const seen = new Set();

    let entries = [];
    try {
      entries = await fs.readdir(this.pluginsDir, { withFileTypes: true });
    } catch {
      return registry;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.')) continue; // skip .retired-* / dot dirs (trust system)
      const manifestPath = path.join(this.pluginsDir, entry.name, 'manifest.json');
      let manifestVersion = null;
      try {
        const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf-8'));
        manifestVersion = manifest?.version || null;
      } catch {
        continue; // skip dirs without a readable manifest
      }
      seen.add(entry.name);
      const existing = existingByName.get(entry.name);
      if (existing) {
        if (manifestVersion) existing.version = manifestVersion;
      } else {
        registry.plugins.push({
          name: entry.name,
          version: manifestVersion || 'unknown',
          installedAt: new Date().toISOString(),
          enabled: true,
        });
      }
    }

    // Drop registry entries whose plugin directory no longer exists.
    registry.plugins = registry.plugins.filter((p) => seen.has(p.name));

    await this.writeRegistryAtomic(registry);
    return registry;
  },


  /**
   * Get marketplace registry (combines remote AND local)
   * Fetches from both remote marketplace API and local marketplace.json,
   * merging them together with remote taking priority for duplicates
   */
  async getMarketplaceRegistry() {
    const allPlugins = new Map(); // Use Map to dedupe by name, remote takes priority

    // 1. Load local marketplace.json first (lower priority)
    try {
      console.log('[PluginInstaller] Loading local marketplace.json...');
      const content = await fs.readFile(this.marketplacePath, 'utf-8');
      const localRegistry = JSON.parse(content);
      const localPlugins = localRegistry.plugins || [];
      console.log(`[PluginInstaller] Found ${localPlugins.length} plugins in local marketplace`);

      for (const plugin of localPlugins) {
        allPlugins.set(plugin.name, { ...plugin, source: 'local' });
      }
    } catch (error) {
      console.warn('[PluginInstaller] Failed to load local marketplace:', error.message);
    }

    // 2. Fetch from remote marketplace API (higher priority, overwrites local)
    try {
      console.log('[PluginInstaller] Fetching plugins from remote marketplace API...');
      const response = await fetch('https://api.agnt.gg/marketplace/items?type=plugin');

      if (response.ok) {
        const data = await response.json();
        const remoteItems = data.items || [];
        console.log(`[PluginInstaller] Fetched ${remoteItems.length} plugins from remote marketplace`);

        // Transform marketplace API format to plugin registry format
        for (const item of remoteItems) {
          // Parse metadata if it's a string
          const metadata = typeof item.metadata === 'string' ? JSON.parse(item.metadata) : item.metadata || {};
          // Get manifest from metadata (contains icon, tools, etc.)
          const manifest = metadata.manifest || {};

          const plugin = {
            name: item.asset_id,
            displayName: item.title,
            version: item.current_version,
            description: item.description,
            author: item.publisher_pseudonym || manifest.author || 'Unknown',
            homepage: metadata.homepage || manifest.homepage || '',
            downloadUrl: metadata.downloadUrl || '',
            size: metadata.size || 0,
            tags: item.tags || [],
            category: item.category,
            // Icon priority: manifest icon > metadata icon > preview_image > default
            icon: manifest.icon || metadata.icon || item.preview_image || 'custom',
            // Tools from manifest
            tools: manifest.tools || metadata.tools || [],
            ...catalogPresentation({ ...manifest, kind: manifest.kind || metadata.kind }),
            price: item.price ?? 0,
            marketplace_item_id: item.id,
            publisherId: item.publisher_id || undefined,
            // trust system W1/W2/W3: trust fields served by the marketplace API
            // (dedicated columns first, metadata JSON as fallback)
            integrity: item.integrity || metadata.integrity || undefined,
            // A listing the marketplace did not tier is someone else's: Community. Only AGNT's own
            // publishes are 'official', and nothing here grants anything on 'community'.
            trustTier: item.trust_tier || metadata.trustTier || 'community',
            declaredPermissions: safeParseArray(item.declared_permissions) || metadata.declaredPermissions || undefined,
            detectedCapabilities: safeParseArray(item.detected_capabilities) || metadata.detectedCapabilities || undefined,
            signature: item.signature || metadata.signature || undefined,
            publisherKeyId: item.publisher_key_id || metadata.publisherKeyId || undefined,
            provenance: safeParseObject(item.provenance) || metadata.provenance || undefined,
            source: 'remote',
          };

          // Trust fields are bound to a SPECIFIC artifact. Never copy a local
          // artifact hash onto remote bytes. For overlapping records, preserve
          // the verified bundled artifact while its semantic version is equal
          // to or newer than the remote listing. A truly newer remote version
          // wins cleanly and must provide/establish trust for its own bytes.
          const existing = allPlugins.get(plugin.name);
          // A plugin the app ships is replaced only by AGNT's own listing of it.
          if (existing?.source === 'local' && plugin.trustTier !== 'official') continue;
          if (existing?.integrity) {
            const versionComparison = compareVersions(existing.version, plugin.version);
            if (versionComparison.comparable && versionComparison.cmp >= 0) {
              continue;
            }
          }
          allPlugins.set(plugin.name, plugin);
        }
      }
    } catch (error) {
      console.warn('[PluginInstaller] Remote marketplace unavailable:', error.message);
    }

    const plugins = Array.from(allPlugins.values());
    console.log(`[PluginInstaller] Total plugins available: ${plugins.length} (combined from local + remote)`);

    return { plugins };
  },


  /**
   * Get list of available plugins from marketplace
   */
  async getAvailablePlugins() {
    try {
      // Use local registry first
      const registry = await this.getMarketplaceRegistry();
      return {
        success: true,
        plugins: registry.plugins || [],
      };
    } catch (error) {
      console.error('[PluginInstaller] Failed to fetch available plugins:', error);
      return { success: false, error: error.message, plugins: [] };
    }
  },


  /**
   * Get list of installed plugins. The installed manifest.json is the source
   * of truth for everything a user can edit (version, description, author,
   * icon, tools). Marketplace data only fills in display-only extras
   * (displayName, homepage) when the manifest doesn't carry them.
   *
   * Previously this read primarily from the marketplace, which is why manual
   * edits to a plugin's manifest (or a manual version bump) didn't show up in
   * the Plugins list until the marketplace catalog was updated.
   */
  async getInstalledPlugins() {
    try {
      const content = await fs.readFile(this.registryPath, 'utf-8');
      const registry = JSON.parse(content);
      const registryPlugins = registry.plugins || [];

      // Marketplace data is supplementary now — used for display polish only.
      let marketplacePlugins = [];
      try {
        const marketplaceRegistry = await this.getMarketplaceRegistry();
        marketplacePlugins = marketplaceRegistry.plugins || [];
      } catch (err) {
        console.warn('[PluginInstaller] Marketplace lookup failed, using manifest only:', err.message);
      }

      const enrichedPlugins = await Promise.all(
        registryPlugins.map(async (plugin) => {
          const marketplacePlugin = marketplacePlugins.find((p) => p.name === plugin.name);

          let manifest = null;
          try {
            const manifestPath = path.join(this.pluginsDir, plugin.name, 'manifest.json');
            manifest = JSON.parse(await fs.readFile(manifestPath, 'utf-8'));
          } catch (error) {
            console.warn(`[PluginInstaller] Could not read manifest for ${plugin.name}:`, error.message);
          }

          // Disk size: prefer marketplace number, fall back to 0. (We don't
          // stat the directory on every list call for performance reasons.)
          const size = marketplacePlugin?.size || 0;

          if (!manifest) {
            return {
              ...plugin,
              displayName: marketplacePlugin?.displayName || this.toDisplayName(plugin.name),
              description: marketplacePlugin?.description || '',
              author: marketplacePlugin?.author || '',
              homepage: marketplacePlugin?.homepage || '',
              icon: marketplacePlugin?.icon || 'custom',
              size,
              tools: marketplacePlugin?.tools || [],
            };
          }

          return {
            ...plugin,
            version: manifest.version || plugin.version,
            displayName: manifest.displayName || marketplacePlugin?.displayName || this.toDisplayName(manifest.name || plugin.name),
            description: manifest.description ?? marketplacePlugin?.description ?? '',
            author: manifest.author ?? marketplacePlugin?.author ?? '',
            homepage: manifest.homepage || marketplacePlugin?.homepage || '',
            icon: manifest.icon || marketplacePlugin?.icon || 'custom',
            size,
            tools: Array.isArray(manifest.tools) ? manifest.tools : (marketplacePlugin?.tools || []),
            ...catalogPresentation({ agents: [], widgets: [], skills: [], workflows: [], ...manifest }),
          };
        })
      );

      return enrichedPlugins;
    } catch {
      return [];
    }
  }
};
