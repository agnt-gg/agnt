import express from 'express';
import { isNonOwnerMember } from '../services/security/memberIsolation.js';
import crypto from 'node:crypto';
import { computeIntegrity, integrityMatches, checkPluginSignIns } from '../../plugins/lib/validate-core.js';
import { fetchSharedSignInIds } from '../../plugins/lib/shared-sign-ins.js';
import path from 'path';
import fs from 'fs/promises';
import { execSync } from 'child_process';
import { fileURLToPath } from 'url';
import PluginInstaller from '../plugins/PluginInstaller.js';
import { memberInstallRefusal } from '../services/security/memberSafePlugins.js';
import PluginRequests, { memberInstallGrant } from '../plugins/PluginInstallRequests.js';
import { mountPluginRequestRoutes } from '../plugins/pluginRequestRoutes.js';
import { isRestrictedInstance, tenantOwnerId } from '../services/auth/tenantOwnership.js';
import { CloudTeamClient } from '../services/CloudTeamClient.js';
import PluginManager from '../plugins/PluginManager.js';
import PluginAccounts from '../plugins/PluginAccountStore.js';
import { pluginAccountBoundary, accountPluginMutation } from '../plugins/pluginAccountRoutes.js';
import PluginAssetLoader from '../plugins/PluginAssetLoader.js';
import { bundleSelection } from '../plugins/PluginBundler.js';
import { packageInstalledPlugin } from '../plugins/packageInstalledPlugin.js';
import reloadAllPlugins from '../plugins/reloadAllPlugins.js';
import WorkflowProcessBridge from '../workflow/WorkflowProcessBridge.js';
import { authenticateToken } from './Middleware.js';
import { broadcastToUser, RealtimeEvents } from '../utils/realtimeSync.js';
import { requireAuthHeader } from '../utils/authGuard.js';

export function registerPluginManageRoutes(router, { requireAuthHeader, instanceRole, pluginAccountBoundary }) {
  /**
   * POST /api/plugins/build-generated
   * Build and optionally install a generated plugin
   *
   * Body: { manifest: object, toolCode: object, packageJson: object, installAfterBuild?: boolean }
   */
  router.post('/build-generated', authenticateToken, accountPluginMutation(async (req, res) => {
    try {
      const { manifest, toolCode, packageJson, installAfterBuild = true } = req.body;
      const userId = req.user.id;
  
      if (!manifest || !toolCode) {
        return res.status(400).json({
          success: false,
          error: 'manifest and toolCode are required',
        });
      }
  
      const pluginName = manifest.name;
      if (!pluginName) {
        return res.status(400).json({
          success: false,
          error: 'Plugin name is required in manifest',
        });
      }
  
      console.log(`[PluginRoutes] Building generated plugin: ${pluginName}`);
  
      // Create temp directory for the plugin
      const tempPluginDir = path.join(PluginInstaller.tempDir, `generated-${pluginName}-${Date.now()}`);
      await fs.mkdir(tempPluginDir, { recursive: true });
  
      try {
        // Write manifest.json
        await fs.writeFile(path.join(tempPluginDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  
        // ecosystem assets: source endpoint can return ecosystem-asset paths like
        // "agents/koder-kai.json", so ensure the parent dir exists before writing
        // each file. Without this, a flat fs.writeFile fails with ENOENT.
        for (const [fileName, code] of Object.entries(toolCode)) {
          const target = path.resolve(tempPluginDir, fileName);
          // File names arrive from the Plugin Forge draft, which a model edits.
          // Every file must land inside this plugin's own directory.
          if (!target.startsWith(path.resolve(tempPluginDir) + path.sep)) {
            throw Object.assign(new Error(`Invalid plugin file name: ${fileName}`), { status: 400 });
          }
          await fs.mkdir(path.dirname(target), { recursive: true });
          await fs.writeFile(target, code);
        }
  
        // Write package.json if provided
        if (packageJson) {
          await fs.writeFile(path.join(tempPluginDir, 'package.json'), JSON.stringify(packageJson, null, 2));
        }
  
        // Install dependencies if package.json has dependencies
        if (packageJson?.dependencies && Object.keys(packageJson.dependencies).length > 0) {
          console.log(`[PluginRoutes] Installing dependencies for ${pluginName}...`);
          try {
            execSync('npm install --production --no-audit --no-fund', {
              cwd: tempPluginDir,
              stdio: 'pipe',
            });
            console.log(`[PluginRoutes] Dependencies installed for ${pluginName}`);
          } catch (npmError) {
            console.warn(`[PluginRoutes] npm install warning:`, npmError.message);
            // Continue anyway - some plugins may work without all deps
          }
        }
  
        // Build the .agnt package
        // Use parent of pluginsDir for builds (user data directory)
        const distDir = path.join(PluginInstaller.pluginsDir, '..', 'plugin-builds');
        await fs.mkdir(distDir, { recursive: true });
  
        const outputFile = path.join(distDir, `${pluginName}.agnt`);
  
        // Pack everything in the temp folder. It holds exactly what the caller sent (manifest, package.json,
        // every toolCode file: .mjs/.cjs entry points, lib/ helpers, data files, ecosystem-asset folders) plus
        // what npm install added. Picking files by extension dropped a tool.mjs entry point, so the plugin
        // installed without its code.
        const filesToInclude = await fs.readdir(tempPluginDir);
  
        // Create tar.gz archive
        const tar = await import('tar');
        await tar.create(
          {
            gzip: true,
            file: outputFile,
            cwd: tempPluginDir,
            prefix: pluginName,
          },
          filesToInclude
        );
  
        console.log(`[PluginRoutes] Built plugin package: ${outputFile}`);
  
        // Install if requested
        let installResult = null;
        let reloadResults = null;
        if (installAfterBuild) {
          console.log(`[PluginRoutes] Installing generated plugin: ${pluginName}`);
          installResult = await PluginInstaller.installFromFile(outputFile, pluginName);
  
          if (installResult.success) {
            await PluginAccounts.add(pluginName, req.user.userId);
            // Reload all plugin processes and wait for completion
            reloadResults = await reloadAllPlugins();
            installResult.reloadStatus = reloadResults;
            // Installs from chat (install_plugin) never reach the Forge button's local emit; without this,
            // open Plugins screens and the workflow tool sidebar keep a stale installed list.
            broadcastToUser(req.user.userId, RealtimeEvents.PLUGIN_INSTALLED, {
              name: pluginName,
              version: manifest.version,
              source: 'generated',
              timestamp: new Date().toISOString(),
            });
          }
        }
  
        // Clean up temp directory
        await fs.rm(tempPluginDir, { recursive: true, force: true });
  
        res.json({
          success: true,
          pluginName,
          outputFile,
          installed: installAfterBuild ? installResult?.success : false,
          installResult,
          reloadStatus: reloadResults,
        });
      } catch (buildError) {
        // Clean up on error
        try {
          await fs.rm(tempPluginDir, { recursive: true, force: true });
        } catch {}
        throw buildError;
      }
    } catch (error) {
      console.error('[PluginRoutes] Error building generated plugin:', error);
      res.status(error.status || 500).json({
        success: false,
        error: error.message,
      });
    }
  }));
  
  // ============================================================================
  // ecosystem assets: BUNDLE-AS-PLUGIN AUTHORING
  // ============================================================================
  
  /**
   * POST /api/plugins/bundle-from-assets
   * Body: {
   *   pluginName: string,
   *   version: string,
   *   description?: string,
   *   author?: string,
   *   icon?: string,
   *   selection: { agentIds?: [], workflowIds?: [], skillIds?: [], widgetIds?: [] },
   *   install?: boolean   // if true, also install on this instance
   * }
   *
   * Returns a base64 .agnt archive plus the generated manifest.
   */
  router.post('/bundle-from-assets', authenticateToken, accountPluginMutation(async (req, res) => {
    try {
      const { pluginName, version = '1.0.0', description, author, icon, selection = {}, install = false } = req.body || {};
      if (!pluginName) {
        return res.status(400).json({ success: false, error: 'pluginName is required' });
      }
      if (!/^[a-z0-9][a-z0-9-]*$/.test(pluginName)) {
        return res.status(400).json({ success: false, error: 'pluginName must be kebab-case (a-z, 0-9, hyphens)' });
      }
  
      const tempDir = path.join(PluginInstaller.tempDir, `bundle-${pluginName}-${Date.now()}`);
      await fs.mkdir(tempDir, { recursive: true });
  
      let archivePath;
      try {
        const { manifest } = await bundleSelection({
          pluginName,
          version,
          description,
          author,
          icon,
          selection,
          outDir: tempDir,
          userId: req.user.userId,
        });
  
        // Write a minimal package.json so PluginInstaller's ensureModuleType is happy
        await fs.writeFile(
          path.join(tempDir, 'package.json'),
          JSON.stringify({ name: pluginName, version, type: 'module' }, null, 2)
        );
  
        // Build the .agnt tarball
        const distDir = path.join(PluginInstaller.pluginsDir, '..', 'plugin-builds');
        await fs.mkdir(distDir, { recursive: true });
        archivePath = path.join(distDir, `${pluginName}.agnt`);
  
        const filesToInclude = ['manifest.json', 'package.json'];
        const entries = await fs.readdir(tempDir, { withFileTypes: true });
        for (const e of entries) {
          if (e.isDirectory() && ['agents', 'workflows', 'skills', 'widgets', 'tools'].includes(e.name)) {
            filesToInclude.push(e.name);
          }
        }
  
        const tar = await import('tar');
        await tar.create(
          { gzip: true, file: archivePath, cwd: tempDir, prefix: pluginName },
          filesToInclude
        );
  
        const archiveBuf = await fs.readFile(archivePath);
  
        let installResult = null;
        let reloadResults = null;
        if (install) {
          installResult = await PluginInstaller.installFromFile(archivePath, pluginName);
          if (installResult.success) {
            await PluginAccounts.add(pluginName, req.user.userId);
            reloadResults = await reloadAllPlugins();
            installResult.reloadStatus = reloadResults;
            broadcastToUser(req.user.userId, RealtimeEvents.PLUGIN_INSTALLED, {
              name: pluginName,
              version,
              timestamp: new Date().toISOString(),
            });
          }
        }
  
        res.json({
          success: true,
          manifest,
          fileName: `${pluginName}.agnt`,
          size: archiveBuf.length,
          data: archiveBuf.toString('base64'),
          installed: install ? !!installResult?.success : false,
          installResult,
        });
      } finally {
        // Clean up the temp build directory (keep the final .agnt in plugin-builds)
        try { await fs.rm(tempDir, { recursive: true, force: true }); } catch {}
      }
    } catch (error) {
      console.error('[PluginRoutes] bundle-from-assets error:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }));
  
  /**
   * POST /api/plugins/install-file/check-auth
   * ecosystem assets: Inspect an .agnt archive's manifest and return the list of
   * authProvider declarations across its tools so the install UI can prompt
   * the user to configure missing providers before completing extraction.
   *
   * Body: { fileData: string (base64) }
   */
  router.post('/install-file/check-auth', authenticateToken, accountPluginMutation(async (req, res) => {
    try {
      const { fileData } = req.body || {};
      if (!fileData) return res.status(400).json({ success: false, error: 'fileData is required' });
  
      const tempPath = path.join(PluginInstaller.tempDir, `auth-check-${Date.now()}.agnt`);
      await fs.mkdir(PluginInstaller.tempDir, { recursive: true });
      await fs.writeFile(tempPath, Buffer.from(fileData, 'base64'));
  
      // Extract just the manifest into a scratch directory and inspect it
      const scratch = path.join(PluginInstaller.tempDir, `auth-check-${Date.now()}-extract`);
      await fs.mkdir(scratch, { recursive: true });
      try {
        const tar = await import('tar');
        await tar.extract({ file: tempPath, cwd: scratch, strip: 1 });
        const manifestRaw = await fs.readFile(path.join(scratch, 'manifest.json'), 'utf-8');
        const manifest = JSON.parse(manifestRaw);
        const providers = new Set();
        for (const tool of manifest.tools || []) {
          if (tool?.schema?.authProvider) providers.add(tool.schema.authProvider);
        }
        // Whether anyone who installs it could connect each sign-in, by the same
        // rule the marketplace applies at publish (validate-core).
        const signInCheck = checkPluginSignIns(manifest, { sharedIds: await fetchSharedSignInIds() });
        const blocked = signInCheck.errors.length > 0 || signInCheck.publishErrors.length > 0;
        const unknown = signInCheck.signIns.some((entry) => entry.source === 'unknown');
        res.json({
          success: true,
          pluginName: manifest.name,
          version: manifest.version,
          requiredAuthProviders: Array.from(providers),
          // Per sign-in: 'plugin' (bundled in manifest.auth), 'shared' (published
          // by AGNT), 'unresolved' (only its author could connect it) or
          // 'unknown' (the shared list could not be read).
          signIns: signInCheck.signIns,
          signInErrors: signInCheck.errors,
          signInPublishErrors: signInCheck.publishErrors,
          signInWarnings: signInCheck.warnings,
          // false: the marketplace will refuse it. null: could not tell here; the
          // marketplace decides.
          publishable: blocked ? false : unknown ? null : true,
          assetCounts: {
            tools: (manifest.tools || []).length,
            agents: (manifest.agents || []).length,
            workflows: (manifest.workflows || []).length,
            skills: (manifest.skills || []).length,
            widgets: (manifest.widgets || []).length,
          },
        });
      } finally {
        try { await fs.rm(scratch, { recursive: true, force: true }); } catch {}
        try { await fs.unlink(tempPath); } catch {}
      }
    } catch (error) {
      console.error('[PluginRoutes] check-auth error:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }));
  
  // ============================================================================
  // PLUGIN RELOAD
  // ============================================================================
  
  // ============================================================================
  // PRE-INSTALL INSPECTION (trust system Layer 1)
  // ============================================================================
  
  /**
   * GET /api/plugins/inspect/:name
   * Download + scan a marketplace package WITHOUT installing it. Returns the
   * disclosure report the install-consent modal renders: integrity state,
   * detected capabilities (with file:line evidence), declared permissions,
   * undeclared diff, and the trust tier the plugin would receive.
   */
  router.get('/inspect/:name', requireAuthHeader, async (req, res) => {
    try {
      const { name } = req.params;
      const report = await PluginInstaller.inspectMarketplacePlugin(name, {
        authToken: req.headers.authorization || null,
      });
      res.json(report);
    } catch (error) {
      console.error('[PluginRoutes] Error inspecting plugin:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  });// ============================================================================
  // GITHUB ESCAPE HATCH (trust system W4)
  // ============================================================================
  
  /**
   * POST /api/plugins/install-github
   * Body: { name, repo: "owner/repo", mode?, asset?, subdir?, ref?,
   *         confirmRedirect?, acceptedPermissions? }
   * Pull a plugin directly from GitHub through the same staged/validated/
   * permission-gated install path. Returns { requiresConfirmation } on a
   * moved repo and { requiresConsent } on permission escalation.
   */
  router.post('/install-github', requireAuthHeader, accountPluginMutation(async (req, res) => {
    try {
      const { name, repo, mode, asset, subdir, ref, confirmRedirect, acceptedPermissions } = req.body || {};
      if (!name || !repo) {
        return res.status(400).json({ success: false, error: 'name and repo are required' });
      }
      const result = await PluginInstaller.installFromGitHub(name, { repo, mode, asset, subdir, ref, confirmRedirect, acceptedPermissions });
      if (result.success) {
        await PluginAccounts.add(name, req.user.userId);
        const reloadResults = await reloadAllPlugins();
        result.reloadStatus = reloadResults;
        broadcastToUser(req.user.userId, RealtimeEvents.PLUGIN_INSTALLED, { name, version: result.version, source: 'github', timestamp: new Date().toISOString() });
      }
      res.json(result);
    } catch (error) {
      console.error('[PluginRoutes] GitHub install error:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }));
  
  // ============================================================================
  // UPDATE STATUS & POLICY
  // ============================================================================
  
  // There is deliberately no route for update-settings. Whether to check for
  // updates is not a question a user can answer better than the program can, so
  // the scheduler simply runs. update-settings.json remains as a file-only
  // escape hatch; exposing it over HTTP is what put a checkbox on the screen.
  
  /**
   * GET /api/plugins/update-status
   * The last background pass's summary: { checkedAt, updatesAvailable,
   * autoUpdated, blockedOnConsent, notified }, or status: null if the scheduler
   * has never run.
   *
   * The scheduler wrote this file from the day it shipped; no route served it
   * and no client read it. So `notify` — the DEFAULT policy — notified nobody,
   * and an auto-update refused for requesting new permissions was reported only
   * to a console nobody tails. This is the endpoint that makes those visible.
   */
  router.get('/update-status', requireAuthHeader, async (req, res) => {
    try {
      if (!PluginInstaller.updateScheduler) {
        const { default: UpdateScheduler } = await import('../plugins/UpdateScheduler.js');
        PluginInstaller.updateScheduler = new UpdateScheduler(PluginInstaller);
      }
      const status = await PluginInstaller.updateScheduler.getStatus();
      const owned = new Set(await PluginAccounts.names(req.user.userId));
      if (status) for (const key of Object.keys(status)) if (Array.isArray(status[key])) status[key] = status[key].filter(p => owned.has(typeof p === 'string' ? p : p.name));
      res.json({ success: true, status });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });
  
  /**
   * POST /api/plugins/update-policy/:name  { policy: 'auto'|'pinned' }
   * Per-plugin update policy, stored on the registry entry (merge semantics
   * preserve it across installs/updates).
   *
   * Binary on purpose. The third value, 'notify', asked the user to choose
   * between two kinds of silence — it recorded the finding to a file nothing
   * read — and it was the default, which is why nothing ever updated. 'pinned'
   * is the only opt-out, and it now lives in a per-plugin overflow menu instead
   * of a dropdown on every row.
   */
  router.post('/update-policy/:name', requireAuthHeader, accountPluginMutation(async (req, res) => {
    try {
      const { name } = req.params;
      const { policy } = req.body || {};
      if (!['auto', 'pinned'].includes(policy)) {
        return res.status(400).json({ success: false, error: "policy must be 'auto' or 'pinned'" });
      }
      const fsp = await import('fs/promises');
      const registry = JSON.parse(await fsp.readFile(PluginInstaller.registryPath, 'utf-8'));
      const entry = (registry.plugins || []).find((p) => p.name === name);
      if (!entry) return res.status(404).json({ success: false, error: `Plugin '${name}' is not installed` });
      entry.updatePolicy = policy;
      await PluginInstaller.writeRegistryAtomic(registry);
      res.json({ success: true, name, policy });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  }));
  
  // ============================================================================
  // UPDATES (trust system Layer 3)
  // ============================================================================
  
  /**
   * GET /api/plugins/updates
   * Compare every installed plugin's version against the marketplace catalog.
   * Non-semver installed versions ('local', 'latest', 'unknown') surface as
   * status "unknown-version" — never compared, never auto-updated over.
   */
  router.get('/updates', async (req, res) => {
    try {
      const result = await PluginInstaller.checkForUpdates();
      const owned = new Set(await PluginAccounts.names(req.user.userId));
      for (const key of Object.keys(result)) if (Array.isArray(result[key])) result[key] = result[key].filter(p => owned.has(typeof p === 'string' ? p : p.name));
      res.json(result);
    } catch (error) {
      console.error('[PluginRoutes] Error checking for updates:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  });
  
  /**
   * POST /api/plugins/update/:name
   * Update a single plugin via the staged-install path (stage → validate →
   * permission-diff gate → atomic swap). An update that requests NEW
   * permissions returns { requiresConsent: true, permissionDiff } and changes
   * nothing on disk until re-called with { acceptedPermissions: true }.
   *
   * Body: { acceptedPermissions?: boolean }
   */
  router.post('/update/:name', requireAuthHeader, accountPluginMutation(async (req, res) => {
    try {
      const { name } = req.params;
      const { acceptedPermissions = false } = req.body || {};
  
      // Shared with other accounts (pluginAccountBoundary): the background
      // updater's terms, so a pin set for this package is absolute here too.
      if (req.sharedPackageUpdate) {
        const fsp = await import('fs/promises');
        const registry = JSON.parse(await fsp.readFile(PluginInstaller.registryPath, 'utf-8'));
        if ((registry.plugins || []).find((p) => p.name === name)?.updatePolicy === 'pinned') {
          return res.status(409).json({ success: false, error: 'This plugin is pinned, and other accounts on this computer use it, so it was not updated.' });
        }
      }
  
      console.log(`[PluginRoutes] Updating plugin: ${name}`);
      const result = await PluginInstaller.updatePlugin(name, {
        acceptedPermissions,
        authToken: req.headers.authorization || null,
      });
  
      if (result.success) {
        await PluginAccounts.add(name, req.user.userId);
        // Reload all plugin processes and wait for completion
        const reloadResults = await reloadAllPlugins();
        result.reloadStatus = reloadResults;
  
        broadcastToUser(req.user.userId, RealtimeEvents.PLUGIN_INSTALLED, {
          name,
          version: result.version,
          updated: true,
          timestamp: new Date().toISOString(),
        });
      }
  
      res.json(result);
    } catch (error) {
      console.error('[PluginRoutes] Error updating plugin:', error);
      res.status(500).json({ success: false, error: error.message });
    }
  }));
  
  /**
   * POST /api/plugins/reload
   * Reload all plugins (useful after manual changes)
   */
  router.post('/reload', requireAuthHeader, accountPluginMutation(async (req, res) => {
    try {
      console.log('[PluginRoutes] Reloading plugins...');
  
      // Re-initialize plugins first (discovers new plugins from filesystem)
      await PluginInstaller.initializePlugins();
  
      // Reload all plugin processes and wait for completion
      const reloadResults = await reloadAllPlugins();
      const stats = { totalPlugins: (await PluginAccounts.names(req.user.userId)).length };
  
      // Re-sync registry.json from current manifest data so /installed list
      // matches what's actually on disk (manual edits to manifest.json/version
      // were previously invisible because the list reads from this file).
      try {
        await PluginInstaller.syncRegistryFromInstalled();
      } catch (syncErr) {
        console.warn('[PluginRoutes] Registry sync after reload failed:', syncErr.message);
      }
  
      // Notify connected clients so the Plugins UI re-fetches without a manual
      // refresh. Reuses plugin:installed since the frontend already handles it.
      broadcastToUser(req.user.userId, RealtimeEvents.PLUGIN_INSTALLED, {
        reloaded: true,
        timestamp: new Date().toISOString(),
      });
  
      res.json({
        success: true,
        message: 'Plugins reloaded',
        stats: stats,
        reloadStatus: reloadResults,
      });
    } catch (error) {
      console.error('[PluginRoutes] Error reloading plugins:', error);
      res.status(500).json({
        success: false,
        error: error.message,
      });
    }
  }));
  
}
