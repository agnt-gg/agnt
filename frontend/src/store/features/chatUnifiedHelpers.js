import { pendingCatchUp } from '@/services/runResume.js';
import { normalizeStoredSuggestions } from '@/services/conversationSuggestions.js';
import { STORAGE_KEY as WORKSPACES_STORAGE_KEY } from '@/utils/workspaceStorage.js';

export function resolveWorkspaceAiForChannel(channelKey) {
  if (typeof channelKey !== 'string' || !channelKey.startsWith('workspace:')) return null;
  const wsId = channelKey.slice('workspace:'.length).split(':')[0];
  try {
    const raw = localStorage.getItem(WORKSPACES_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const ws = (parsed?.workspaces || []).find((w) => w.id === wsId);
    if (ws?.ai?.provider) return { provider: ws.ai.provider, model: ws.ai.model || null };
  } catch (_) { /* inherit default */ }
  return null;
}

/** Workspace id from channel key workspace:<id> or workspace:<id>:<chatKey>. */
export function workspaceIdFromChannel(channelKey) {
  if (typeof channelKey !== 'string' || !channelKey.startsWith('workspace:')) return null;
  const rest = channelKey.slice('workspace:'.length);
  const colon = rest.indexOf(':');
  return colon === -1 ? rest : rest.slice(0, colon);
}

/**
 * Read/write the channelKey → conversationId map that rides workspace sync
 * (layout_data.channelConversations). Keeps chatUnified decoupled from the
 * Vue composable while still sharing the same persisted blob.
 */
export function readWorkspaceChannelConversation(channelKey) {
  const wsId = workspaceIdFromChannel(channelKey);
  if (!wsId) return null;
  try {
    const raw = localStorage.getItem(WORKSPACES_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const ws = (parsed?.workspaces || []).find((w) => w.id === wsId);
    return ws?.channelConversations?.[channelKey] || null;
  } catch {
    return null;
  }
}

export function writeWorkspaceChannelConversation(channelKey, conversationId) {
  const wsId = workspaceIdFromChannel(channelKey);
  if (!wsId || !conversationId) return;
  try {
    const raw = localStorage.getItem(WORKSPACES_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed?.workspaces)) return;
    const ws = parsed.workspaces.find((w) => w.id === wsId);
    if (!ws) return;
    if (!ws.channelConversations) ws.channelConversations = {};
    if (ws.channelConversations[channelKey] === conversationId) return;
    ws.channelConversations[channelKey] = conversationId;
    ws.updatedAt = Date.now();
    localStorage.setItem(WORKSPACES_STORAGE_KEY, JSON.stringify(parsed));
    // Notify Workspaces page so in-memory workspaces + server push pick it up.
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('agnt:workspace-conversation', {
        detail: { channelKey, conversationId, workspaceId: wsId },
      }));
    }
  } catch (e) {
    console.warn('[chatUnified] failed to persist workspace conversation id:', e?.message || e);
  }
}

export const STORAGE_KEY = 'unifiedChatConversations';
// Marks the one-time repair in reclaimChannelScopes as complete for this
// device. Per-device by design: each device knows its own channel map, and
// scoping the same row twice is a no-op.
export const SCOPES_RECLAIMED_KEY = 'unifiedChatScopesReclaimed';
export const LEGACY_KEYS = {
  agent: 'agentChatConversations',
  workflow: 'workflowChatConversations',
  tool: 'toolChatConversations',
  widget: 'widgetChatConversations',
  artifact: 'artifactChatConversations',
};

export const splitChannelKey = (channelKey) => {
  if (!channelKey || typeof channelKey !== 'string') return { type: '', id: '' };
  const colonAt = channelKey.indexOf(':');
  if (colonAt === -1) return { type: channelKey, id: '' };
  return { type: channelKey.slice(0, colonAt), id: channelKey.slice(colonAt + 1) };
};

export const blankConversation = () => ({
  messages: [],
  conversationId: null,
  lastUpdate: Date.now(),
  // `{ items, anchor }` or null — the pills for THIS conversation at its
  // latest user turn, saved with its transcript. See conversationSuggestions.js.
  suggestions: null,
  // The content_outputs row this channel's transcript is saved to. Held so
  // every save UPDATES one row instead of creating a new one per turn.
  savedOutputId: null,
  savedContentHash: null,
});

export const CATCH_UP_WINDOW_MS = 24 * 60 * 60 * 1000;
export const CATCH_UP_MAX_CHANNELS = 8;
export const CATCH_UP_WAIT_BEFORE_SEND_MS = 4000;
export const STREAM_RECOVERY_RETRY_MS = 1500;
export const TERMINAL_STREAM_EVENTS = new Set(['done', 'error']);
export const RECOVERED_HYDRATIONS = new Set(['hydrated', 'local_newer_or_equal']);
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitForPendingCatchUp() {
  const pending = pendingCatchUp();
  if (!pending) return;
  await Promise.race([pending.catch(() => {}), sleep(CATCH_UP_WAIT_BEFORE_SEND_MS)]);
}

export const loadPersisted = () => {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch (e) {
    console.error('[chatUnified] Failed to load persisted conversations:', e);
    return {};
  }
};

// A full localStorage quota used to be a SILENT failure: setItem threw,
// persistNow swallowed it, and every chat surface stopped saving with nothing
// on screen to say so. Storage filling up is a normal end state for a
// long-lived install (this store is one key holding every channel), so the
// correct behaviour is to make room and keep the live conversation durable —
// and to fail LOUDLY only when even the newest channels cannot fit.
export const isQuotaError = (e) =>
  !!e && (e.name === 'QuotaExceededError' || e.name === 'NS_ERROR_DOM_QUOTA_REACHED' || e.code === 22 || e.code === 1014);

// The one channel eviction may never touch. The conversation the user is in
// always carries the newest lastUpdate, so protecting the newest entry is
// exactly the invariant "never delete the thread we are trying to save".
// A larger fixed reserve would be arbitrary AND self-defeating: with fewer
// channels than the reserve, nothing is evictable and the save fails outright.
export const PROTECTED_RECENT_CHANNELS = 1;

export const persistNow = (conversations) => {
  const filtered = {};
  for (const [key, conv] of Object.entries(conversations)) {
    if (!conv) continue;
    if ((conv.messages && conv.messages.length > 0) || conv.conversationId) {
      filtered[key] = conv;
    }
  }

  // Eviction order: least-recently-updated first, minus the protected tail.
  const evictable = Object.keys(filtered)
    .sort((a, b) => (filtered[a].lastUpdate || 0) - (filtered[b].lastUpdate || 0))
    .slice(0, Math.max(0, Object.keys(filtered).length - PROTECTED_RECENT_CHANNELS));

  const evicted = [];
  for (;;) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(filtered));
      if (evicted.length) {
        console.warn(`[chatUnified] storage quota reached — evicted ${evicted.length} least-recent channel(s) to keep saving:`, evicted);
      }
      return true;
    } catch (e) {
      if (!isQuotaError(e)) {
        console.error('[chatUnified] Failed to persist conversations:', e);
        return false;
      }
      const victim = evictable.shift();
      if (!victim) {
        console.error('[chatUnified] storage quota reached and the most recent conversations alone exceed it — NOT saving. Clear space to avoid losing this thread.');
        return false;
      }
      delete filtered[victim];
      evicted.push(victim);
    }
  }
};

/* ═══════════ one-shot reclaim of the abandoned split-key scheme ═══════════
 *
 * An earlier experiment persisted each channel under its own
 * `conv:unified:<channelKey>` key (plus a `…:index`). That code exists in no
 * source file, no shipped bundle and no commit, so nothing reads those keys —
 * but they still occupy the origin's quota, which is what pushes this store
 * into the silent-failure path above.
 *
 * They are FOLDED IN before removal rather than simply deleted: a stale split
 * key may hold a longer transcript than the live map (that is exactly what
 * happens when the split scheme was the writer). Adopt the longer one, then
 * free the space. Guarded by a flag so it costs one scan, once.
 */
const SPLIT_PREFIX = 'conv:unified:';
const SPLIT_INDEX_KEY = `${STORAGE_KEY}:index`;
const RECLAIM_FLAG = `${STORAGE_KEY}:reclaimed:v1`;

/**
 * Drop every conversation payload this store has ever written to the origin.
 *
 * Both storage scripts belong here, beside the keys they name: the reset in the
 * store must not spell them out, because two of them (SPLIT_INDEX_KEY above and
 * the legacy per-page keys) are module-private — reaching for them from the store
 * threw inside the reset's own try/catch and silently skipped the legacy sweep.
 * A returning account then still found the previous account's transcripts.
 */
export const clearPersistedConversationStorage = () => {
  const removed = [];
  const remove = (key) => {
    if (!key) return;
    localStorage.removeItem(key);
    removed.push(key);
  };
  remove(STORAGE_KEY);
  remove(SPLIT_INDEX_KEY);
  for (const legacyKey of Object.values(LEGACY_KEYS)) remove(legacyKey);
  return removed;
};

export const reclaimSplitKeys = (conversations) => {
  try {
    if (typeof localStorage === 'undefined' || localStorage.getItem(RECLAIM_FLAG)) return conversations;

    // Collect first: removing while iterating by index skips entries.
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(SPLIT_PREFIX)) keys.push(k);
    }

    let adopted = 0;
    for (const k of keys) {
      const channelKey = k.slice(SPLIT_PREFIX.length);
      try {
        const conv = JSON.parse(localStorage.getItem(k) || 'null');
        const incoming = Array.isArray(conv?.messages) ? conv.messages.length : 0;
        const current = Array.isArray(conversations[channelKey]?.messages) ? conversations[channelKey].messages.length : 0;
        if (conv && incoming > current) {
          conversations[channelKey] = {
            messages: conv.messages || [],
            conversationId: conv.conversationId || null,
            lastUpdate: conv.lastUpdate || Date.now(),
            suggestions: normalizeStoredSuggestions(conv.suggestions),
          };
          adopted++;
        }
      } catch { /* unreadable key — dropping it is the point */ }
      localStorage.removeItem(k);
    }
    localStorage.removeItem(SPLIT_INDEX_KEY);
    localStorage.setItem(RECLAIM_FLAG, String(Date.now()));

    if (keys.length) {
      console.info(`[chatUnified] reclaimed ${keys.length} orphaned split-storage key(s); adopted ${adopted} longer transcript(s)`);
      persistNow(conversations);
    }
  } catch (e) {
    console.warn('[chatUnified] split-key reclaim failed (non-fatal):', e);
  }
  return conversations;
};

// PRD-058: debounced persistence.
//
// persistNow() JSON.stringifies the ENTIRE multi-channel conversations object.
// With base64 image/audio payloads inline in tool args/results this produces
// multi-MB strings, and it used to run synchronously on every tool event —
// heap snapshots showed 17+ retained copies of the same multi-MB string during
// a single streaming turn. Debouncing collapses an N-tool-event stream into a
// single serialization, while:
//   • MAX_PERSIST_LATENCY_MS caps staleness during long-running streams,
//   • flushPersist() runs on pagehide/beforeunload so a closing window never
//     loses the tail of a conversation,
//   • stream boundaries (SET_STREAMING → false) flush immediately.
const PERSIST_DEBOUNCE_MS = 600;
const MAX_PERSIST_LATENCY_MS = 5000;


export const persistState = { pendingConversations: null, firstPendingAt: 0, persistTimer: null };
persistState.firstPendingAt = 0;

export const flushPersist = () => {
  if (persistState.persistTimer) {
    clearTimeout(persistState.persistTimer);
    persistState.persistTimer = null;
  }
  if (persistState.pendingConversations) {
    const conversations = persistState.pendingConversations;
    persistState.pendingConversations = null;
    persistState.firstPendingAt = 0;
    persistNow(conversations);
  }
};

export const persistConversations = (conversations) => {
  persistState.pendingConversations = conversations;
  if (!persistState.firstPendingAt) persistState.firstPendingAt = Date.now();

  // Cap: a continuous stream of mutations must not postpone durability forever.
  if (Date.now() - persistState.firstPendingAt >= MAX_PERSIST_LATENCY_MS) {
    flushPersist();
    return;
  }

  if (persistState.persistTimer) clearTimeout(persistState.persistTimer);
  persistState.persistTimer = setTimeout(flushPersist, PERSIST_DEBOUNCE_MS);
};

if (typeof window !== 'undefined') {
  // pagehide is the reliable unload signal (fires on tab close, navigation,
  // and Electron window close); beforeunload kept as a belt-and-braces fallback.
  window.addEventListener('pagehide', flushPersist);
  window.addEventListener('beforeunload', flushPersist);
}

/**
 * One-time read-only migration from a legacy per-page localStorage key.
 * The legacy key is left in place as a rollback safety net.
 */
export const migrateLegacyChannel = (state, channelKey) => {
  if (state._migrated[channelKey]) return;
  const { type, id } = splitChannelKey(channelKey);
  const legacyKey = LEGACY_KEYS[type];
  if (!legacyKey || !id) {
    state._migrated[channelKey] = true;
    return;
  }
  try {
    const raw = localStorage.getItem(legacyKey);
    if (!raw) {
      state._migrated[channelKey] = true;
      return;
    }
    const allLegacy = JSON.parse(raw);
    const legacyConv = allLegacy?.[id];
    if (legacyConv && (legacyConv.messages?.length > 0 || legacyConv.conversationId)) {
      state.conversations[channelKey] = {
        messages: legacyConv.messages || [],
        conversationId: legacyConv.conversationId || null,
        lastUpdate: legacyConv.lastUpdate || Date.now(),
        suggestions: normalizeStoredSuggestions(legacyConv.suggestions),
      };
      persistConversations(state.conversations);
    }
  } catch (e) {
    console.warn(`[chatUnified] Failed to migrate legacy channel "${channelKey}" from "${legacyKey}":`, e);
  } finally {
    state._migrated[channelKey] = true;
  }
};

// LRU limit for the per-channel image cache, mirroring the main chat store.
// These Maps hold base64 data URLs, so they deliberately live OUTSIDE
// `conversations` — that object is JSON.stringified into localStorage on every
// persist, and inlining image payloads there would blow the storage quota and
// re-serialize multi-MB strings on every tool event (see PRD-058 note above).
export const MAX_IMAGE_CACHE = 50;

export const EMPTY_IMAGE_CACHE = new Map();

// Same rationale as the image cache: offloaded tool payloads are large and must
// never reach the persisted `conversations` object.
export const MAX_DATA_CACHE = 50;

export const EMPTY_DATA_CACHE = new Map();

export const ensureChannel = (state, channelKey) => {
  if (!state.conversations[channelKey]) {
    state.conversations[channelKey] = blankConversation();
  }
};

export const generateMessageId = (() => {
  let counter = 0;
  return (channelKey) => `${(channelKey || 'chat').replace(':', '-')}-msg-${Date.now()}-${counter++}`;
})();

