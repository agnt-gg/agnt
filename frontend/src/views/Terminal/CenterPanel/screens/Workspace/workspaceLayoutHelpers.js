import { getWidget } from '@/utils/canvas/widgetRegistry.js';
import { findEmptySlot, clampInstance, GRID_COLS, GRID_ROWS } from '@/utils/canvas/gridUtils.js';
import { STORAGE_KEY, LEGACY_KEY, CHAT_STORAGE_KEY } from './workspaceStorage.js';



/** v1 surface types → registry widget ids (used only for one-shot migration). */
export const LEGACY_SURFACE_WIDGET = {
  workflow: 'workflow-forge',
  tool: 'tool-forge',
  agent: 'agent-forge',
  artifact: 'artifacts',
  traces: 'traces',
  dashboard: 'dashboard',
  goals: 'goals',
  memory: 'memory',
};

export const newId = (prefix) => `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

export const blankWorkspace = (name = 'Workspace', { bootShell = false } = {}) => ({
  id: newId('ws'),
  name,
  // The name we MINTED it with, so a later rename is detectable without
  // pattern-matching the user's own text. See isStockBlank.
  defaultName: name,
  // True only for the shell auto-minted because localStorage was empty. A tab
  // the user asked for is never a boot shell, however empty it looks.
  ...(bootShell ? { bootShell: true } : {}),
  widgets: [clampInstance({
    instanceId: newId('w'),
    widgetId: 'workspace-chat',
    // Primary chat: chatKey '' binds the workspace's own conversation
    // (workspace:<wsId>). Chats added LATER get chatKey = their instanceId,
    // i.e. their own blank conversation — see addWidget.
    chatKey: '',
    col: 0, row: 0, cols: 3, rows: 8,
    collapsed: false, visible: true, zIndex: 1,
  })],
  createdAt: Date.now(),
  // Per-workspace AI provider override. null = inherit global default.
  // Rides sync (lives inside the workspace object). See workspace-sync package.
  ai: null,
  // channelKey → conversationId for server-backed chat history sync.
  channelConversations: {},
});

/**
 * Stock boot shell: the untouched tab auto-minted when localStorage was empty.
 * Such a shell must NOT re-push after the server already has real tabs, or
 * every device adds one.
 *
 * Identified by PROVENANCE, never by a name-shaped regex. Matching
 * /^Workspace \d+$/ meant a user who named a tab "Workspace 2" and left it
 * empty had it silently deleted on the next hydrate. Deleting a tab the user
 * made is unrecoverable; keeping a stray empty one costs a click.
 */
export function isStockBlank(ws) {
  if (!ws || ws.bootShell !== true) return false;
  // Renamed => the user adopted it. Legacy rows carry no defaultName and are
  // never auto-deleted.
  if (typeof ws.name !== 'string' || typeof ws.defaultName !== 'string') return false;
  if (ws.name.trim() !== ws.defaultName.trim()) return false;
  // A conversation id is only recorded once a turn actually ran here
  // (Workspace.vue -> setChannelConversation), so this is "has real content".
  if (Object.keys(ws.channelConversations || {}).length > 0) return false;
  const widgets = Array.isArray(ws.widgets) ? ws.widgets : [];
  if (widgets.length > 1) return false;
  if (widgets.length === 1 && widgets[0]?.widgetId !== 'workspace-chat') return false;
  return true;
}

// clampInstance lives in gridUtils — ONE implementation shared with the
// custom-page store, so both surfaces enforce the identical grid invariant
// (and a fix to one is a fix to both).

/** Default footprint for a widget, from its registry definition. */
export function defaultSizeFor(widgetId) {
  const def = getWidget(widgetId);
  return {
    cols: Math.min(def?.defaultSize?.cols || 6, GRID_COLS),
    rows: Math.min(def?.defaultSize?.rows || 4, GRID_ROWS),
  };
}

/**
 * Largest free rectangle on the grid, by area.
 *
 * Brute-force maximal-rectangle scan. The grid is 12x8, so this is ~100 cells
 * and a few thousand comparisons — immeasurable, and far clearer than an
 * incremental structure would be.
 */
export function largestFreeRect(existing) {
  const occupied = Array.from({ length: GRID_ROWS }, () => new Uint8Array(GRID_COLS));
  for (const w of existing) {
    if (w.visible === false) continue;
    for (let r = Math.max(0, w.row); r < Math.min(w.row + w.rows, GRID_ROWS); r++) {
      for (let c = Math.max(0, w.col); c < Math.min(w.col + w.cols, GRID_COLS); c++) {
        occupied[r][c] = 1;
      }
    }
  }

  let best = { col: 0, row: 0, cols: 0, rows: 0, area: 0 };
  for (let r = 0; r < GRID_ROWS; r++) {
    for (let c = 0; c < GRID_COLS; c++) {
      if (occupied[r][c]) continue;
      // Grow downward, shrinking the usable width as each new row narrows it.
      let width = GRID_COLS;
      for (let rr = r; rr < GRID_ROWS; rr++) {
        let cc = c;
        while (cc < c + width && cc < GRID_COLS && !occupied[rr][cc]) cc++;
        width = cc - c;
        if (width === 0) break;
        const area = width * (rr - r + 1);
        if (area > best.area) best = { col: c, row: r, cols: width, rows: rr - r + 1, area };
      }
    }
  }
  return best;
}

/**
 * How much of the empty-space prompt fits in a gap this size?
 *
 * Measured in PIXELS, deliberately. A gap's cell count says nothing about
 * whether "Empty canvas" fits inside it — cellWidth is (containerWidth +
 * GAP) / 12, so the same 3x2 gap is 90px wide in a narrow window and 400px
 * wide on a monitor. Pixels are the thing the text actually has to fit into.
 *
 * Thresholds are the rendered sizes of the tiers themselves: the hint line is
 * ~240px unwrapped, icon + label stack ~140px, and below ~64x52 an icon is
 * just noise in a sliver.
 *
 * @returns {'full'|'compact'|'mark'|null} null = leave the gap alone.
 */
export function emptyTierFor(width, height) {
  if (width >= 260 && height >= 148) return 'full';
  if (width >= 148 && height >= 84) return 'compact';
  if (width >= 64 && height >= 52) return 'mark';
  return null;
}

/** Is a footprint entirely free at this origin? */
export function fitsAt(existing, col, row, cols, rows) {
  if (col < 0 || row < 0 || col + cols > GRID_COLS || row + rows > GRID_ROWS) return false;
  return !existing.some((w) =>
    w.visible !== false &&
    col < w.col + w.cols && w.col < col + cols &&
    row < w.row + w.rows && w.row < row + rows);
}

/**
 * Place a widget.
 *
 * 1. Registry default footprint in the first free slot — the common case.
 * 2. If it doesn't fit anywhere, FILL THE LARGEST FREE RECTANGLE instead.
 *    A widget's defaultSize is a preference, not a requirement; a Workflow
 *    Forge that declares 12x8 should still be placeable next to three other
 *    windows, just smaller. Stacking it at the origin (the old behaviour) hid
 *    whatever was already there.
 * 3. Only when the canvas is genuinely full does it overlay at the origin —
 *    which is also what a crowded custom page does.
 *
 * `max` caps the footprint. defaultSize is what a widget wants when the USER
 * asks for it; an auto-opened window was not asked for, and every screen
 * widget declares 12x8 — exactly the whole grid — so on an otherwise empty
 * canvas an auto-open covered the entire workspace. Capping at the call site
 * keeps "screens are big" true for a deliberate open and false for a reflex.
 */
export function placeInstance(existing, widgetId, at = null, max = null) {
  const declared = defaultSizeFor(widgetId);
  const want = max
    ? {
      cols: Math.max(1, Math.min(declared.cols, max.cols ?? GRID_COLS)),
      rows: Math.max(1, Math.min(declared.rows, max.rows ?? GRID_ROWS)),
    }
    : declared;
  const occupied = existing.filter((w) => w.visible !== false);

  // Explicit drop point (drag from the palette). Honour it when the footprint
  // fits there, shrinking to the grid edge if the user aimed near it.
  if (at) {
    const cols = Math.min(want.cols, GRID_COLS - at.col);
    const rows = Math.min(want.rows, GRID_ROWS - at.row);
    if (cols > 0 && rows > 0 && fitsAt(occupied, at.col, at.row, cols, rows)) {
      return { col: at.col, row: at.row, cols, rows };
    }
    // Aimed at an occupied spot — fall through and pack it properly rather
    // than dropping a window on top of an existing one.
  }

  // Trust but VERIFY WITH THE RIGHT PREDICATE.
  //
  // findEmptySlot never fails: when nothing fits it walks a fallback ladder of
  // smaller footprints and, failing that, returns {col:0,row:0} to overlap at
  // the origin. Both of those answers describe a slot for a DIFFERENT size
  // than the one asked for, so applying `want` to them is wrong — and a bounds
  // check cannot catch it, because a 12x8 at the origin is perfectly in-bounds
  // while covering every other window. fitsAt is the actual question: is this
  // footprint free, here, right now.
  const slot = findEmptySlot(occupied, want.cols, want.rows);
  if (slot && fitsAt(occupied, slot.col, slot.row, want.cols, want.rows)) {
    return { ...slot, ...want };
  }

  // Too big for any gap — fill the biggest one instead of forcing the size.
  const free = largestFreeRect(occupied);
  if (free.area > 0) {
    return {
      col: free.col,
      row: free.row,
      cols: Math.min(want.cols, free.cols),
      rows: Math.min(want.rows, free.rows),
    };
  }

  return { col: 0, row: 0, cols: Math.min(want.cols, GRID_COLS), rows: Math.min(want.rows, GRID_ROWS) };
}

export function migrateV1(parsed) {
  const out = { workspaces: [], activeId: parsed.activeId, autoOpen: parsed.autoOpen };
  for (const ws of parsed.workspaces || []) {
    const next = { id: ws.id, name: ws.name, widgets: [], createdAt: ws.createdAt || Date.now() };
    for (const key of ws.surfaces || []) {
      if (key === 'chat') continue;
      const type = key.includes(':') ? key.slice(0, key.indexOf(':')) : key;
      const widgetId = LEGACY_SURFACE_WIDGET[type];
      if (!widgetId) continue;
      const geom = ws.customLayout && ws.geometry?.[key]
        ? ws.geometry[key]
        : placeInstance(next.widgets, widgetId);
      next.widgets.push(clampInstance({
        instanceId: newId('w'),
        widgetId,
        col: geom.col, row: geom.row, cols: geom.cols, rows: geom.rows,
        collapsed: false, visible: true, zIndex: 1,
      }));
    }
    out.workspaces.push(next);
  }
  return out.workspaces.length ? out : null;
}

export function load() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.workspaces) && parsed.workspaces.length) {
        for (const ws of parsed.workspaces) {
          // Arrow wrapper is deliberate: `.map(clampInstance)` would pass the index
    // and the array as the grid bounds.
    ws.widgets = Array.isArray(ws.widgets) ? ws.widgets.map((w) => clampInstance(w)) : [];
        }
        return parsed;
      }
    }
    // One-shot migration from the v1 (surface-based) shape.
    const legacy = localStorage.getItem(LEGACY_KEY);
    if (legacy) {
      const migrated = migrateV1(JSON.parse(legacy));
      if (migrated) return migrated;
    }
  } catch (e) {
    console.warn('[useWorkspaces] failed to load persisted state:', e);
  }
  return null;
}

/**
 * Conversation channel for a chat widget instance.
 *
 * chatKey '' (or absent — pre-multichat persisted instances) = the primary
 * chat, bound to the workspace's own conversation. Any other chatKey scopes
 * the channel to that instance, giving it an independent, initially BLANK
 * conversation. Deleting a chat and adding a new one must never resurrect
 * the old thread — that is exactly the reported bug.
 */
export function chatChannelFor(wsId, instance) {
  const key = instance && instance.chatKey ? `:${instance.chatKey}` : '';
  return `workspace:${wsId}${key}`;
}

/* ═══════════ per-window navigation history ═══════════
 *
 * A canvas window is a TAB, not a spawn point. Clicking a row inside one
 * should change what that window shows — the way a link changes the page in
 * the tab you clicked it from — instead of minting a new window per click,
 * which is how the canvas filled with near-duplicate screens.
 *
 * History lives on the instance (so it persists with the workspace) and is
 * bounded, because nobody needs a 500-deep back stack for a dashboard.
 */
export const MAX_HISTORY = 25;

/** Current position in an instance's stack, tolerant of pre-history rows. */
export function historyIndexOf(instance) {
  if (!instance || !Array.isArray(instance.history) || !instance.history.length) return 0;
  const i = Number.isInteger(instance.historyIndex) ? instance.historyIndex : instance.history.length - 1;
  return Math.max(0, Math.min(i, instance.history.length - 1));
}

export function canGoBack(instance) {
  return !!instance && Array.isArray(instance.history) && instance.history.length > 1 && historyIndexOf(instance) > 0;
}

export function canGoForward(instance) {
  return !!instance && Array.isArray(instance.history) && historyIndexOf(instance) < instance.history.length - 1;
}

/* ═══════════ recovering conversations orphaned by id churn ═══════════
 *
 * A workspace's id IS its conversation address (`workspace:<id>`). Until this
 * module persisted at creation, a workspace minted at load and never mutated
 * was never written down — so the next load minted a DIFFERENT id and the
 * previous thread became unaddressable while still occupying storage. Every
 * such thread is still on disk; it just has no workspace pointing at it.
 *
 * This pass re-attaches them: an orphaned conversation IS a lost workspace, so
 * recovering one means re-creating the workspace with its original id. It runs
 * ONCE (flag-guarded) — after that, closing a workspace is a deliberate act and
 * must stay closed rather than resurrecting itself on the next reload.
 */
export const MAX_RECOVERED_WORKSPACES = 12;

/** Welcome banners are injected per mount and are not user content. */
export const isWelcomeMessage = (m) => typeof m?.id === 'string' && m.id.includes('-welcome-');

/**
 * Every persisted chat channel, from the live store AND from the abandoned
 * per-channel split keys. Reading both removes any dependency on which module
 * initialised first — chatUnified folds the split keys back in at boot, but
 * this must be correct even if it hasn't yet.
 */
export function readChatChannels() {
  const out = {};
  try {
    const raw = localStorage.getItem(CHAT_STORAGE_KEY);
    if (raw) Object.assign(out, JSON.parse(raw) || {});
  } catch { /* unreadable store — recovery is best-effort by design */ }
  try {
    const prefix = 'conv:unified:workspace:';
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(prefix)) continue;
      const channel = k.slice('conv:unified:'.length);
      if (out[channel]) continue;
      const conv = JSON.parse(localStorage.getItem(k) || 'null');
      if (conv) out[channel] = conv;
    }
  } catch { /* ditto */ }
  return out;
}

/**
 * Group orphaned `workspace:*` channels into recoverable workspaces.
 *
 * Channel shape is `workspace:<wsId>` (primary) or `workspace:<wsId>:<chatKey>`
 * (a chat added later). Ids never contain ':', so the first separator splits
 * them unambiguously. Only groups carrying real user messages are offered —
 * a workspace that only ever showed a welcome banner is not a lost thread.
 *
 * @param {object} channels channelKey → conversation
 * @param {Set<string>} knownIds workspace ids already present
 */
export function findRecoverableWorkspaces(channels, knownIds) {
  const groups = new Map();
  for (const [channel, conv] of Object.entries(channels || {})) {
    if (!channel.startsWith('workspace:')) continue;
    const rest = channel.slice('workspace:'.length);
    const sep = rest.indexOf(':');
    const wsId = sep === -1 ? rest : rest.slice(0, sep);
    const chatKey = sep === -1 ? '' : rest.slice(sep + 1);
    if (!wsId || knownIds.has(wsId)) continue;

    const real = (Array.isArray(conv?.messages) ? conv.messages : []).filter((m) => !isWelcomeMessage(m));
    if (!real.length) continue;

    let group = groups.get(wsId);
    if (!group) {
      group = { id: wsId, chatKeys: [], messageCount: 0, lastUpdate: 0, title: '' };
      groups.set(wsId, group);
    }
    group.chatKeys.push(chatKey);
    group.messageCount += real.length;
    group.lastUpdate = Math.max(group.lastUpdate, Number(conv?.lastUpdate) || 0);
    if (!group.title) {
      const firstUser = real.find((m) => m.role === 'user' && typeof m.content === 'string' && m.content.trim());
      if (firstUser) group.title = firstUser.content.trim().replace(/\s+/g, ' ').slice(0, 40).trim();
    }
  }

  return [...groups.values()]
    .sort((a, b) => b.lastUpdate - a.lastUpdate)
    .slice(0, MAX_RECOVERED_WORKSPACES);
}

/** Rebuild a workspace around the chats that actually hold content. */
export function workspaceFromRecovered(group) {
  // Primary chat first so the tab opens on the workspace's own conversation.
  const chatKeys = [...new Set(group.chatKeys)].sort((a, b) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)));
  const widgets = [];
  for (const chatKey of chatKeys) {
    const geom = placeInstance(widgets, 'workspace-chat');
    widgets.push(clampInstance({
      instanceId: chatKey || newId('w'),
      widgetId: 'workspace-chat',
      chatKey,
      col: geom.col, row: geom.row, cols: geom.cols, rows: geom.rows,
      collapsed: false, visible: true, zIndex: widgets.length + 1,
    }));
  }
  return {
    id: group.id,
    name: group.title || `Recovered ${group.id.slice(-4)}`,
    widgets,
    createdAt: group.lastUpdate || Date.now(),
    recovered: true,
  };
}

