import db from '../models/database/index.js';
import { v4 as uuidv4 } from 'uuid';
import { getBestChromePath } from '../utils/chrome-detector.js';
import { sandboxFlags } from './browserRuntime.js';
import { notifyWidgetChanged } from '../utils/widgetChangeNotifier.js';
import { isWidgetContentChange } from './widgetProvenance.js';

// --- Persistent Puppeteer browser for thumbnail captures ---
// Lazy-launched on first capture, auto-closes after 60s of inactivity.
// `_activeCaptures` tracks in-flight captures so the idle timer can never
// fire while a screenshot is mid-flight — that's what was causing
// "TargetCloseError: Session closed" mid-capture under load.
// `_browserLaunch` is the launch in progress, shared so captures that arrive
// together start one browser between them rather than one each.
let _browser = null;
let _browserLaunch = null;
let _browserIdleTimer = null;
let _activeCaptures = 0;
const BROWSER_IDLE_MS = 60000;
const BROWSER_CLOSE_GRACE_MS = 5000;

const clamp255 = (n) => Math.max(0, Math.min(255, Math.round(n)));

/**
 * Parse a CSS color string into the RGBA object CDP expects.
 * Supports #rgb, #rgba, #rrggbb, #rrggbbaa, rgb()/rgba() (comma or space
 * separated), and a bare "r,g,b" triplet. Returns null for anything
 * unparseable or fully transparent — a transparent "background" is exactly
 * what we must NOT hand to the compositor.
 */
export function parseCssColorToRgba(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim().toLowerCase();
  if (!raw || raw === 'transparent' || raw === 'none' || raw === 'initial' || raw === 'inherit') return null;

  const hex = raw.match(/^#([0-9a-f]+)$/);
  if (hex) {
    let h = hex[1];
    if (h.length === 3 || h.length === 4) h = h.split('').map((c) => c + c).join('');
    if (h.length !== 6 && h.length !== 8) return null;
    const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
    if (a === 0) return null;
    return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a };
  }

  const fn = raw.match(/^rgba?\(([^)]+)\)$/);
  const body = fn ? fn[1] : (/^[\d.\s,]+$/.test(raw) ? raw : null);
  if (body == null) return null;

  const nums = body.split(/[,\s/]+/).filter(Boolean).map(Number);
  if (nums.length < 3 || nums.slice(0, 3).some((n) => !Number.isFinite(n))) return null;
  const a = nums.length >= 4 && Number.isFinite(nums[3]) ? nums[3] : 1;
  if (a === 0) return null;

  return { r: clamp255(nums[0]), g: clamp255(nums[1]), b: clamp255(nums[2]), a: Math.max(0, Math.min(1, a)) };
}

/**
 * Decide what color the capture composites over.
 *
 * WHY THIS EXISTS: widgets routinely declare `html,body{background:transparent}`
 * so the live preview shows the app's background through the iframe. The client
 * also injects `html,body{background-color:<theme>}` — but it lands FIRST in
 * <head>, so the widget's own rule wins on order at equal specificity and the
 * page really is transparent. In an iframe that's correct; in a screenshot
 * there is nothing behind it, so Chrome paints its default WHITE and a
 * dark-theme widget captures as washed-out grey.
 *
 * Setting the compositor's default background color instead of a CSS rule is
 * the fix that cannot lose a specificity fight, and it reproduces the live
 * preview exactly: transparent page over the app's background.
 *
 * Prefers the explicit color from the client; falls back to the injected CSS
 * so any caller that only sends HTML still gets a correct capture.
 */
export function resolveCaptureBackground({ backgroundColor, html } = {}) {
  const explicit = parseCssColorToRgba(backgroundColor);
  if (explicit) return explicit;

  if (typeof html === 'string') {
    const injected = html.match(/html\s*,\s*body\s*\{\s*background-color\s*:\s*([^;}]+)[;}]/i);
    if (injected) return parseCssColorToRgba(injected[1]);
  }

  return null;
}

async function getThumbnailBrowser() {
  // Mark this capture as in-flight and cancel any pending idle close.
  _activeCaptures += 1;
  clearTimeout(_browserIdleTimer);
  _browserIdleTimer = null;

  if (_browser && _browser.connected) return _browser;

  _browserLaunch ??= launchThumbnailBrowser().finally(() => { _browserLaunch = null; });
  return _browserLaunch;
}

async function launchThumbnailBrowser() {
  const chromePath = getBestChromePath();
  if (!chromePath) throw new Error('No Chrome/Chromium browser found on this system');

  const puppeteer = await import('puppeteer-core');  // headless: 'shell' uses Chrome's classic invisible headless mode.
  // headless: 'new' (and 'true' which maps to it in Puppeteer 24) flashes a
  // visible window on Chrome 132+ / Windows (regression seen in Chrome 150).
  //
  // DO NOT add --window-position/--window-size "belt-and-suspenders" args here.
  // In shell mode there is no window to hide, and a 1x1 off-screen window
  // stalls compositor frame production for every page AFTER the first on this
  // persistent browser: Page.captureScreenshot waits forever for a frame,
  // times out at protocolTimeout (60s), and the retry/fallback path is what
  // produced the grey/blank thumbnails users saw on any widget whose styles
  // (opacity fades, transitions) widened the race window. Verified 2026-08-04:
  // with the args, page 2+ hangs 100% of the time; without them, 16/16 capture
  // cases (opacity, transitions, animations, backdrop-filter, WebGL, canvas)
  // pass in 20-70ms on a shared browser.
  const browser = await puppeteer.default.launch({
    headless: 'shell',
    executablePath: chromePath,
    protocolTimeout: 60000,
    args: [
      // The sandbox stays ON except where Chrome cannot run with it (a container,
      // or root on Linux): browserRuntime.js. Widgets are HTML from libraries and
      // marketplaces, rendered with web security off below; the sandbox is what
      // contains a renderer exploit in one of them.
      ...sandboxFlags(),
      '--disable-web-security',
      '--disable-features=IsolateOrigins,site-per-process',
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--allow-file-access-from-files',
      '--autoplay-policy=no-user-gesture-required',
      '--enable-experimental-web-platform-features',
      '--enable-webgl',
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-gpu-rasterization',
    ],
  });

  // A dropped connection can leave Chrome running with nothing left to close it.
  browser.on('disconnected', () => {
    if (_browser === browser) _browser = null;
    killBrowserProcess(browser);
  });
  _browser = browser;
  return browser;
}

function killBrowserProcess(browser) {
  try { browser.process()?.kill('SIGKILL'); } catch {}
}

/**
 * Close a browser, killing its process if close() fails or does not finish
 * within the grace period, so no Chrome outlives our reference to it.
 */
function shutDownBrowser(browser) {
  const killTimer = setTimeout(() => killBrowserProcess(browser), BROWSER_CLOSE_GRACE_MS);
  killTimer.unref?.();
  Promise.resolve()
    .then(() => browser.close())
    .catch(() => killBrowserProcess(browser))
    .finally(() => clearTimeout(killTimer));
}

/**
 * Release a capture slot. Schedules the idle close only when nothing else
 * is in flight. Callers must invoke this in their `finally` to avoid
 * leaking the browser open forever.
 */
function releaseThumbnailBrowser() {
  _activeCaptures = Math.max(0, _activeCaptures - 1);
  if (_activeCaptures === 0) {
    clearTimeout(_browserIdleTimer);
    _browserIdleTimer = setTimeout(closeThumbnailBrowser, BROWSER_IDLE_MS);
  }
}

function closeThumbnailBrowser() {
  // Belt-and-suspenders: if somehow this fires while a capture is active,
  // bail out — releaseThumbnailBrowser will schedule a new close.
  if (_activeCaptures > 0) return;
  if (_browser) {
    const browser = _browser;
    _browser = null;
    shutDownBrowser(browser);
  }
}

/**
 * Stamp a unique token into a widget document so a screenshot can be *proven*
 * to be of that document.
 *
 * The marker is injected as the first thing inside <head> (falling back to just
 * after <html>, then to the very start) so it runs before any widget script
 * that might throw and abort the rest of the document.
 */
function stampCaptureToken(html, token) {
  const marker = `<script>document.documentElement.dataset.agntCapture=${JSON.stringify(token)}</script>`;
  for (const tag of [/<head[^>]*>/i, /<html[^>]*>/i]) {
    const m = tag.exec(html);
    if (m) {
      const at = m.index + m[0].length;
      return html.slice(0, at) + marker + html.slice(at);
    }
  }
  return marker + html;
}

class WidgetDefinitionService {
  /**
   * List widget definitions for the user (+ shared ones).
   *
   * The list response intentionally omits `source_code` because it can be
   * megabytes per widget (full HTML/JS) and a large user library would
   * otherwise pin tens of MB in the frontend Vuex store. Callers that need
   * the source (the renderer iframe, the Forge editor, thumbnail capture)
   * fetch it on demand via GET /:widgetId, which returns the full row.
   */
  async getAllWidgets(req, res) {
    try {
      const userId = req.user?.id || req.user?.userId;
      const rows = await new Promise((resolve, reject) => {
        db.all(
          `SELECT * FROM widget_definitions
           WHERE user_id = ? OR (is_shared = 1 AND user_id NOT LIKE 'scope:%')
           ORDER BY updated_at DESC`,
          [userId || ''],
          (err, rows) => (err ? reject(err) : resolve(rows || [])),
        );
      });

      const widgets = rows.map((row) => {
        const { source_code: _omitSource, ...rest } = row;
        return {
          ...rest,
          config: JSON.parse(rest.config || '{}'),
          data_bindings: JSON.parse(rest.data_bindings || '[]'),
          default_size: JSON.parse(rest.default_size || '{"cols":4,"rows":3}'),
          min_size: JSON.parse(rest.min_size || '{"cols":2,"rows":2}'),
          useThemeStyles: rest.use_theme_styles !== 0,
        };
      });

      res.json({ widgets });
    } catch (error) {
      console.error('Error fetching widget definitions:', error);
      res.status(500).json({ error: 'Failed to fetch widget definitions' });
    }
  }

  /**
   * Get a single widget definition by ID.
   */
  async getWidget(req, res) {
    try {
      const { widgetId } = req.params;
      const row = await new Promise((resolve, reject) => {
        db.get('SELECT * FROM widget_definitions WHERE id = ?', [widgetId], (err, row) =>
          err ? reject(err) : resolve(row),
        );
      });

      if (!row) {
        return res.status(404).json({ error: 'Widget definition not found' });
      }

      const widget = {
        ...row,
        config: JSON.parse(row.config || '{}'),
        data_bindings: JSON.parse(row.data_bindings || '[]'),
        default_size: JSON.parse(row.default_size || '{"cols":4,"rows":3}'),
        min_size: JSON.parse(row.min_size || '{"cols":2,"rows":2}'),
        useThemeStyles: row.use_theme_styles !== 0,
      };

      res.json({ widget });
    } catch (error) {
      console.error('Error fetching widget definition:', error);
      res.status(500).json({ error: 'Failed to fetch widget definition' });
    }
  }

  /**
   * Create a new widget definition.
   */
  async createWidget(req, res) {
    try {
      const userId = req.user?.id || req.user?.userId;
      const {
        name,
        description,
        icon,
        category,
        widget_type,
        source_code,
        config,
        data_bindings,
        default_size,
        min_size,
        thumbnail,
        useThemeStyles,
      } = req.body;

      if (!name) {
        return res.status(400).json({ error: 'name is required' });
      }

      const id = 'cw_' + uuidv4().replace(/-/g, '').slice(0, 12);

      await new Promise((resolve, reject) => {
        db.run(
          `INSERT INTO widget_definitions
           (id, user_id, name, description, icon, category, widget_type, source_code, config, data_bindings, default_size, min_size, thumbnail)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            userId || 'anonymous',
            name,
            description || '',
            icon || 'fas fa-puzzle-piece',
            category || 'custom',
            widget_type || 'html',
            source_code || '',
            JSON.stringify(config || {}),
            JSON.stringify(data_bindings || []),
            JSON.stringify(default_size || { cols: 4, rows: 3 }),
            JSON.stringify(min_size || { cols: 2, rows: 2 }),
            thumbnail || null,
          ],
          (err) => (err ? reject(err) : resolve()),
        );
      });

      // Set use_theme_styles separately (column may not exist on older DBs)
      if (useThemeStyles !== undefined) {
        await new Promise((resolve) => {
          db.run(
            `UPDATE widget_definitions SET use_theme_styles = ? WHERE id = ?`,
            [useThemeStyles ? 1 : 0, id],
            () => resolve(),
          );
        });
      }

      notifyWidgetChanged({ widgetId: id, userId, action: 'created', source: 'api-create' });

      res.status(201).json({
        message: 'Widget definition created',
        id,
        widget: {
          id,
          user_id: userId || 'anonymous',
          name,
          description: description || '',
          icon: icon || 'fas fa-puzzle-piece',
          category: category || 'custom',
          widget_type: widget_type || 'html',
          source_code: source_code || '',
          config: config || {},
          data_bindings: data_bindings || [],
          default_size: default_size || { cols: 4, rows: 3 },
          min_size: min_size || { cols: 2, rows: 2 },
          useThemeStyles: useThemeStyles !== false,
          is_shared: 0,
          is_published: 0,
          version: '1.0.0',
        },
      });
    } catch (error) {
      console.error('Error creating widget definition:', error);
      res.status(500).json({ error: 'Failed to create widget definition' });
    }
  }

  /**
   * Update a widget definition.
   */
  async updateWidget(req, res) {
    try {
      const { widgetId } = req.params;
      const {
        name,
        description,
        icon,
        category,
        widget_type,
        source_code,
        config,
        data_bindings,
        default_size,
        min_size,
        is_shared,
        thumbnail,
        useThemeStyles,
      } = req.body;

      // Check existence (and read what the provenance check compares against)
      const existing = await new Promise((resolve, reject) => {
        db.get(
          'SELECT id, source_code, config, data_bindings FROM widget_definitions WHERE id = ? AND user_id = ?',
          [widgetId, req.user?.id || req.user?.userId],
          (err, row) => (err ? reject(err) : resolve(row)),
        );
      });

      if (!existing) {
        return res.status(404).json({ error: 'Widget definition not found' });
      }

      // PRD-057: a plugin widget the USER edited keeps their edits across plugin
      // updates. Only a real content change counts; placing, resizing or a
      // thumbnail capture must not freeze the widget on its first version.
      if (isWidgetContentChange(existing, req.body)) {
        await new Promise((resolve) => {
          db.run(
            `UPDATE widget_definitions SET is_user_modified = 1 WHERE id = ? AND user_id = ? AND source_plugin IS NOT NULL`,
            [widgetId, req.user?.id || req.user?.userId],
            () => resolve()
          );
        });
      }

      await new Promise((resolve, reject) => {
        db.run(
          `UPDATE widget_definitions SET
             name = COALESCE(?, name),
             description = COALESCE(?, description),
             icon = COALESCE(?, icon),
             category = COALESCE(?, category),
             widget_type = COALESCE(?, widget_type),
             source_code = COALESCE(?, source_code),
             config = COALESCE(?, config),
             data_bindings = COALESCE(?, data_bindings),
             default_size = COALESCE(?, default_size),
             min_size = COALESCE(?, min_size),
             is_shared = COALESCE(?, is_shared),
             thumbnail = COALESCE(?, thumbnail),
             updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND user_id = ?`,
          [
            name || null,
            description !== undefined ? description : null,
            icon || null,
            category || null,
            widget_type || null,
            source_code !== undefined ? source_code : null,
            config ? JSON.stringify(config) : null,
            data_bindings ? JSON.stringify(data_bindings) : null,
            default_size ? JSON.stringify(default_size) : null,
            min_size ? JSON.stringify(min_size) : null,
            is_shared !== undefined ? (is_shared ? 1 : 0) : null,
            thumbnail !== undefined ? thumbnail : null,
            widgetId,
            req.user?.id || req.user?.userId,
          ],
          (err) => (err ? reject(err) : resolve()),
        );
      });

      // Update use_theme_styles separately (column may not exist on older DBs)
      if (useThemeStyles !== undefined) {
        await new Promise((resolve) => {
          db.run(
            `UPDATE widget_definitions SET use_theme_styles = ? WHERE id = ? AND user_id = ?`,
            [useThemeStyles ? 1 : 0, widgetId, req.user?.id || req.user?.userId],
            () => resolve(), // Ignore error if column doesn't exist
          );
        });
      }

      notifyWidgetChanged({
        widgetId,
        userId: req.user?.id || req.user?.userId,
        action: 'updated',
        source: 'api-update',
      });

      res.json({ message: 'Widget definition updated', id: widgetId });
    } catch (error) {
      console.error('Error updating widget definition:', error);
      res.status(500).json({ error: 'Failed to update widget definition' });
    }
  }

  /**
   * Delete a widget definition.
   */
  async deleteWidget(req, res) {
    try {
      const { widgetId } = req.params;

      await new Promise((resolve, reject) => {
        db.run('DELETE FROM widget_definitions WHERE id = ? AND user_id = ?', [widgetId, req.user?.id || req.user?.userId], (err) =>
          err ? reject(err) : resolve(),
        );
      });

      notifyWidgetChanged({
        widgetId,
        userId: req.user?.id || req.user?.userId,
        action: 'deleted',
        source: 'api-delete',
      });

      res.json({ message: 'Widget definition deleted', id: widgetId });
    } catch (error) {
      console.error('Error deleting widget definition:', error);
      res.status(500).json({ error: 'Failed to delete widget definition' });
    }
  }

  /**
   * Duplicate a widget definition.
   */
  async duplicateWidget(req, res) {
    try {
      const { widgetId } = req.params;
      const userId = req.user?.id || req.user?.userId;

      const original = await new Promise((resolve, reject) => {
        db.get('SELECT * FROM widget_definitions WHERE id = ?', [widgetId], (err, row) =>
          err ? reject(err) : resolve(row),
        );
      });

      if (!original) {
        return res.status(404).json({ error: 'Widget definition not found' });
      }

      const newId = 'cw_' + uuidv4().replace(/-/g, '').slice(0, 12);

      await new Promise((resolve, reject) => {
        db.run(
          `INSERT INTO widget_definitions
           (id, user_id, name, description, icon, category, widget_type, source_code, config, data_bindings, default_size, min_size, thumbnail)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            newId,
            userId || original.user_id,
            original.name + ' (copy)',
            original.description,
            original.icon,
            original.category,
            original.widget_type,
            original.source_code,
            original.config,
            original.data_bindings,
            original.default_size,
            original.min_size,
            original.thumbnail,
          ],
          (err) => (err ? reject(err) : resolve()),
        );
      });

      notifyWidgetChanged({ widgetId: newId, userId, action: 'created', source: 'api-duplicate' });

      res.status(201).json({ message: 'Widget duplicated', id: newId });
    } catch (error) {
      console.error('Error duplicating widget definition:', error);
      res.status(500).json({ error: 'Failed to duplicate widget definition' });
    }
  }

  /**
   * Export a widget definition as JSON.
   */
  async exportWidget(req, res) {
    try {
      const { widgetId } = req.params;
      const row = await new Promise((resolve, reject) => {
        db.get('SELECT * FROM widget_definitions WHERE id = ?', [widgetId], (err, row) =>
          err ? reject(err) : resolve(row),
        );
      });

      if (!row) {
        return res.status(404).json({ error: 'Widget definition not found' });
      }

      const exportData = {
        _format: 'agnt-widget',
        _version: '1.0.0',
        name: row.name,
        description: row.description,
        icon: row.icon,
        category: row.category,
        widget_type: row.widget_type,
        source_code: row.source_code,
        config: JSON.parse(row.config || '{}'),
        data_bindings: JSON.parse(row.data_bindings || '[]'),
        default_size: JSON.parse(row.default_size || '{"cols":4,"rows":3}'),
        min_size: JSON.parse(row.min_size || '{"cols":2,"rows":2}'),
        exported_at: new Date().toISOString(),
      };

      res.json({ export: exportData });
    } catch (error) {
      console.error('Error exporting widget:', error);
      res.status(500).json({ error: 'Failed to export widget' });
    }
  }

  /**
   * Import a widget definition from JSON.
   */
  async importWidget(req, res) {
    try {
      const userId = req.user?.id || req.user?.userId;
      const { widget_data } = req.body;

      if (!widget_data || widget_data._format !== 'agnt-widget') {
        return res.status(400).json({ error: 'Invalid widget import data' });
      }

      // Delegate to createWidget with the parsed data — it emits the
      // 'created' notification, so importWidget must not emit its own.
      req.body = {
        name: widget_data.name,
        description: widget_data.description,
        icon: widget_data.icon,
        category: widget_data.category,
        widget_type: widget_data.widget_type,
        source_code: widget_data.source_code,
        config: widget_data.config,
        data_bindings: widget_data.data_bindings,
        default_size: widget_data.default_size,
        min_size: widget_data.min_size,
      };

      return this.createWidget(req, res);
    } catch (error) {
      console.error('Error importing widget:', error);
      res.status(500).json({ error: 'Failed to import widget' });
    }
  }

  /**
   * Capture a widget thumbnail using Puppeteer (server-side screenshot).
   *
   * Uses a PERSISTENT browser instance (lazy-launched, auto-closes after 60s
   * idle) so we don't pay the Chrome+SwiftShader startup cost on every capture.
   * Auto-dismisses alert/confirm/prompt dialogs so widgets with popups don't block.
   */
  async captureThumbnail(req, res) {
    const { html, storageData, backgroundColor } = req.body;
    if (!html) {
      return res.status(400).json({ error: 'html is required' });
    }

    let page = null;
    let captureToken = null;

    try {
      const browser = await getThumbnailBrowser();
      page = await browser.newPage();
      await page.setViewport({ width: 1200, height: 630 });

      // Composite over the app's theme background rather than Chrome's default
      // white. See resolveCaptureBackground() — widgets that declare their own
      // `background: transparent` (most of them) capture as a white/grey mess
      // without this, because CSS injected into <head> loses to the widget's
      // own rule on cascade order.
      const captureBg = resolveCaptureBackground({ backgroundColor, html });
      if (captureBg) {
        try {
          const cdp = await page.createCDPSession();
          await cdp.send('Emulation.setDefaultBackgroundColorOverride', { color: captureBg });
        } catch (err) {
          // Non-fatal: worst case we're back to Chrome's default background.
          console.warn('[widget-thumbnail] background override failed:', err?.message);
        }
      }

      // Auto-dismiss any alert/confirm/prompt dialogs
      page.on('dialog', (dialog) => dialog.dismiss().catch(() => {}));

      // Navigate to a lightweight endpoint to establish the localhost origin.
      // Use 'domcontentloaded' rather than 'load' so we don't wait on subresources
      // we don't care about, and keep the timeout shorter — under autosave load
      // the same backend handles many concurrent captures, so a long timeout
      // here just means a stale navigation is still in flight when we evaluate.
      const port = process.env.PORT || 3333;
      try {
        await page.goto(`http://localhost:${port}/api/health`, {
          waitUntil: 'domcontentloaded',
          timeout: 5000,
        });
      } catch {
        // Origin is likely established even on timeout — continue
      }

      // Inject ALL of localStorage (same keys/values as the real app).
      // Retry on "Execution context was destroyed" — that error means a
      // still-in-flight navigation completed mid-evaluate, which can happen
      // when /api/health was slow under load and goto silently timed out above.
      if (storageData && typeof storageData === 'object') {
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            await page.evaluate((data) => {
              for (const [key, value] of Object.entries(data)) {
                try { localStorage.setItem(key, value); } catch {}
              }
            }, storageData);
            break;
          } catch (err) {
            const racy = /Execution context was destroyed|Target closed|Most likely the page has been closed/i.test(err?.message || '');
            if (!racy || attempt === 2) throw err;
            await new Promise((r) => setTimeout(r, 200));
          }
        }
      }

      // Load the widget HTML. The race with a fallback timer keeps complex
      // widgets (Three.js, canvas, blocking scripts) from hanging forever, but
      // it can also resolve while setContent is STILL in flight - typically
      // when the /api/health goto above silently timed out and its navigation
      // is only now completing. In that window the page still shows the health
      // endpoint, so the screenshot came back as Chrome's JSON view of
      // {"status":"OK"} (a deterministic ~12KB JPEG) and got persisted as the
      // widget's thumbnail. Stamp the document and refuse to shoot until the
      // stamp is verifiably on screen.
      captureToken = `agnt-cap-${uuidv4()}`;
      const stampedHtml = stampCaptureToken(html, captureToken);

      const captureVerifiedFrame = async () => {
        await Promise.race([
          page.setContent(stampedHtml, { waitUntil: 'domcontentloaded', timeout: 15000 }),
          new Promise((r) => setTimeout(r, 8000)),
        ]);

        // The content is in the document...
        await page.waitForFunction(
          (token) => document.documentElement?.dataset?.agntCapture === token,
          { timeout: 5000, polling: 100 },
          captureToken,
        );

        // Give canvas/WebGL/Three.js/API-fetching apps time to render
        await new Promise((r) => setTimeout(r, 3000));

        // ...and it is STILL the document now, at the moment we shoot. The
        // in-flight /api/health navigation can commit during that settle and
        // replace the widget wholesale; shooting then persists a picture of the
        // health endpoint as this widget's thumbnail.
        const intact = await page.evaluate(
          (token) => document.documentElement?.dataset?.agntCapture === token,
          captureToken,
        );
        if (!intact) throw new Error('widget document was replaced before capture');

        return page.screenshot({ type: 'jpeg', quality: 85 });
      };

      let screenshotBuffer;
      try {
        screenshotBuffer = await captureVerifiedFrame();
      } catch {
        // The stale navigation has committed by the second attempt, so the
        // retry runs against a page with nothing left in flight.
        screenshotBuffer = await captureVerifiedFrame();
      }

      const base64 = 'data:image/jpeg;base64,' + screenshotBuffer.toString('base64');
      res.json({ thumbnail: base64 });
    } catch (error) {
      console.error('Error capturing widget thumbnail:', error);
      // Only fall back to a raw screenshot when the widget document is
      // verifiably on screen. A blind fallback here is the same defect one
      // level down: it is how an image of an unrelated page ends up saved as
      // a widget thumbnail. Returning an error is better than returning a lie.
      if (page && captureToken) {
        try {
          const onScreen = await page.evaluate(
            (token) => document.documentElement?.dataset?.agntCapture === token,
            captureToken,
          );
          if (onScreen) {
            const fallback = await page.screenshot({ type: 'jpeg', quality: 85 });
            const base64 = 'data:image/jpeg;base64,' + fallback.toString('base64');
            return res.json({ thumbnail: base64 });
          }
        } catch {}
      }
      res.status(500).json({ error: 'Failed to capture thumbnail' });
    } finally {
      if (page) await page.close().catch(() => {});
      // Release the in-flight slot so the idle timer can schedule a close
      // once everything settles. Counter-based so concurrent captures don't
      // close the browser out from under each other.
      releaseThumbnailBrowser();
    }
  }
}

/**
 * PRD-057: Programmatic widget import — used by PluginAssetLoader.
 * Creates a widget_definitions row, optionally stamping source_plugin.
 *
 * @param {object} envelope    parsed widget envelope ({ _format, _version, payload? } or flat fields)
 * @param {string} userId      importing user id
 * @param {object} [options]
 * @param {string} [options.sourcePlugin]
 * @returns {Promise<{ id: string }>}
 */
export async function importWidgetEnvelope(envelope, userId, options = {}) {
  if (!envelope || envelope._format !== 'agnt-widget') {
    throw new Error('Invalid widget envelope (_format must be "agnt-widget")');
  }

  // Support both flat envelopes (existing exportWidget format) and nested payload form
  const data = envelope.payload || envelope;

  const id = 'cw_' + uuidv4().replace(/-/g, '').slice(0, 12);

  await new Promise((resolve, reject) => {
    db.run(
      `INSERT INTO widget_definitions
       (id, user_id, name, description, icon, category, widget_type, source_code, config, data_bindings, default_size, min_size, thumbnail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        userId || 'anonymous',
        data.name || 'Imported Widget',
        data.description || '',
        data.icon || 'fas fa-puzzle-piece',
        data.category || 'custom',
        data.widget_type || 'html',
        data.source_code || '',
        JSON.stringify(data.config || {}),
        JSON.stringify(data.data_bindings || []),
        JSON.stringify(data.default_size || { cols: 4, rows: 3 }),
        JSON.stringify(data.min_size || { cols: 2, rows: 2 }),
        data.thumbnail || null,
      ],
      (err) => (err ? reject(err) : resolve())
    );
  });

  if (options.sourcePlugin) {
    await new Promise((resolve, reject) => {
      db.run(
        `UPDATE widget_definitions SET source_plugin = ?, is_user_modified = 0 WHERE id = ?`,
        [options.sourcePlugin, id],
        (err) => (err ? reject(err) : resolve())
      );
    });
  }

  // Announce after BOTH writes, so a listener that re-fetches on this event
  // always sees the fully-stamped row rather than a half-written one.
  notifyWidgetChanged({ widgetId: id, userId, action: 'created', source: 'plugin-import' });

  return { id };
}

export default new WidgetDefinitionService();
