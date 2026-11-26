/**
 * Locating Google's Antigravity CLI (`agy`) and the directories AGNT gives it.
 *
 * AGNT runs `agy acp` with its own app-data directory under ~/.gemini so the
 * sessions it creates never mix with the user's own interactive agy history.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** agy resolves --app-data-dir relative to ~/.gemini and rejects absolute paths. */
export const AGY_APP_DATA_DIR_NAME = 'agnt-acp';

/** agy's ~/.gemini directory. AGNT_AGY_GEMINI_HOME points tests at a temporary one. */
function geminiHome() {
  return process.env.AGNT_AGY_GEMINI_HOME || path.join(os.homedir(), '.gemini');
}

export function agyAppDataDir() {
  return path.join(geminiHome(), AGY_APP_DATA_DIR_NAME);
}

/** Empty working directory for model sessions: the model works through AGNT's tools only. */
export function agyWorkspaceDir() {
  const dir = path.join(agyAppDataDir(), 'agnt-workspace');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function agyConversationsDir() {
  return path.join(agyAppDataDir(), 'conversations');
}

function expandUserPath(value) {
  return value.startsWith('~') ? path.join(os.homedir(), value.slice(1)) : value;
}

function isExecutableFile(candidate) {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * @returns {string|null} absolute path to agy, or null when it is not installed.
 */
export function resolveAgyBinary({ env = process.env, platform = process.platform } = {}) {
  if (env.AGNT_AGY_BIN) {
    const configured = expandUserPath(env.AGNT_AGY_BIN);
    return isExecutableFile(configured) ? configured : null;
  }
  const exe = platform === 'win32' ? 'agy.exe' : 'agy';
  const candidates = [];
  if (platform === 'win32' && env.LOCALAPPDATA) candidates.push(path.join(env.LOCALAPPDATA, 'agy', 'bin', exe));
  candidates.push(path.join(os.homedir(), '.local', 'bin', exe));
  for (const dir of String(env.PATH || '').split(path.delimiter).filter(Boolean)) {
    candidates.push(path.join(dir, exe));
  }
  return candidates.find(isExecutableFile) || null;
}

export function agyAcpArgs() {
  return [
    'acp',
    '--disable-telemetry',
    '--include-default-customizations=false',
    '--app-data-dir', AGY_APP_DATA_DIR_NAME,
  ];
}

/** agy can write a session's file well after it is closed, so the sweep runs more than once. */
const SWEEP_PASSES_MS = [20_000, 60_000, 180_000];
let sweepTimer = null;
let sweepRequestedAgain = false;

/**
 * Delete every session file in AGNT's agy app-data directory whose session is
 * not live. agy writes a session's file after the session is closed, so a
 * delete at close time alone leaves it behind.
 * @param {(sessionId: string) => boolean} isLive
 * @returns {number} files removed
 */
export function sweepAgySessionFiles(isLive = () => false) {
  let names;
  try {
    names = fs.readdirSync(agyConversationsDir());
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (isLive(name.split('.')[0])) continue;
    try {
      fs.rmSync(path.join(agyConversationsDir(), name), { force: true });
      removed++;
    } catch {
      /* still open; the next sweep retries */
    }
  }
  return removed;
}

/**
 * Sweep a few times after sessions finish. A session that finishes while a
 * schedule is running gets a full schedule of its own once that one ends.
 */
export function scheduleAgySessionSweep(isLive, passes = SWEEP_PASSES_MS) {
  if (sweepTimer) {
    sweepRequestedAgain = true;
    return;
  }
  const runPass = (index) => {
    sweepTimer = setTimeout(() => {
      sweepAgySessionFiles(isLive);
      if (index + 1 < passes.length) return runPass(index + 1);
      sweepTimer = null;
      if (sweepRequestedAgain) {
        sweepRequestedAgain = false;
        scheduleAgySessionSweep(isLive, passes);
      }
    }, passes[index] - (index > 0 ? passes[index - 1] : 0));
    sweepTimer.unref?.();
  };
  runPass(0);
}

/**
 * Remove the files agy keeps for a finished session. AGNT owns the
 * conversation history; agy's copy is not needed once the turn has ended.
 */
export async function removeAgySessionFiles(sessionId, { attempts = 5, delayMs = 400 } = {}) {
  if (!/^[A-Za-z0-9-]{8,}$/.test(String(sessionId || ''))) return;
  const dir = agyConversationsDir();
  for (let attempt = 0; attempt < attempts; attempt++) {
    let remaining = 0;
    let names = [];
    try {
      names = fs.readdirSync(dir).filter((name) => name.startsWith(sessionId));
    } catch {
      return;
    }
    for (const name of names) {
      try {
        fs.rmSync(path.join(dir, name), { force: true });
      } catch {
        remaining++;
      }
    }
    if (remaining === 0) return;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}
