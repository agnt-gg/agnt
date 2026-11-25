/**
 * Cross-device UI preferences — client half of GET/PUT /api/users/preferences.
 *
 * ---------------------------------------------------------------------------
 * WHAT THIS FIXES
 * ---------------------------------------------------------------------------
 * Theme, font, background treatment and panel geometry lived only in the
 * localStorage of the browser that set them. Set a theme on the desktop, open
 * the laptop, get the default. Workspace tabs (/api/workspaces) and widget
 * layouts (/api/layouts) already followed the user; presentation did not.
 *
 * ---------------------------------------------------------------------------
 * WHY A SUBSCRIBER AND NOT 17 EDITS
 * ---------------------------------------------------------------------------
 * Every synced setting already flows through exactly one named Vuex mutation
 * that writes localStorage. Rather than append a push call to each of those
 * bodies — seventeen chances to miss one, and seventeen future settings that
 * silently do not sync — this observes `store.subscribe` and maps mutation
 * type to preference key in one table. Adding a synced setting later is one
 * line in MUTATION_MAP, and theme.js never has to know this file exists.
 *
 * localStorage remains the source of truth for FIRST PAINT. theme.js reads it
 * in its state initialisers at module load, which is synchronous and cannot
 * wait for a network round trip. The server is the RECONCILER, applied after
 * mount — the same shape useWorkspaces already uses.
 *
 * ---------------------------------------------------------------------------
 * NOTHING NEWER IS EVER REPLACED
 * ---------------------------------------------------------------------------
 * Every change is written to this device's record (localStorage) the moment
 * it happens, with the time the user made it, whether or not a session is
 * confirmed and whether or not it has reached the server. It stays marked
 * unconfirmed until the server reports it kept it, so quitting, signing out
 * or a failed request cannot lose it; it goes up at the next chance.
 *
 * The server keeps each setting with the time it was chosen. At start, its
 * value is applied only where it was chosen LATER than this device's own
 * choice; a setting this device has never chosen takes the server's (a new
 * device picks up the account). When the server says a value was ignored
 * because it holds a newer one, that newer value is shown at once.
 *
 * ECHO: values applied from the server go through the same mutations, which
 * the watcher would otherwise record as choices; `applying` suppresses it.
 */

import { API_CONFIG } from '@/tt.config.js';
import { normalizeUiMode } from '@/services/uiMode.js';
import { userFromJwt } from '@/store/auth/jwt.js';

const DEVICE_ID_KEY = 'agnt:deviceId';
const DEVICE_LABEL_KEY = 'agnt:deviceLabel';

// Long enough to coalesce a drag (which fires a mutation per animation frame)
// into one request; short enough that a theme click feels immediate on the
// other device. Matches the 400ms useWorkspaces already uses for its push.
const PUSH_DEBOUNCE_MS = 400;

/**
 * mutation type → where its payload belongs.
 *
 * `pick` turns a mutation payload into { prefKey: value } pairs. Most are a
 * bare value; the multi-panel mutations carry an object and write several keys
 * at once, which is precisely why this is a function rather than a key name.
 *
 * SCOPES (enforced server-side too):
 *   global — taste. Resolution-independent, meant to be true everywhere.
 *   device — fit. Pixel geometry, which is a property of the SCREEN. Syncing
 *            a 27-inch sidebar width onto a 13-inch laptop is a regression,
 *            not a feature.
 *
 * DELIBERATELY ABSENT:
 *   SET_DARK_MODE — derived appearance state that is
 *     derived from currentTheme. Syncing them too would let a stale legacy
 *     write contradict the theme it is derived from.
 *   SET_HAS_CUSTOM_BACKGROUND / SET_BACKGROUND_FILE_NAME — the background
 *     MEDIA lives in IndexedDB and is not synced, so advertising its presence
 *     on a device that cannot render it would produce a blank background and
 *     a settings panel that lies.
 *   Banner-dismissed flags — per-browser by intent.
 */
const MUTATION_MAP = {
  'theme/SET_THEME': { scope: 'global', pick: (v) => ({ currentTheme: v }) },
  'theme/SET_FONT_FAMILY': { scope: 'global', pick: (v) => ({ fontFamily: v }) },
  'theme/SET_GREYSCALE_MODE': { scope: 'global', pick: (v) => ({ greyscaleMode: v }) },
  'theme/SET_USE_CUSTOM_BACKGROUND': { scope: 'global', pick: (v) => ({ useCustomBackground: v }) },
  'theme/SET_BG_OPACITY': { scope: 'global', pick: (v) => ({ bgOpacity: v }) },
  'theme/SET_BG_BLUR': { scope: 'global', pick: (v) => ({ bgBlur: v }) },
  'theme/SET_PANEL_POSITION': { scope: 'global', pick: (v) => ({ panelPosition: v }) },
  'theme/SET_ASSET_PANEL_FULL_WIDTH': { scope: 'global', pick: (v) => ({ assetPanelFullWidth: v }) },
  // Normalised, not raw: the mutation ignores an invalid mode, so pushing the
  // raw payload would send a value this browser never applied. recordChange()
  // skips undefined, so an invalid mode sends nothing at all.
  'theme/SET_UI_MODE': { scope: 'global', pick: (v) => ({ uiMode: normalizeUiMode(v) ?? undefined }) },
  // The pinned face of a system-following theme; the mutation stores 'auto' for anything else.
  'theme/SET_THEME_FACE': { scope: 'global', pick: (v) => ({ themeFace: ['light', 'dark'].includes(v) ? v : 'auto' }) },

  'theme/SET_UI_SCALE': { scope: 'device', pick: (v) => ({ uiScale: v }) },
  'theme/SET_ACTUAL_LEFT_PANEL_WIDTH': { scope: 'device', pick: (v) => ({ actualLeftPanelWidth: v }) },
  'theme/SET_MAIN_CONTENT_WIDTH': { scope: 'device', pick: (v) => ({ mainContentWidth: v }) },
  'theme/SET_SHOW_LEFT_PANEL': { scope: 'device', pick: (v) => ({ showLeftPanel: v }) },
  'theme/SET_SHOW_RIGHT_PANEL': { scope: 'device', pick: (v) => ({ showRightPanel: v }) },
  'theme/SET_LEFT_PANEL_COLLAPSED': { scope: 'device', pick: (v) => ({ leftPanelCollapsed: v }) },
  'theme/SET_RIGHT_PANEL_COLLAPSED': { scope: 'device', pick: (v) => ({ rightPanelCollapsed: v }) },
  'theme/SET_PANEL_WIDTHS': {
    scope: 'device',
    pick: (p) => ({ leftPanelWidth: p?.leftWidth, rightPanelWidth: p?.rightWidth }),
  },
  'theme/SET_THREE_PANEL_WIDTHS': {
    scope: 'device',
    pick: (p) => ({
      actualLeftPanelWidth: p?.actualLeftWidth,
      mainContentWidth: p?.mainWidth,
      rightPanelWidth: p?.rightWidth,
    }),
  },
};

/**
 * preference key → how to read its CURRENT value out of theme state.
 *
 * Separate from APPLY_MAP because three of these do not round-trip by name:
 * the store calls them `isGreyscaleMode` and `isAssetPanelFullWidth`, and
 * `leftPanelWidth`/`rightPanelWidth` are written through a single combined
 * mutation. Guessing the state key from the preference key would silently
 * return `undefined` for those, which compares unequal to everything and
 * quietly reinstates the "every boot repaints" behaviour this exists to stop.
 *
 * Every APPLY_MAP key must appear here — userPreferences.spec.js fails if one
 * is missing, so adding a preference cannot half-land.
 */
const READ_MAP = {
  currentTheme: (s) => s.currentTheme,
  fontFamily: (s) => s.fontFamily,
  greyscaleMode: (s) => s.isGreyscaleMode,
  useCustomBackground: (s) => s.useCustomBackground,
  bgOpacity: (s) => s.bgOpacity,
  bgBlur: (s) => s.bgBlur,
  panelPosition: (s) => s.panelPosition,
  assetPanelFullWidth: (s) => s.isAssetPanelFullWidth,
  uiMode: (s) => s.uiMode,
  themeFace: (s) => s.themeFace,

  uiScale: (s) => s.uiScale,
  actualLeftPanelWidth: (s) => s.actualLeftPanelWidth,
  mainContentWidth: (s) => s.mainContentWidth,
  showLeftPanel: (s) => s.showLeftPanel,
  showRightPanel: (s) => s.showRightPanel,
  leftPanelCollapsed: (s) => s.leftPanelCollapsed,
  rightPanelCollapsed: (s) => s.rightPanelCollapsed,
  leftPanelWidth: (s) => s.leftPanelWidth,
  rightPanelWidth: (s) => s.rightPanelWidth,
};

/** preference key → the mutation that applies it during hydration. */
const APPLY_MAP = {
  currentTheme: (store, v) => store.dispatch('theme/setTheme', v),
  fontFamily: (store, v) => store.dispatch('theme/setFontFamily', v),
  greyscaleMode: (store, v) => store.commit('theme/SET_GREYSCALE_MODE', v),
  useCustomBackground: (store, v) => store.commit('theme/SET_USE_CUSTOM_BACKGROUND', v),
  bgOpacity: (store, v) => store.commit('theme/SET_BG_OPACITY', v),
  bgBlur: (store, v) => store.commit('theme/SET_BG_BLUR', v),
  panelPosition: (store, v) => store.commit('theme/SET_PANEL_POSITION', v),
  assetPanelFullWidth: (store, v) => store.commit('theme/SET_ASSET_PANEL_FULL_WIDTH', v),
  uiMode: (store, v) => store.commit('theme/SET_UI_MODE', v),
  themeFace: (store, v) => store.commit('theme/SET_THEME_FACE', v),

  uiScale: (store, v) => store.dispatch('theme/setUiScale', v),
  actualLeftPanelWidth: (store, v) => store.commit('theme/SET_ACTUAL_LEFT_PANEL_WIDTH', v),
  mainContentWidth: (store, v) => store.commit('theme/SET_MAIN_CONTENT_WIDTH', v),
  showLeftPanel: (store, v) => store.commit('theme/SET_SHOW_LEFT_PANEL', v),
  showRightPanel: (store, v) => store.commit('theme/SET_SHOW_RIGHT_PANEL', v),
  leftPanelCollapsed: (store, v) => store.commit('theme/SET_LEFT_PANEL_COLLAPSED', v),
  rightPanelCollapsed: (store, v) => store.commit('theme/SET_RIGHT_PANEL_COLLAPSED', v),
  leftPanelWidth: (store, v, state) =>
    store.commit('theme/SET_PANEL_WIDTHS', { leftWidth: v, rightWidth: state.rightPanelWidth }),
  rightPanelWidth: (store, v, state) =>
    store.commit('theme/SET_PANEL_WIDTHS', { leftWidth: state.leftPanelWidth, rightWidth: v }),
};

// ---------------------------------------------------------------------------
// Device identity
// ---------------------------------------------------------------------------

function randomId() {
  try {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  } catch {
    /* fall through to Math.random */
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * A stable, opaque id for THIS browser profile.
 *
 * Minted locally and never derived from hardware, IP or a fingerprint: it only
 * has to be stable and unique, and anything cleverer would be a tracking
 * identifier for no functional gain. Clearing site data mints a new one, which
 * costs the user their panel widths on that browser and nothing else.
 *
 * Constrained to [A-Za-z0-9_-]{1,64} to match the server's validator.
 */
export function getDeviceId() {
  try {
    const existing = localStorage.getItem(DEVICE_ID_KEY);
    if (existing && /^[A-Za-z0-9_-]{1,64}$/.test(existing)) return existing;
    const minted = `dev-${randomId()}`.slice(0, 64);
    localStorage.setItem(DEVICE_ID_KEY, minted);
    return minted;
  } catch {
    // Private mode with storage disabled: return a per-session id so the
    // request still validates. Geometry simply will not persist, which is the
    // correct outcome when the browser refuses to remember anything.
    return `dev-${randomId()}`.slice(0, 64);
  }
}

/**
 * A human-readable label for the device list in Settings ("MacBook", "Windows
 * · Chrome"). Coarse by design — enough for a person to recognise their own
 * machine, not enough to be a fingerprint.
 */
export function getDeviceLabel() {
  try {
    const stored = localStorage.getItem(DEVICE_LABEL_KEY);
    if (stored) return stored;
  } catch {
    /* ignore */
  }
  let label = 'Browser';
  try {
    const ua = navigator.userAgent || '';
    const os = /Macintosh|Mac OS X/.test(ua) ? 'Mac'
      : /Windows/.test(ua) ? 'Windows'
      : /Linux/.test(ua) ? 'Linux'
      : /iPhone|iPad/.test(ua) ? 'iOS'
      : /Android/.test(ua) ? 'Android' : 'Device';
    const browser = /Edg\//.test(ua) ? 'Edge'
      : /Chrome\//.test(ua) ? 'Chrome'
      : /Safari\//.test(ua) ? 'Safari'
      : /Firefox\//.test(ua) ? 'Firefox' : 'Browser';
    label = `${os} · ${browser}`;
  } catch {
    /* keep the default */
  }
  try {
    localStorage.setItem(DEVICE_LABEL_KEY, label);
  } catch {
    /* ignore */
  }
  return label;
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

async function apiFetch(path, opts = {}) {
  // Same auth convention as every other service (see useWorkspaces.js): JWT
  // from localStorage as a Bearer token. API_CONFIG.BASE_URL rather than a
  // relative '/api/...' because there is no vite dev proxy — a relative URL
  // resolves against the dev server and silently 404s.
  const token = localStorage.getItem('token');
  const res = await fetch(`${API_CONFIG.BASE_URL}/users/preferences${path}`, {
    credentials: 'same-origin',
    // opts BEFORE headers so a caller cannot replace the headers object wholesale.
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      // Caller headers next, so Content-Type stays overridable...
      ...(opts.headers || {}),
      // ...but Authorization goes LAST and therefore wins. This function owns
      // authentication for this endpoint; a caller that passes its own
      // Authorization would otherwise silently send an unauthenticated or
      // wrong-identity request, which surfaces as a 401 nobody can trace back
      // to a header merge order.
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
  if (!res.ok) throw new Error(`preferences api ${res.status}`);
  return res.status === 204 ? null : res.json();
}

/**
 * Is there a session the BACKEND has confirmed?
 *
 * Deliberately not `!!localStorage.token`. A token string means someone once
 * had a credential, not that it is still valid — gating on it is how the app
 * came to render a full UI for an unverified session (see the sessionState
 * tristate in store/auth/userAuth.js). Reading the getter means the answer
 * comes from the backend, and a session the server has rejected stops
 * producing requests immediately rather than at the next reload.
 */
function isSessionValid(store) {
  try {
    return store?.getters?.['userAuth/isAuthenticated'] === true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// This device's record: what was chosen here, when, and whether the server has it
// ---------------------------------------------------------------------------
//
// { key: { scope, value, at, synced } }, one record per account (the token names
// it even before the session is confirmed), so one account's changes are never
// sent under another's. Changes made with no account at all are adopted by the
// next account that syncs on this device.
export const LOCAL_RECORD_PREFIX = 'agnt:prefs-local:v1:';
const SIGNED_OUT = 'signed-out';

// The earlier list of values a server had refused; folded into the record once.
export const UNSYNCED_STORAGE_KEY = 'agnt:prefs-unsynced';

/** Whose record a change belongs to. */
function accountOf(store) {
  let id = null;
  try {
    id = store?.state?.userAuth?.user?.id || null;
  } catch {
    id = null;
  }
  if (!id) {
    try {
      id = userFromJwt(localStorage.getItem('token'))?.id || null;
    } catch {
      id = null;
    }
  }
  const safe = id === null || id === undefined ? '' : String(id).replace(/[^A-Za-z0-9_.@:-]/g, '').slice(0, 128);
  return safe || SIGNED_OUT;
}

export function readRecord(account) {
  try {
    const parsed = JSON.parse(localStorage.getItem(LOCAL_RECORD_PREFIX + account) || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out = {};
    for (const [key, e] of Object.entries(parsed)) {
      if (!e || (e.scope !== 'global' && e.scope !== 'device') || !Number.isFinite(e.at)) continue;
      out[key] = { scope: e.scope, value: e.value, at: e.at, synced: e.synced === true, ...(e.upgrade === true ? { upgrade: true } : {}) };
    }
    return out;
  } catch {
    return {};
  }
}

function writeRecord(account, record) {
  try {
    if (Object.keys(record).length) localStorage.setItem(LOCAL_RECORD_PREFIX + account, JSON.stringify(record));
    else localStorage.removeItem(LOCAL_RECORD_PREFIX + account);
  } catch {
    /* storage disabled: the choice still applies for this session */
  }
}

/** Whether this device has the setting stored (theme.js writes each under its preference key). */
function storedHere(key) {
  try {
    return localStorage.getItem(key) !== null;
  } catch {
    return false;
  }
}

// Set once this build has taken over this device's settings.
export const UPGRADED_KEY = 'agnt:prefs-upgraded:v1';

/**
 * The first start of this build on a device: what it shows (the settings it has stored) is put in
 * the record of the account signed in now, to be kept at start-up. Once per device, so a later
 * account signing in here takes its own settings, not the previous account's.
 */
function keepWhatThisDeviceShows(store) {
  try {
    if (localStorage.getItem(UPGRADED_KEY)) return;
    localStorage.setItem(UPGRADED_KEY, String(Date.now()));
  } catch {
    return;
  }
  const account = accountOf(store);
  const record = readRecord(account);
  const scopes = {};
  for (const entry of Object.values(MUTATION_MAP)) for (const key of Object.keys(entry.pick({}) || {})) scopes[key] = entry.scope;
  let changed = false;
  for (const [key, read] of Object.entries(READ_MAP)) {
    if (record[key] || !storedHere(key) || !scopes[key]) continue;
    const value = read(store.state.theme);
    if (value === undefined) continue;
    record[key] = { scope: scopes[key], value, at: 0, synced: false, upgrade: true };
    changed = true;
  }
  if (changed) writeRecord(account, record);
}

/** Fold changes made while signed out into this account's record, newer-only. */
function adoptSignedOut(account) {
  if (account === SIGNED_OUT) return;
  const loose = readRecord(SIGNED_OUT);
  if (!Object.keys(loose).length) return;
  const record = readRecord(account);
  for (const [key, e] of Object.entries(loose)) {
    if (!record[key] || record[key].at < e.at) record[key] = { ...e, synced: false };
  }
  writeRecord(account, record);
  writeRecord(SIGNED_OUT, {});
}

/** The earlier refused-values list: its keys become unconfirmed choices made now. */
function adoptRefusedList(store, account) {
  let listed = {};
  try {
    listed = JSON.parse(localStorage.getItem(UNSYNCED_STORAGE_KEY) || '{}') || {};
  } catch {
    listed = {};
  }
  try {
    localStorage.removeItem(UNSYNCED_STORAGE_KEY);
  } catch {
    /* ignore */
  }
  if (typeof listed !== 'object' || Array.isArray(listed)) return;
  const record = readRecord(account);
  const at = Date.now();
  let changed = false;
  for (const [key, scope] of Object.entries(listed)) {
    if ((scope !== 'global' && scope !== 'device') || !READ_MAP[key]) continue;
    const value = READ_MAP[key](store.state.theme);
    if (value === undefined) continue;
    record[key] = { scope, value, at, synced: false };
    changed = true;
  }
  if (changed) writeRecord(account, record);
}

// ---------------------------------------------------------------------------
// Sync engine
// ---------------------------------------------------------------------------

let watching = null; // the store subscription; attached from app start
let lastSeen = new Map(); // key -> last value seen, so a commit that changes nothing is not a choice
let syncing = null; // { store, account } while a confirmed session syncs
let pushTimer = null;
let paintTimer = null;
let applying = false;
let retryDelay = 0;
let refusedThisSession = new Set(); // invalid here; sent again at the next start, not in a loop

/**
 * Incremented whenever sync stops (sign-out). A push in flight when a session
 * ended must not settle into the next session's record.
 */
let epoch = 0;

/** First retry delay after a failed push, doubling to RETRY_MAX_MS. */
const RETRY_BASE_MS = 2000;
const RETRY_MAX_MS = 60000;

function rememberCurrent(store) {
  lastSeen = new Map();
  for (const [key, read] of Object.entries(READ_MAP)) {
    try {
      lastSeen.set(key, read(store.state.theme));
    } catch {
      /* not readable yet */
    }
  }
}

function schedulePush(ms) {
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = setTimeout(flush, ms);
}

/** Write a change to this device's record, the moment it happens. */
function recordChange(store, scope, values) {
  const at = Date.now();
  const account = accountOf(store);
  const record = readRecord(account);
  let changed = false;
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue;
    if (lastSeen.has(key) && lastSeen.get(key) === value) continue;
    lastSeen.set(key, value);
    record[key] = { scope, value, at, synced: false };
    refusedThisSession.delete(key);
    changed = true;
  }
  if (!changed) return;
  writeRecord(account, record);
  if (syncing && syncing.account === account && isSessionValid(syncing.store)) schedulePush(PUSH_DEBOUNCE_MS);
}

/**
 * Start recording changes. Called at app start (main.js), before any session,
 * so a change made while signed out or before sign-in is confirmed is kept.
 * Idempotent; never throws.
 */
export function watchPreferenceChanges(store) {
  if (watching) return watching;
  if (typeof store?.subscribe !== 'function') {
    console.warn('[userPreferences] not watching: store has no subscribe()');
    return null;
  }
  rememberCurrent(store);
  keepWhatThisDeviceShows(store);
  watching = store.subscribe((mutation) => {
    if (applying) return; // a value applied from the server, not a choice
    const entry = MUTATION_MAP[mutation.type];
    if (!entry) return;
    const values = entry.pick(mutation.payload);
    if (values) recordChange(store, entry.scope, values);
  });
  return watching;
}

/** Apply server values through the store without recording them as choices. */
function applyValues(store, pairs) {
  applying = true;
  // Closed on a timer, not in the finally below: the apply loop is synchronous,
  // so removing the class at its end would skip the transition entirely.
  beginHydrationPaint();
  const applied = [];
  try {
    for (const [key, value] of pairs) {
      try {
        APPLY_MAP[key](store, value, store.state.theme);
        lastSeen.set(key, READ_MAP[key] ? READ_MAP[key](store.state.theme) : value);
        applied.push(key);
      } catch (e) {
        console.warn(`[userPreferences] could not apply ${key}:`, e.message);
      }
    }
  } finally {
    applying = false;
  }
  return applied;
}

async function flush() {
  pushTimer = null;
  const session = syncing;
  if (!session || !isSessionValid(session.store)) return;
  const record = readRecord(session.account);
  // A value kept from before this build stays on this device: only a choice is sent.
  const sent = Object.entries(record).filter(([key, e]) => !e.synced && !e.upgrade && APPLY_MAP[key] && !refusedThisSession.has(key));
  if (!sent.length) return;

  // Each value with the time the user chose it; updatedAt for servers that know one time only.
  const body = { changedAt: {}, deviceId: getDeviceId(), deviceLabel: getDeviceLabel() };
  let latest = 0;
  for (const [key, e] of sent) {
    (body[e.scope] ||= {})[key] = e.value;
    (body.changedAt[e.scope] ||= {})[key] = e.at;
    latest = Math.max(latest, e.at);
  }
  body.updatedAt = latest;

  const sentEpoch = epoch;
  let response;
  try {
    response = await apiFetch('', { method: 'PUT', body: JSON.stringify(body) });
  } catch (e) {
    console.warn('[userPreferences] push failed:', e.message);
    if (epoch !== sentEpoch) return;
    // The record still holds every change; retry with bounded backoff.
    retryDelay = retryDelay ? Math.min(retryDelay * 2, RETRY_MAX_MS) : RETRY_BASE_MS;
    schedulePush(retryDelay);
    return;
  }
  if (epoch !== sentEpoch) return;
  retryDelay = 0;
  settle(session, sent, response?.result);
}

/** Mark what the server kept, show what it holds newer, and keep what it refused. */
function settle(session, sent, result) {
  const record = readRecord(session.account);
  const newer = [];
  const refused = [];
  for (const [key, e] of sent) {
    const current = record[key];
    if (!current || current.at !== e.at) continue; // changed again since: that one goes next
    const r = result?.[e.scope];
    if (!r) continue; // no per-setting answer: stays unconfirmed and goes again
    if ((r.applied || []).includes(key) || (r.deleted || []).includes(key)) {
      current.synced = true;
      continue;
    }
    const ignored = (r.ignored || []).find((i) => i?.key === key);
    if (ignored && Number.isFinite(ignored.changedAt)) {
      record[key] = { scope: e.scope, value: ignored.value, at: ignored.changedAt, synced: true };
      if (ignored.value !== null && ignored.value !== undefined) newer.push([key, ignored.value]);
      continue;
    }
    const rejected = (r.rejected || []).find((i) => i?.key === key);
    if (rejected) {
      refusedThisSession.add(key);
      refused.push(`${key} (${rejected.reason || 'rejected'})`);
    }
  }
  writeRecord(session.account, record);
  // Loud, because a refused preference looks exactly like a saved one.
  if (refused.length) console.warn('[userPreferences] server refused, kept locally:', refused.join(', '));
  if (newer.length) applyValues(session.store, newer);
}

function resetState() {
  retryDelay = 0;
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = null;
  if (paintTimer) clearTimeout(paintTimer);
  paintTimer = null;
  applying = false;
  refusedThisSession = new Set();
  syncing = null;
  epoch += 1;
}

/**
 * Stop syncing and discard pending sends. Called from endSession. The watcher
 * stays: a change made while signed out is still this device's choice, kept
 * in the signed-out record for the next account to adopt.
 */
export function stopPreferenceSync() {
  resetState();
  markHydrating(false);
}

/** Test seam — reset module state between specs. */
export function _resetForTests() {
  stopPreferenceSync();
  if (watching) watching();
  watching = null;
  lastSeen = new Map();
}

/**
 * Reconcile this device with the server. Runs AFTER mount, never at import:
 * theme.js builds its state from localStorage synchronously so the first paint
 * is instant and offline-correct.
 *
 * Per setting: the server's value is applied only where it was chosen later
 * than this device's own choice (or this device never chose one). Then every
 * unconfirmed choice goes up.
 */
export async function hydrateFromServer(store) {
  if (!isSessionValid(store)) return { skipped: 'unverified-session' };
  const account = accountOf(store);
  if (syncing && syncing.store === store) syncing.account = account;
  else syncing = { store, account };
  adoptSignedOut(account);
  adoptRefusedList(store, account);

  const startedEpoch = epoch;
  let remote;
  try {
    remote = await apiFetch(`?deviceId=${encodeURIComponent(getDeviceId())}`, { method: 'GET' });
  } catch (e) {
    console.warn('[userPreferences] hydrate skipped:', e.message);
    return { skipped: 'offline' };
  }
  // Signed out while the request was out: this session's answer applies to nobody.
  if (epoch !== startedEpoch) return { skipped: 'stopped' };

  const prefs = remote?.preferences;
  if (!prefs) {
    if (syncing && Object.values(readRecord(account)).some((e) => !e.synced)) schedulePush(0);
    return { skipped: 'empty' };
  }

  const record = readRecord(account);
  const applied = [];
  const skipped = [];
  const unchanged = [];
  const work = [];
  const fallbackAt = Number.isFinite(prefs.updatedAt) ? prefs.updatedAt : 0;
  for (const scope of ['global', 'device']) {
    const source = prefs[scope] || {};
    const times = (prefs.changedAt && prefs.changedAt[scope]) || {};
    for (const [key, value] of Object.entries(source)) {
      if (!APPLY_MAP[key]) continue;
      const serverAt = Number.isFinite(times[key]) ? times[key] : fallbackAt;
      const mine = record[key];
      // What the device showed when this build first started stays on this device, dated level with
      // the account's value at that moment. It is never sent (only a choice is), so it cannot
      // overwrite the account, and a choice made later on any device replaces it.
      if (mine?.upgrade) {
        if (mine.value === value) {
          record[key] = { scope: mine.scope, value, at: serverAt, synced: true };
          skipped.push(key);
          continue;
        }
        if (mine.at === 0 || serverAt <= mine.at) {
          record[key] = { scope: mine.scope, value: mine.value, at: serverAt, synced: false, upgrade: true };
          skipped.push(key);
          continue;
        }
        // The account was changed after this device first started: that choice applies below.
      }
      // This device chose it at the same time or later: keep it (and send it, if unconfirmed).
      if (mine && mine.at >= serverAt) {
        skipped.push(key);
        continue;
      }
      record[key] = { scope, value, at: serverAt, synced: true };
      const read = READ_MAP[key];
      // Comparing against current state keeps the common boot free: both sides usually agree.
      if (read && read(store.state.theme) === value) {
        unchanged.push(key);
        lastSeen.set(key, value);
        continue;
      }
      work.push([key, value]);
    }
  }
  writeRecord(account, record);
  if (work.length) applied.push(...applyValues(store, work));
  if (syncing && Object.values(readRecord(account)).some((e) => !e.synced)) schedulePush(0);
  return { applied, skipped, unchanged };
}

/**
 * How long `.prefs-hydrating` stays on the document. Must outlast the CSS
 * transition it enables (250ms, see styles/base/_animations.css) with enough
 * margin for the repaint to start; short enough that ordinary theme switching
 * a moment later is not still easing.
 */
const HYDRATION_PAINT_MS = 400;

/**
 * Open the window in which a hydration repaint eases instead of snapping.
 *
 * Self-closing on a timer: the class must survive the synchronous apply loop,
 * and it must come off even if something in that loop throws, or the app would
 * be left permanently transitioning and every later theme change would feel
 * laggy. Purely cosmetic and fully guarded — this module runs in tests with no
 * DOM.
 */
function beginHydrationPaint() {
  try {
    if (typeof document === 'undefined' || !document.documentElement) return;
    document.documentElement.classList.add('prefs-hydrating');
    if (paintTimer) clearTimeout(paintTimer);
    paintTimer = setTimeout(() => {
      paintTimer = null;
      markHydrating(false);
    }, HYDRATION_PAINT_MS);
  } catch {
    /* ignore */
  }
}

/** Remove the hydration paint class. Safe to call when it is not present. */
function markHydrating(on) {
  try {
    if (typeof document === 'undefined' || !document.documentElement) return;
    document.documentElement.classList.toggle('prefs-hydrating', !!on);
  } catch {
    /* ignore */
  }
}

/**
 * Sync this device's choices with a confirmed session.
 *
 * CALL THIS ONLY AFTER THE SESSION IS VERIFIED (sessionBoot does, from the
 * post-verification idle block). It also starts the watcher if app start has
 * not, so nothing is missed.
 *
 * NEVER THROWS. Its caller runs inside `idle()` — a timer with no caller —
 * where a synchronous throw escapes as an unhandled error and aborts every
 * step queued after it. Preferences are cosmetic; they must not be able to
 * take the session boot sequence down with them.
 */
export function startPreferenceSync(store) {
  if (typeof store?.subscribe !== 'function') {
    console.warn('[userPreferences] sync not started: store has no subscribe()');
    return null;
  }
  watchPreferenceChanges(store);
  syncing = { store, account: accountOf(store) };
  const startedEpoch = epoch;

  // Deliberately not awaited: boot must not block on the network.
  // Promise.resolve() because hydrateFromServer can throw synchronously before
  // returning a promise — .catch() on a non-promise is itself a synchronous
  // TypeError, which is the exact escape this function promises not to make.
  // A sign-out before it runs cancels it: it must not start a session again.
  Promise.resolve()
    .then(() => (epoch === startedEpoch ? hydrateFromServer(store) : null))
    .catch((e) => {
      console.warn('[userPreferences] hydrate failed:', e?.message || e);
    });

  return watching;
}

export const _internal = { MUTATION_MAP, APPLY_MAP, READ_MAP, PUSH_DEBOUNCE_MS };
