/**
 * User preferences — schema, validation and merge semantics for
 * GET/PUT /api/users/preferences.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS EXISTS
 * ---------------------------------------------------------------------------
 * Before this, exactly two things followed a user across browsers: workspace
 * tabs (/api/workspaces) and custom-page widget layouts (/api/layouts).
 * Everything else the user tunes — theme, font, UI scale, panel widths —
 * lived only in that browser's localStorage. Set a theme on the desktop, open
 * the laptop, get the default. Nothing was broken; there was simply no store.
 *
 * ---------------------------------------------------------------------------
 * THE THING THAT MAKES THIS NON-TRIVIAL: NOT ALL PREFERENCES ARE GLOBAL
 * ---------------------------------------------------------------------------
 * It is tempting to sync every key in one bag. That produces a WORSE product
 * than not syncing at all, because pixel geometry is a function of the screen
 * it was measured on:
 *
 *   leftPanelWidth = 384   on a 27" desktop  → a comfortable sidebar
 *   leftPanelWidth = 384   on a 13" laptop   → half the usable width
 *
 * Sync that globally and every resize on one machine vandalises the other, in
 * a way the user cannot attribute to anything they did. So preferences carry a
 * SCOPE:
 *
 *   global  — taste. Theme, font, background treatment. The user means these
 *             to be true everywhere, and they are resolution-independent.
 *   device  — fit. Panel widths, collapse state, UI scale. Same human, same
 *             intent, different answer per screen.
 *
 * Device scope is keyed by an opaque client-minted deviceId. Two browsers on
 * the same machine are two devices; that is correct, because two browsers can
 * be sized differently.
 *
 * ---------------------------------------------------------------------------
 * MERGE, NOT REPLACE
 * ---------------------------------------------------------------------------
 * PUT merges. A client sends only the keys it changed, so a browser running an
 * older build cannot erase a key it has never heard of, and adding a key later
 * needs no coordination. Explicit `null` deletes a key — that is the only way
 * to unset one, since absence means "no opinion".
 *
 * Conflicts are settled PER SETTING, in both scopes: every stored value keeps
 * the time the user chose it, and an incoming value is kept only if it was
 * chosen at the same time or later. One setting changed elsewhere never
 * discards a different one, and nothing older ever replaces something newer.
 * The time is the moment the USER acted, sent per setting in `changedAt`
 * (older clients send one `updatedAt`, which then stands for every setting in
 * that request). Device buckets are settled the same way, because two windows
 * of one profile share a deviceId.
 *
 * ---------------------------------------------------------------------------
 * ALLOWLIST, NOT PASSTHROUGH
 * ---------------------------------------------------------------------------
 * Every key is declared below with a type and a range. Unknown keys are
 * dropped rather than stored. This endpoint is a preferences store, not a
 * general-purpose per-user KV — without an allowlist it becomes one within a
 * release or two, and then it is a place to smuggle unvalidated JSON that
 * something downstream will eventually trust.
 */

// ---------------------------------------------------------------------------
// Value validators. Each returns { ok: true, value } or { ok: false, reason }.
// Coercion is deliberate but narrow: numbers arrive as numbers or numeric
// strings (localStorage round-trips everything through strings), booleans as
// booleans or the exact strings 'true'/'false'. Anything else is a rejection,
// not a silent cast — `Number('') === 0` is exactly the sort of coercion that
// writes 0 into a width and makes a panel vanish.
// ---------------------------------------------------------------------------

const bool = () => (raw) => {
  if (typeof raw === 'boolean') return { ok: true, value: raw };
  if (raw === 'true') return { ok: true, value: true };
  if (raw === 'false') return { ok: true, value: false };
  return { ok: false, reason: 'expected boolean' };
};

const int = (min, max) => (raw) => {
  const n = typeof raw === 'number' ? raw : (typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN);
  if (!Number.isFinite(n)) return { ok: false, reason: 'expected number' };
  const rounded = Math.round(n);
  // Clamp rather than reject. A width arriving slightly out of range is a UI
  // rounding artefact, not an attack, and refusing it would strand the user's
  // layout. A value that is not a number at all is still a rejection.
  return { ok: true, value: Math.max(min, Math.min(max, rounded)) };
};

const str = (maxLen, allowed) => (raw) => {
  if (typeof raw !== 'string') return { ok: false, reason: 'expected string' };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: 'expected non-empty string' };
  if (trimmed.length > maxLen) return { ok: false, reason: `exceeds ${maxLen} chars` };
  if (allowed && !allowed.includes(trimmed)) return { ok: false, reason: `not one of ${allowed.join('|')}` };
  return { ok: true, value: trimmed };
};

// ---------------------------------------------------------------------------
// The schema. Key names match the localStorage keys the frontend already uses,
// so wiring is a rename-free mapping and a misspelling shows up as a dropped
// key in the response rather than as a silent no-op.
//
// NOTE ON BACKGROUNDS: `useCustomBackground`, `bgOpacity` and `bgBlur` sync,
// but the background MEDIA does not. theme.js keeps the image/video in
// IndexedDB per theme and only mirrors a boolean "exists" flag into
// localStorage. Syncing the flag without the bytes would leave a second
// browser believing it has a background it cannot render, so the flag is
// deliberately NOT in this allowlist — see hasCustomBackground in theme.js.
// ---------------------------------------------------------------------------

export const GLOBAL_PREFS = Object.freeze({
  currentTheme: str(64),
  fontFamily: str(32),
  darkMode: bool(),
  greyscaleMode: bool(),
  cyberpunkMode: bool(),
  useCustomBackground: bool(),
  bgOpacity: int(50, 100),
  bgBlur: int(0, 20),
  panelPosition: str(8, ['left', 'right']),
  assetPanelFullWidth: bool(),
  // Focused vs Studio shell (frontend/src/services/uiMode.js). Global: it is a
  // way of working, not a fit to a screen, so it follows the account.
  // 'simple' is the shell's name while it was built; still accepted so a
  // client from then keeps syncing (the frontend reads it as 'focused').
  uiMode: str(8, ['focused', 'studio', 'simple']),
  // The pinned face of a system-following theme (Everforest's light or dark side).
  themeFace: str(8, ['auto', 'light', 'dark']),
  localClaudeCodeDisconnected: bool(),
  localCodexDisconnected: bool(),
  localAntigravityDisconnected: bool(),
  localGrokBuildDisconnected: bool(),
  localCursorDisconnected: bool(),
});

export const DEVICE_PREFS = Object.freeze({
  uiScale: int(75, 150),
  leftPanelWidth: int(0, 2000),
  rightPanelWidth: int(0, 2000),
  actualLeftPanelWidth: int(0, 2000),
  mainContentWidth: int(0, 10000),
  showLeftPanel: bool(),
  showRightPanel: bool(),
  leftPanelCollapsed: bool(),
  rightPanelCollapsed: bool(),
  leftPanelUserSized: bool(),
  rightPanelUserSized: bool(),
  sidebarClosed: bool(),
  headerCollapsed: bool(),
});

// A user with more devices than this is almost certainly a client minting a
// fresh id every boot (a bug we would rather bound than discover from a
// 4 MB row). Least-recently-updated buckets are evicted first.
export const MAX_DEVICES = 20;

// Defence in depth. The allowlist already bounds the real size to well under
// 1 KB per device; this only catches a future key added without a length cap.
export const MAX_SERIALIZED_BYTES = 64 * 1024;

const DEVICE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidDeviceId(id) {
  return typeof id === 'string' && DEVICE_ID_RE.test(id);
}

export function emptyPreferences() {
  return { global: {}, globalAt: {}, devices: {}, updatedAt: 0 };
}

const timeOr = (value, fallback) => (Number.isFinite(value) && value >= 0 ? value : fallback);

/**
 * Parse whatever is in the DB column into a well-formed structure.
 * Corrupt or legacy content degrades to empty rather than throwing: a user
 * whose preferences blob got mangled should see defaults and be able to fix
 * them by changing a setting, not a 500 on every page load.
 */
export function parsePreferences(rawColumn) {
  if (!rawColumn) return emptyPreferences();

  let parsed;
  if (typeof rawColumn === 'object') {
    parsed = rawColumn;
  } else {
    try {
      parsed = JSON.parse(rawColumn);
    } catch {
      return emptyPreferences();
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return emptyPreferences();

  const out = emptyPreferences();

  // Re-validate on READ, not just on write. The column is the trust boundary:
  // rows predate the current allowlist, and a key that was legal two releases
  // ago should not resurface just because it is already stored.
  out.updatedAt = timeOr(parsed.updatedAt, 0);
  // Per-setting times; a blob written before they existed (or by an older
  // build) dates every setting at its single updatedAt.
  const globalAt = parsed.globalAt && typeof parsed.globalAt === 'object' ? parsed.globalAt : {};
  if (parsed.global && typeof parsed.global === 'object' && !Array.isArray(parsed.global)) {
    for (const [key, validate] of Object.entries(GLOBAL_PREFS)) {
      if (!(key in parsed.global)) continue;
      const r = validate(parsed.global[key]);
      if (!r.ok) continue;
      out.global[key] = r.value;
      out.globalAt[key] = timeOr(globalAt[key], out.updatedAt);
    }
  }

  if (parsed.devices && typeof parsed.devices === 'object' && !Array.isArray(parsed.devices)) {
    for (const [deviceId, bucket] of Object.entries(parsed.devices)) {
      if (!isValidDeviceId(deviceId)) continue;
      if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue;
      const prefs = {};
      const prefsAt = {};
      const bucketAt = timeOr(bucket.updatedAt, 0);
      const source = bucket.prefs && typeof bucket.prefs === 'object' ? bucket.prefs : {};
      const sourceAt = bucket.prefsAt && typeof bucket.prefsAt === 'object' ? bucket.prefsAt : {};
      for (const [key, validate] of Object.entries(DEVICE_PREFS)) {
        if (!(key in source)) continue;
        const r = validate(source[key]);
        if (!r.ok) continue;
        prefs[key] = r.value;
        prefsAt[key] = timeOr(sourceAt[key], bucketAt);
      }
      out.devices[deviceId] = {
        prefs,
        prefsAt,
        label: typeof bucket.label === 'string' ? bucket.label.slice(0, 64) : null,
        updatedAt: bucketAt,
      };
    }
  }

  return out;
}

/**
 * Build the preferences structure from user_preferences / user_preference_devices rows.
 * Values are re-validated against the allowlist on read, like parsePreferences.
 */
export function preferencesFromRows(rows = [], deviceRows = []) {
  const out = emptyPreferences();
  for (const d of deviceRows) {
    if (!isValidDeviceId(d.device_id)) continue;
    out.devices[d.device_id] = { prefs: {}, prefsAt: {}, label: typeof d.label === 'string' ? d.label.slice(0, 64) : null, updatedAt: timeOr(d.updated_at, 0) };
  }
  for (const row of rows) {
    let raw;
    try {
      raw = JSON.parse(row.value);
    } catch {
      continue;
    }
    const at = timeOr(row.changed_at, 0);
    if (row.scope === 'global') {
      const r = GLOBAL_PREFS[row.key]?.(raw);
      if (!r?.ok) continue;
      out.global[row.key] = r.value;
      out.globalAt[row.key] = at;
      out.updatedAt = Math.max(out.updatedAt, at);
    } else if (row.scope === 'device' && isValidDeviceId(row.device_id)) {
      const r = DEVICE_PREFS[row.key]?.(raw);
      if (!r?.ok) continue;
      if (!out.devices[row.device_id]) out.devices[row.device_id] = { prefs: {}, prefsAt: {}, label: null, updatedAt: 0 };
      const bucket = out.devices[row.device_id];
      bucket.prefs[row.key] = r.value;
      bucket.prefsAt[row.key] = at;
      bucket.updatedAt = Math.max(bucket.updatedAt, at);
    }
  }
  return out;
}

/**
 * Apply a patch of {key: value | null} against an allowlist, one setting at a
 * time: a value is kept only if it was chosen at or after the stored one
 * (`target`/`targetAt` hold the values and their times; `timeOf(key)` is when
 * the user chose the incoming one).
 *
 * Returns what was written, deleted, rejected (invalid) and ignored (older
 * than what is stored, reported with the stored value and its time so the
 * client can show it). Nothing is dropped silently.
 */
function applyTimedPatch(target, targetAt, patch, allowlist, timeOf) {
  const applied = [];
  const deleted = [];
  const rejected = [];
  const ignored = [];
  let latest = 0;

  for (const [key, raw] of Object.entries(patch)) {
    const validate = allowlist[key];
    if (!validate) {
      rejected.push({ key, reason: 'unknown key' });
      continue;
    }
    const at = timeOf(key);
    // Strictly older loses. Equal times apply: a same-millisecond collision is
    // one client sending twice, and dropping the second would lose a real edit.
    if (key in targetAt && at < targetAt[key]) {
      ignored.push({ key, value: key in target ? target[key] : null, changedAt: targetAt[key] });
      continue;
    }
    // Explicit null/undefined is a deletion: absence means "no opinion", so
    // there has to be some way to say "forget this".
    if (raw === null || raw === undefined) {
      if (key in target) {
        delete target[key];
        delete targetAt[key];
        deleted.push(key);
        latest = Math.max(latest, at);
      }
      continue;
    }
    const r = validate(raw);
    if (!r.ok) {
      rejected.push({ key, reason: r.reason });
      continue;
    }
    target[key] = r.value;
    targetAt[key] = at;
    applied.push(key);
    latest = Math.max(latest, at);
  }

  return { applied, deleted, rejected, ignored, latest };
}

/** When the user chose `key`: its own time in changedAt[scope], else the request's updatedAt, else now. */
function choiceTimes(body, scope, now) {
  const fallback = Number.isFinite(body.updatedAt) ? body.updatedAt : now;
  const own = body.changedAt && typeof body.changedAt === 'object' && body.changedAt[scope];
  const map = own && typeof own === 'object' && !Array.isArray(own) ? own : {};
  return (key) => timeOr(map[key], fallback);
}

/**
 * Merge an incoming PUT body into the stored preferences.
 *
 * @param stored   result of parsePreferences()
 * @param incoming { global?, device?, deviceId?, deviceLabel?, updatedAt? }
 * @param now      injectable clock (tests)
 * @returns { next, result }
 */
export function mergePreferences(stored, incoming, now = Date.now()) {
  const next = parsePreferences(stored);
  const body = incoming && typeof incoming === 'object' ? incoming : {};

  const result = {
    // staleIgnored: every setting sent was older than the stored one (kept for
    // clients that read only this flag).
    global: { applied: [], deleted: [], rejected: [], ignored: [], staleIgnored: false },
    device: { applied: [], deleted: [], rejected: [], ignored: [], deviceId: null },
    evictedDevices: [],
  };

  // ---- global scope: per setting, newer wins -------------------------------
  if (body.global && typeof body.global === 'object' && !Array.isArray(body.global)) {
    const r = applyTimedPatch(next.global, next.globalAt, body.global, GLOBAL_PREFS, choiceTimes(body, 'global', now));
    result.global.applied = r.applied;
    result.global.deleted = r.deleted;
    result.global.rejected = r.rejected;
    result.global.ignored = r.ignored;
    result.global.staleIgnored = r.ignored.length > 0 && !r.applied.length && !r.deleted.length;
    if (r.applied.length || r.deleted.length) next.updatedAt = Math.max(next.updatedAt, r.latest);
  }

  // ---- device scope: per setting, newer wins -------------------------------
  if (body.device && typeof body.device === 'object' && !Array.isArray(body.device)) {
    if (!isValidDeviceId(body.deviceId)) {
      result.device.rejected.push({ key: '*', reason: 'missing or malformed deviceId' });
    } else {
      const id = body.deviceId;
      if (!next.devices[id]) next.devices[id] = { prefs: {}, prefsAt: {}, label: null, updatedAt: 0 };
      const bucket = next.devices[id];

      const r = applyTimedPatch(bucket.prefs, bucket.prefsAt, body.device, DEVICE_PREFS, choiceTimes(body, 'device', now));
      result.device.deviceId = id;
      result.device.applied = r.applied;
      result.device.deleted = r.deleted;
      result.device.rejected = r.rejected;
      result.device.ignored = r.ignored;

      if (typeof body.deviceLabel === 'string' && body.deviceLabel.trim()) {
        bucket.label = body.deviceLabel.trim().slice(0, 64);
      }
      if (r.applied.length || r.deleted.length) bucket.updatedAt = Math.max(bucket.updatedAt || 0, r.latest);

      // Evict least-recently-updated buckets, never the one just written.
      const ids = Object.keys(next.devices);
      if (ids.length > MAX_DEVICES) {
        const victims = ids
          .filter((d) => d !== id)
          .sort((a, b) => (next.devices[a].updatedAt || 0) - (next.devices[b].updatedAt || 0))
          .slice(0, ids.length - MAX_DEVICES);
        for (const v of victims) {
          delete next.devices[v];
          result.evictedDevices.push(v);
        }
      }
    }
  }

  return { next, result };
}

/**
 * Serialize for storage. Returns null when there is nothing to store, so an
 * emptied preferences set clears the column instead of leaving `{}` behind.
 */
export function serializePreferences(prefs) {
  const hasGlobal = prefs && prefs.global && Object.keys(prefs.global).length > 0;
  const hasDevices = prefs && prefs.devices && Object.keys(prefs.devices).length > 0;
  if (!hasGlobal && !hasDevices) return null;

  const json = JSON.stringify({
    global: prefs.global,
    globalAt: prefs.globalAt || {},
    devices: prefs.devices,
    updatedAt: prefs.updatedAt || 0,
  });

  if (Buffer.byteLength(json, 'utf8') > MAX_SERIALIZED_BYTES) {
    const err = new Error('Preferences payload too large');
    err.code = 'PREFS_TOO_LARGE';
    throw err;
  }
  return json;
}

/**
 * Shape returned to a client: global preferences plus THIS device's bucket
 * already resolved, so the frontend does not have to know the storage layout.
 * Other devices' buckets are returned separately for a future "copy layout
 * from…" affordance, but the client never has to look at them.
 */
export function projectForDevice(prefs, deviceId) {
  const bucket = (isValidDeviceId(deviceId) && prefs.devices[deviceId]) || null;
  return {
    global: { ...prefs.global },
    device: bucket ? { ...bucket.prefs } : {},
    deviceId: isValidDeviceId(deviceId) ? deviceId : null,
    updatedAt: prefs.updatedAt || 0,
    // When each value was chosen, so a client keeps its own newer choice.
    changedAt: { global: { ...(prefs.globalAt || {}) }, device: bucket ? { ...(bucket.prefsAt || {}) } : {} },
    knownDevices: Object.entries(prefs.devices).map(([id, b]) => ({
      deviceId: id,
      label: b.label || null,
      updatedAt: b.updatedAt || 0,
      current: id === deviceId,
    })),
  };
}
