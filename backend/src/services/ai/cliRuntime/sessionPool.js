/**
 * Running Claude Code sessions, one per conversation, so each model call in a
 * conversation reuses its process instead of starting a new one.
 *
 * Bounded: past MAX_SESSIONS the least recently used session closes, and an
 * idle session closes after IDLE_MS (TOOL_WAIT_MS while it waits for AGNT to
 * finish running a tool).
 */

export const MAX_SESSIONS = Math.max(1, Number(process.env.AGNT_CLAUDE_MAX_SESSIONS) || 6);
const IDLE_MS = 15 * 60 * 1000;
const TOOL_WAIT_MS = 6 * 60 * 60 * 1000;
const SWEEP_MS = 60 * 1000;

const pooled = new Map();
const locks = new Map();
let sweeper = null;

const waitingOnTools = (session) => Boolean(session.sync?.outstanding?.length);

function sweep() {
  const now = Date.now();
  for (const [key, entry] of pooled) {
    const limit = waitingOnTools(entry.session) ? TOOL_WAIT_MS : IDLE_MS;
    if (!entry.session.alive || now - entry.returnedAt > limit) {
      pooled.delete(key);
      entry.session.close();
    }
  }
  if (pooled.size === 0 && sweeper) { clearInterval(sweeper); sweeper = null; }
}

function evict() {
  while (pooled.size > MAX_SESSIONS) {
    let victim = null;
    for (const [key, entry] of pooled) {
      const better = !victim
        || (waitingOnTools(victim.entry.session) && !waitingOnTools(entry.session))
        || (waitingOnTools(victim.entry.session) === waitingOnTools(entry.session) && entry.returnedAt < victim.entry.returnedAt);
      if (better) victim = { key, entry };
    }
    pooled.delete(victim.key);
    victim.entry.session.close();
  }
}

/** Runs `task` with exclusive use of `key`'s session. */
export async function withSessionLock(key, task) {
  const previous = locks.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  const chained = previous.then(() => current);
  locks.set(key, chained);
  await previous;
  try {
    return await task();
  } finally {
    release();
    if (locks.get(key) === chained) locks.delete(key);
  }
}

/** Removes and returns `key`'s live session, if any. Call inside withSessionLock. */
export function takeSession(key) {
  const entry = pooled.get(key);
  if (!entry) return null;
  pooled.delete(key);
  return entry.session.alive ? entry.session : null;
}

/** Keeps `session` for `key`'s next call. Call inside withSessionLock. */
export function returnSession(key, session) {
  if (!session.alive) return;
  pooled.set(key, { session, returnedAt: Date.now() });
  evict();
  if (!sweeper) { sweeper = setInterval(sweep, SWEEP_MS); sweeper.unref(); }
}

export function closeAllSessions() {
  for (const entry of pooled.values()) entry.session.close();
  pooled.clear();
}

export const pooledSessionCount = () => pooled.size;
