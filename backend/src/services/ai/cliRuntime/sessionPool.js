/**
 * Running Claude Code sessions, one per conversation, so each model call in a
 * conversation reuses its process instead of starting a new one.
 *
 * Bounded: past MAX_SESSIONS the least recently used session closes, and an
 * idle session closes after IDLE_MS (TOOL_WAIT_MS while it waits for AGNT to
 * finish running a tool).
 */

import fs from 'node:fs';
import path from 'node:path';

export const MAX_SESSIONS = Math.max(1, Number(process.env.AGNT_CLI_MAX_SESSIONS || process.env.AGNT_CLAUDE_MAX_SESSIONS) || 24);
// 58 min aligns with Anthropic's 1h prompt cache TTL so an idle session is not
// closed 45 minutes early while its upstream prefix cache is still warm.
const IDLE_MS = 58 * 60 * 1000;
const TOOL_WAIT_MS = 6 * 60 * 60 * 1000;
const SWEEP_MS = 60 * 1000;
const MAX_RESUMABLES = 256;
const RESUMABLE_TTL_MS = 24 * 60 * 60 * 1000;
// A handle carries what its session holds. One written under the earlier rule
// claimed every turn of the conversation, including turns a shortened replay
// never sent, so handles from before this rule are not reused.
const HELD_RULE = 2;

const pooled = new Map();
const locks = new Map();
const resumables = new Map();
let sweeper = null;

const waitingOnTools = (session) => Boolean(session.sync?.outstanding?.length);

function pruneResumables(map, now = Date.now()) {
  for (const [key, entry] of map) {
    if (!entry || now - (entry.updatedAt || 0) > RESUMABLE_TTL_MS) map.delete(key);
  }
  while (map.size > MAX_RESUMABLES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function readDiskStore(storePath) {
  if (!storePath) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function writeDiskStore(storePath, entries) {
  if (!storePath) return;
  try {
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    fs.writeFileSync(storePath, JSON.stringify(entries));
  } catch { /* best-effort persistence */ }
}

const usable = (entry, now) => Boolean(entry) && entry.rule === HELD_RULE && now - (entry.updatedAt || 0) <= RESUMABLE_TTL_MS;

/** Saves a resumable CLI session handle so eviction or restart keeps its thread. */
export function rememberResumable(key, handle, storePath = null) {
  if (!key || !handle) return;
  const entry = { ...handle, rule: HELD_RULE, updatedAt: Date.now() };
  resumables.delete(key);
  resumables.set(key, entry);
  pruneResumables(resumables);
  if (storePath) {
    const disk = new Map(Object.entries(readDiskStore(storePath)));
    disk.delete(key);
    disk.set(key, entry);
    pruneResumables(disk);
    writeDiskStore(storePath, Object.fromEntries(disk));
  }
}

/** Returns a previously saved resumable handle for `key`, or null if absent/expired. */
export function getResumable(key, storePath = null) {
  if (!key) return null;
  const now = Date.now();
  const inMem = resumables.get(key);
  if (inMem) {
    if (usable(inMem, now)) return inMem;
    resumables.delete(key);
  }
  if (!storePath) return null;
  const entry = readDiskStore(storePath)[key];
  if (!usable(entry, now)) return null;
  resumables.set(key, entry);
  pruneResumables(resumables);
  return entry;
}

/** Removes any saved resumable handle for `key`. */
export function clearResumable(key, storePath = null) {
  if (!key) return;
  resumables.delete(key);
  if (storePath) {
    const disk = readDiskStore(storePath);
    if (key in disk) {
      delete disk[key];
      writeDiskStore(storePath, disk);
    }
  }
}

function persistBeforeClose(key, session) {
  try {
    const saved = session?.resumableHandle?.();
    if (saved?.handle) rememberResumable(key, saved.handle, saved.storePath || null);
  } catch { /* best-effort */ }
}

function sweep() {
  const now = Date.now();
  for (const [key, entry] of pooled) {
    const limit = waitingOnTools(entry.session) ? TOOL_WAIT_MS : IDLE_MS;
    if (!entry.session.alive || now - entry.returnedAt > limit) {
      pooled.delete(key);
      persistBeforeClose(key, entry.session);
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
    persistBeforeClose(victim.key, victim.entry.session);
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
  resumables.clear();
}

export const pooledSessionCount = () => pooled.size;
