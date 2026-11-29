/** sessionStorage key holding the timestamp of the last recovery reload. */
export const RELOAD_MARK_KEY = 'agnt:chunk-reload-at';

/** sessionStorage throws in private mode and does not exist under SSR/tests. */
export function safeStorage() {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  } catch {
    return null;
  }
}

export function readReloadMark(storage = safeStorage()) {
  try {
    const raw = storage?.getItem(RELOAD_MARK_KEY);
    const parsed = Number(raw);
    return Number.isFinite(parsed) && raw !== null && raw !== '' ? parsed : null;
  } catch {
    return null;
  }
}

export function writeReloadMark(at, storage = safeStorage()) {
  try {
    storage?.setItem(RELOAD_MARK_KEY, String(at));
  } catch {
    /* storage unavailable — the cooldown degrades to "reload once per load" */
  }
}

export function clearReloadMark(storage = safeStorage()) {
  try {
    storage?.removeItem(RELOAD_MARK_KEY);
  } catch {
    /* ignore */
  }
}
