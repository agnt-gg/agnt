/**
 * Account settings (PUT /api/users/settings: default AI, instructions, routing, tool limits)
 * that were changed here and are not yet saved.
 *
 * A setter changes the setting locally first, then saves it. A save that fails used to be only
 * logged, and the next start loaded the server's older value over the change. Now every change
 * is written here before it is sent, per account, and removed only once the server accepts it;
 * loading leaves a waiting setting as it is and sends it again.
 *
 * Each setting goes with the time it was changed, and the server keeps the newer choice, so a
 * change that waited here (offline, a failed save) never overwrites one made later elsewhere.
 */
import { API_CONFIG } from '@/tt.config.js';
import { userFromJwt } from '@/store/auth/jwt.js';

export const OUTBOX_PREFIX = 'agnt:settings-outbox:v1:';

// Sent with a change but not a setting of its own.
const NOT_A_SETTING = new Set(['changeSource']);

/** The server dates the default AI (provider and model) as one choice. */
const timeKeyOf = (key) => (key === 'selectedProvider' || key === 'selectedModel' ? 'defaultAi' : key);

/** The account the session token names; a token that is not a readable JWT is its own account. */
function accountOf(token) {
  if (!token || typeof token !== 'string') return null;
  const id = userFromJwt(token)?.id;
  const named = id ? String(id).replace(/[^A-Za-z0-9_.@:-]/g, '').slice(0, 128) : '';
  if (named) return named;
  // FNV-1a: a short stable name for the token, never the token itself.
  let h = 0x811c9dc5;
  for (let i = 0; i < token.length; i++) h = Math.imul(h ^ token.charCodeAt(i), 0x01000193) >>> 0;
  return 'token-' + h.toString(16);
}

function read(account) {
  try {
    const parsed = JSON.parse(localStorage.getItem(OUTBOX_PREFIX + account) || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function write(account, outbox) {
  try {
    if (Object.keys(outbox).length) localStorage.setItem(OUTBOX_PREFIX + account, JSON.stringify(outbox));
    else localStorage.removeItem(OUTBOX_PREFIX + account);
  } catch {
    /* storage disabled: the change still applies for this session */
  }
}

/** The settings waiting to be saved for the signed-in account. */
export function waitingSettings(token = localStorage.getItem('token')) {
  const account = accountOf(token);
  if (!account) return new Set();
  return new Set(Object.keys(read(account)).filter((key) => !NOT_A_SETTING.has(key)));
}

async function send(token, account, outbox) {
  const fields = Object.fromEntries(Object.entries(outbox).map(([key, entry]) => [key, entry.value]));
  const changedAt = Object.fromEntries(
    Object.entries(outbox).filter(([key, entry]) => !NOT_A_SETTING.has(key) && Number.isFinite(entry.at)).map(([key, entry]) => [key, entry.at]),
  );
  let response;
  try {
    response = await fetch(`${API_CONFIG.BASE_URL}/users/settings`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...fields, changedAt }),
    });
  } catch (error) {
    console.error('[settings] not saved yet, will retry:', error?.message || error);
    return false;
  }
  // 400 refuses the whole request, so with several settings each is tried on its own and only
  // the one the server refuses is dropped. The default AI travels as one: provider, model, source.
  const ai = ['selectedProvider', 'selectedModel', 'changeSource'].filter((key) => key in outbox);
  const groups = [ai, ...Object.keys(outbox).filter((key) => !ai.includes(key)).map((key) => [key])].filter((g) => g.length);
  if (response.status === 400 && groups.length > 1) {
    let ok = true;
    for (const group of groups) ok = (await send(token, account, Object.fromEntries(group.map((key) => [key, outbox[key]])))) && ok;
    return ok;
  }
  // 400: the server will never accept this value, so it is not retried (the local value stays
  // for this session). Anything else that is not ok (offline, signed out, a server error) keeps
  // it waiting for the next try.
  if (response.ok || response.status === 400) {
    const now = read(account);
    for (const [key, entry] of Object.entries(outbox)) {
      if (now[key] && now[key].at === entry.at) delete now[key];
    }
    write(account, now);
    if (!response.ok) console.error('[settings] the server refused:', Object.keys(fields).join(', '), response.status, await response.text().catch(() => ''));
    else {
      // A setting the account chose later stays as the server has it; it shows at the next load.
      // The save itself succeeded, so a body that cannot be read changes nothing.
      let ignored = null;
      try {
        ignored = (await response.json())?.ignored;
      } catch {
        ignored = null;
      }
      if (Array.isArray(ignored) && ignored.length) console.warn('[settings] kept the newer choice on the server for:', ignored.map((i) => i?.key).join(', '));
    }
    return response.ok;
  }
  console.error('[settings] not saved yet, will retry:', response.status);
  return false;
}

/**
 * Save account settings: recorded here first, then sent with anything still waiting.
 * Returns true when the server accepted them; false leaves them waiting.
 */
export async function saveUserSettings(fields, token = localStorage.getItem('token')) {
  const account = accountOf(token);
  if (!account) return false;
  const outbox = read(account);
  const at = Date.now();
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) outbox[key] = { value, at };
  }
  write(account, outbox);
  return send(token, account, outbox);
}

/**
 * Drop every waiting setting the account chose later than this device did (serverTimes is the
 * `changedAt` the server returns with the settings), and return the settings still waiting.
 */
export function settleWaitingSettings(serverTimes, token = localStorage.getItem('token')) {
  const account = accountOf(token);
  if (!account) return new Set();
  const outbox = read(account);
  if (serverTimes && typeof serverTimes === 'object') {
    // Dated as the server dates them: the default AI is one choice, at the later of its two times.
    const chosenAt = {};
    for (const [key, entry] of Object.entries(outbox)) {
      if (NOT_A_SETTING.has(key) || !Number.isFinite(entry?.at)) continue;
      chosenAt[timeKeyOf(key)] = Math.max(chosenAt[timeKeyOf(key)] ?? 0, entry.at);
    }
    for (const key of Object.keys(outbox)) {
      if (NOT_A_SETTING.has(key)) continue;
      const serverAt = serverTimes[timeKeyOf(key)];
      if (Number.isFinite(serverAt) && serverAt > (chosenAt[timeKeyOf(key)] ?? 0)) delete outbox[key];
    }
    // With neither half of the default AI left, its change source goes too.
    if (!('selectedProvider' in outbox) && !('selectedModel' in outbox)) delete outbox.changeSource;
    write(account, outbox);
  }
  return new Set(Object.keys(outbox).filter((key) => !NOT_A_SETTING.has(key)));
}

/** Send everything waiting for the signed-in account (at load). */
export async function flushUserSettings(token = localStorage.getItem('token')) {
  const account = accountOf(token);
  if (!account) return false;
  const outbox = read(account);
  if (!Object.keys(outbox).length) return true;
  return send(token, account, outbox);
}
