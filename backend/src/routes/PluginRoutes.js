import { registerPluginManageRoutes } from './pluginRoutesManage.js';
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

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const router = express.Router();
router.use(authenticateToken, pluginAccountBoundary);

/**
 * The caller's role on this instance. Desktop: everyone there owns it. Hosted:
 * the owner by id; an admin only if the cloud says so for THIS instance, asked
 * with the caller's own credential (as HostedOperatorBoundary asks).
 */
const cloudTeams = new CloudTeamClient();
async function instanceRole(req) {
  if (!isRestrictedInstance()) return 'owner';
  const userId = req.user?.userId || req.user?.id;
  const owner = tenantOwnerId();
  if (userId && (userId === owner || (owner.includes('@') && String(req.user?.email || '').toLowerCase() === owner.toLowerCase()))) return 'owner';
  if (!process.env.AGNT_TENANT_SLUG || !req.headers.authorization) return 'member';
  try {
    const teams = await cloudTeams.request(req.headers.authorization, '');
    const team = (Array.isArray(teams) ? teams : []).find((t) => t.tenantSlug === process.env.AGNT_TENANT_SLUG);
    return team?.role === 'admin' || team?.role === 'owner' ? 'admin' : 'member';
  } catch { return 'member'; }
}

// Plugin install requests and the owner's install policy (pluginRequestRoutes.js).
mountPluginRequestRoutes(router, {
  requests: PluginRequests,
  installer: PluginInstaller,
  accounts: PluginAccounts,
  reload: () => reloadAllPlugins(),
  // The main process holds chat's tool registry; the forked workflow child keeps its own copy of who may
  // call which plugin tool, so a policy change must reach it too or members' workflows stay refused.
  refreshPolicy: async () => {
    await PluginManager.refreshMemberSafeTools();
    await WorkflowProcessBridge.reloadPlugins().catch((error) => console.warn('[PluginRoutes] workflow process did not pick up the plugin policy:', error.message));
  },
  notify: (userId, payload) => broadcastToUser(userId, RealtimeEvents.PLUGIN_INSTALLED, { ...payload, name: payload.pluginName, timestamp: new Date().toISOString() }),
  roleOf: instanceRole,
  restricted: isRestrictedInstance,
  serialize: accountPluginMutation,
});

/**
 * Plugin API Routes
 *
 * Provides endpoints for managing plugins:
 * - List installed plugins
 * - List available plugins from marketplace
 * - Install/uninstall plugins
 * - Get plugin details
 *
 * reloadAllPlugins() used to be defined here, which meant only an HTTP request
 * could reach it. It now lives in ../plugins/reloadAllPlugins.js so the
 * background update scheduler can reload the running processes too.
 */

// ============================================================================
// INSTALLED PLUGINS
// ============================================================================

/**
 * GET /api/plugins/installed
 * Get list of installed plugins with their status
 */
router.get('/installed', async (req, res) => {
  try {
    const installed = await PluginAccounts.filter(await PluginInstaller.getInstalledPlugins(), req.user.userId);
    const stats = { totalPlugins: installed.length };

    res.json({
      success: true,
      plugins: installed,
      stats: stats,
    });
  } catch (error) {
    console.error('[PluginRoutes] Error getting installed plugins:', error);
    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
});

/**
 * GET /api/plugins/installed/:name
 * Get details of a specific installed plugin
 */
router.get('/installed/:name', async (req, res) => {
  try {
    const { name } = req.params;
    const plugin = PluginManager.getPlugin(name);

    if (!plugin) {
      return res.status(404).json({
        success: false,
        error: `Plugin '${name}' not found`,
      });
    }

    const isValid = await PluginInstaller.validatePlugin(name);
    const manifest = plugin.manifest || {};

    res.json({
      success: true,
      plugin: {
        name: plugin.name,
        displayName: plugin.displayName,
        version: plugin.version,
        description: plugin.description,
        author: plugin.author,
        isValid,
        tools: (manifest.tools || []).map((t) => ({
          type: t.type,
          title: t.schema?.title,
          description: t.schema?.description,
          category: t.schema?.category,
          schema: t.schema,
        })),
      },
    });
  } catch (error) {
    console.error('[PluginRoutes] Error getting plugin details:', error);
    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
});

/**
 * GET /api/plugins/installed/:name/source
 * Get source code of an installed plugin
 */
router.get('/installed/:name/source', authenticateToken, async (req, res) => {
  try {
    const { name } = req.params;
    // Use PluginInstaller's pluginsDir for ASAR compatibility
    const pluginPath = path.join(PluginInstaller.pluginsDir, name);

    try {
      await fs.access(pluginPath);
    } catch {
      return res.status(404).json({ success: false, error: 'Plugin not found' });
    }

    const files = {};

    // Read manifest
    try {
      files['manifest.json'] = await fs.readFile(path.join(pluginPath, 'manifest.json'), 'utf-8');
    } catch {}

    // Read package.json
    try {
      files['package.json'] = await fs.readFile(path.join(pluginPath, 'package.json'), 'utf-8');
    } catch {}

    // Read top-level files
    const entries = await fs.readdir(pluginPath, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && !['manifest.json', 'package.json', 'package-lock.json'].includes(entry.name) && !entry.name.startsWith('.')) {
        files[entry.name] = await fs.readFile(path.join(pluginPath, entry.name), 'utf-8');
      }
    }

    // ecosystem assets: also read ecosystem-asset subdirectories so the Plugin Builder
    // can browse/edit bundled agents/workflows/skills/widgets/tools. Without
    // this, ecosystem plugins look empty in the editor.
    const assetDirs = ['agents', 'workflows', 'skills', 'widgets', 'tools'];
    for (const dir of assetDirs) {
      const dirPath = path.join(pluginPath, dir);
      try {
        const dirEntries = await fs.readdir(dirPath, { withFileTypes: true });
        for (const e of dirEntries) {
          if (!e.isFile() || e.name.startsWith('.')) continue;
          const rel = `${dir}/${e.name}`;
          files[rel] = await fs.readFile(path.join(dirPath, e.name), 'utf-8');
        }
      } catch {
        // Directory doesn't exist for this plugin — skip silently
      }
    }

    res.json({ success: true, files });
  } catch (error) {
    console.error('[PluginRoutes] Error getting plugin source:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/plugins/installed/:name/package
 * Get the plugin as a packaged .agnt file (base64 encoded) for publishing to marketplace
 */
router.get('/installed/:name/package', authenticateToken, async (req, res) => {
  try {
    const { name } = req.params;
    // Use PluginInstaller's pluginsDir for ASAR compatibility
    const pluginPath = path.join(PluginInstaller.pluginsDir, name);

    // Check if plugin exists
    try {
      await fs.access(pluginPath);
    } catch {
      return res.status(404).json({ success: false, error: 'Plugin not found' });
    }

    // Always build fresh from the installed folder: a cached archive would
    // publish whatever version was packed first. The whole folder is packed,
    // so tools in subfolders (tools/, lib/) ship with the plugin.
    const distDir = path.join(PluginInstaller.pluginsDir, '..', 'plugin-builds');
    const outputFile = path.join(distDir, `${name}.agnt`);
    const packageBuffer = await packageInstalledPlugin(pluginPath, name, outputFile);
    console.log(`[PluginRoutes] Built package: ${outputFile} (${packageBuffer.length} bytes)`);

    // Return base64 encoded package data
    const base64Data = packageBuffer.toString('base64');

    res.json({
      success: true,
      data: base64Data,
      size: packageBuffer.length,
      fileName: `${name}.agnt`,
    });
  } catch (error) {
    console.error('[PluginRoutes] Error getting plugin package:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ============================================================================
// MARKETPLACE
// ============================================================================

/**
 * GET /api/plugins/marketplace
 * Get list of available plugins from the marketplace
 */
router.get('/marketplace', async (req, res) => {
  try {
    const available = await PluginInstaller.getAvailablePlugins();
    res.json(available);
  } catch (error) {
    console.error('[PluginRoutes] Error fetching marketplace:', error);
    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
});

// ============================================================================
// INSTALL / UNINSTALL
// ============================================================================

/**
 * POST /api/plugins/install
 * Install a plugin from the marketplace
 *
 * Body: { name: string, version?: string }
 */
router.post('/install', requireAuthHeader, accountPluginMutation(async (req, res) => {
  try {
    const { name, version = 'latest' } = req.body;

    if (!name) {
      return res.status(400).json({
        success: false,
        error: 'Plugin name is required',
      });
    }

    console.log(`[PluginRoutes] Installing plugin: ${name}@${version}`);

    // The token reaches the marketplace only if a paid package refuses the
    // download; free packages never trigger a capability request.
    // An existing host package can be activated for this account without replacing
    // code another account already uses. Paid downloads still go through verification.
    const existing = PluginManager.getPlugin(name);
    const listing = (await PluginInstaller.getAvailablePlugins()).plugins?.find(p => p.name === name);
    let result;
    const installedRecord = (await PluginInstaller.getInstalledPlugins()).find(p => p.name === name);
    const reusable = existing && listing && listing.integrity && installedRecord?.integrity === listing.integrity && existing.version === listing.version;
    if (reusable) {
      if (Number(listing.price) > 0) {
        // Prove this account's own paid download entitlement before activating
        // an archive already cached by somebody else. Never inherit their purchase.
        const proofFile = path.join(PluginInstaller.tempDir, crypto.randomUUID() + '.agnt');
        try {
          await PluginInstaller.fetchMarketplaceArchive(listing, proofFile, { authToken: req.headers.authorization || null });
          if (!integrityMatches(listing.integrity, await computeIntegrity(proofFile))) throw new Error('Package integrity mismatch');
        } finally { await fs.unlink(proofFile).catch(() => {}); }
      }
      result = { success: true, pluginName: name, version: existing.version };
    } else {
      if ((await PluginAccounts.owners(name)).some(owner => owner !== req.user.userId)) {
        return res.status(409).json({ success: false, error: 'This package is in use by another account; it cannot be replaced by this install.' });
      }
      // A member of a shared instance adds a plugin themselves when this server's
      // own inspection finds it member-safe, or the owner's policy allows it
      // (pre-approved, or every official plugin). Dependency install scripts never
      // run for a member's install. Anything else becomes a request to the owner.
      if (req.memberActivationOnly) {
        const report = await PluginInstaller.inspectMarketplacePlugin(name, { authToken: req.headers.authorization || null });
        const refusal = memberInstallRefusal(report);
        const grant = memberInstallGrant(name, report, await PluginRequests.policy(), refusal === null);
        if (!grant) {
          // A tampered or uncheckable download is never something to approve.
          if (!report || report.success === false || report.integrityState === 'mismatch') {
            return res.status(403).json({ success: false, code: 'admin_install_required', error: `${refusal || 'It could not be checked.'} Ask the instance owner to add it.` });
          }
          if (Number(listing?.price) > 0) {
            return res.status(403).json({ success: false, code: 'admin_install_required', error: 'Paid plugins need the instance owner to add them first; then you can buy and switch it on.' });
          }
          const { request, created } = await PluginRequests.request(name, req.user.userId, report);
          return res.status(202).json({ success: false, requested: true, code: 'install_requested', request,
            error: created ? `Request sent to the owner. ${refusal}` : 'You already asked for this plugin; the owner will decide.' });
        }
      }
      result = await PluginInstaller.installFromMarketplace(name, version, {
        authToken: req.headers.authorization || null,
        ignoreScripts: !!req.memberActivationOnly,
      });
    }

    if (result.success) {
      await PluginAccounts.add(name, req.user.userId);
      // Reload all plugin processes and wait for completion
      const reloadResults = await reloadAllPlugins();
      result.reloadStatus = reloadResults;

      // Broadcast plugin installed event to all connected clients
      broadcastToUser(req.user.userId, RealtimeEvents.PLUGIN_INSTALLED, {
        name,
        version,
        timestamp: new Date().toISOString(),
      });
    }

    res.json(result);
  } catch (error) {
    console.error('[PluginRoutes] Error installing plugin:', error);
    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
}));

/**
 * POST /api/plugins/install-file
 * Install a plugin from an uploaded file
 *
 * Body: { name: string, fileData: string (base64) }
 */
router.post('/install-file', requireAuthHeader, accountPluginMutation(async (req, res) => {
  try {
    const { name, fileData, fileName } = req.body;

    if (!name || !fileData) {
      return res.status(400).json({
        success: false,
        error: 'Plugin name and fileData are required',
      });
    }

    // Save base64 data to temp file
    const tempPath = path.join(PluginInstaller.tempDir, `${crypto.randomUUID()}-${path.basename(fileName || `${name}.tar.gz`)}`);
    const buffer = Buffer.from(fileData, 'base64');
    await fs.writeFile(tempPath, buffer);

    // Install from file
    const result = await PluginInstaller.installFromFile(tempPath, name);

    // Clean up temp file
    try {
      await fs.unlink(tempPath);
    } catch {}

    if (result.success) {
      await PluginAccounts.add(name, req.user.userId);
      // Reload all plugin processes and wait for completion
      const reloadResults = await reloadAllPlugins();
      result.reloadStatus = reloadResults;
    }

    res.json(result);
  } catch (error) {
    console.error('[PluginRoutes] Error installing plugin from file:', error);
    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
}));

/**
 * DELETE /api/plugins/:name?mode=clean|purge|detach
 * ecosystem assets: Uninstall a plugin in one of three asset-handling modes.
 *   - clean (default): preserve user-modified assets as orphans
 *   - purge: delete all plugin-installed assets regardless of modification
 *   - detach: keep all assets, just unregister the plugin
 */
router.delete('/:name', requireAuthHeader, accountPluginMutation(async (req, res) => {
  try {
    const { name } = req.params;
    const mode = (req.query.mode || 'clean').toString();

    console.log(`[PluginRoutes] Uninstalling plugin: ${name} (mode=${mode})`);
    // A teammate removes only a plugin THEY added. A plugin with no recorded installer (bundled, or the
    // owner's from before per-account installs) would otherwise be uninstalled for everyone.
    if (isNonOwnerMember(req.user.userId) && !(await PluginAccounts.owners(name)).includes(req.user.userId)) {
      return res.status(403).json({ success: false, error: 'You can only remove plugins you added. Ask the instance owner to remove this one.' });
    }

    // Walk + clean up the ecosystem assets first
    let assetResult = null;
    try {
      assetResult = await PluginAssetLoader.uninstallAssets(name, mode, req.user.userId);
    } catch (assetErr) {
      console.error('[PluginRoutes] Asset uninstall error:', assetErr);
      return res.status(400).json({ success: false, error: assetErr.message });
    }

    const others = (await PluginAccounts.owners(name)).filter(owner => owner !== req.user.userId);
    const result = others.length ? { success: true, name } : await PluginInstaller.uninstallPlugin(name);
    if (result.success) await PluginAccounts.remove(name, req.user.userId);
    if (assetResult) result.assetResult = assetResult;

    if (result.success) {
      // Reload all plugin processes and wait for completion
      const reloadResults = await reloadAllPlugins();
      result.reloadStatus = reloadResults;
    }

    res.json(result);
  } catch (error) {
    console.error('[PluginRoutes] Error uninstalling plugin:', error);
    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
}));

/**
 * GET /api/plugins/:name/assets
 * ecosystem assets: Inspect what ecosystem assets a plugin currently owns. Useful for
 * the uninstall confirmation modal so the user can see what will be deleted
 * vs preserved.
 */
router.get('/:name/assets', authenticateToken, async (req, res) => {
  try {
    const { name } = req.params;
    const db = (await import('../models/database/index.js')).default;
    const rows = await new Promise((resolve, reject) => {
      db.all(
        `SELECT a.asset_type, a.asset_slug, a.local_id, a.installed_at, a.deprecated_at,
                CASE a.asset_type
                  WHEN 'agent' THEN (SELECT is_user_modified FROM agents WHERE id = a.local_id)
                  WHEN 'workflow' THEN (SELECT is_user_modified FROM workflows WHERE id = a.local_id)
                  WHEN 'skill' THEN (SELECT is_user_modified FROM skills WHERE id = a.local_id)
                  WHEN 'widget' THEN (SELECT is_user_modified FROM widget_definitions WHERE id = a.local_id)
                  WHEN 'tool' THEN 0
                END AS is_user_modified
         FROM installed_plugin_assets a WHERE plugin_name = ? AND user_id = ?
         ORDER BY a.asset_type, a.asset_slug`,
        [name, req.user.userId],
        (err, r) => (err ? reject(err) : resolve(r || []))
      );
    });
    res.json({ success: true, assets: rows });
  } catch (error) {
    console.error('[PluginRoutes] /assets error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ============================================================================
// PLUGIN TOOLS
// ============================================================================

/**
 * GET /api/plugins/tools
 * Get all tools provided by plugins
 */
router.get('/tools', async (req, res) => {
  try {
    const schemas = await PluginAccounts.filter(PluginManager.getAllPluginSchemas(), req.user.userId, row => row._plugin);

    res.json({
      success: true,
      tools: schemas.map((s) => ({
        type: s.type,
        title: s.title,
        description: s.description,
        category: s.category,
        icon: s.icon,
        plugin: s._plugin,
      })),
      count: schemas.length,
    });
  } catch (error) {
    console.error('[PluginRoutes] Error getting plugin tools:', error);
    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
});

// ============================================================================
// PLUGIN FORGE: BUILD AND INSTALL A DRAFT
// ============================================================================


registerPluginManageRoutes(router, { requireAuthHeader, instanceRole, pluginAccountBoundary });

export default router;
