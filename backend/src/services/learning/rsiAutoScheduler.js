import fs from 'node:fs';
import path from 'node:path';
import { spawn } from '../security/toolProcess.js';

const HOUR_MS = 60 * 60 * 1000;
const DEFAULT_EVOLVE_INTERVAL_HOURS = 24;
const DEFAULT_CANARY_INTERVAL_HOURS = 6;

function readJsonSafe(filePath, fallback) {
  if (!filePath || !fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonSafe(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Start one RSI script as a detached Node process and return its pid. */
export function spawnRsiScript(scriptPath, extraArgs = [], cwd = process.cwd()) {
  const env = { ...process.env, NODE_OPTIONS: '--max-old-space-size=1024' };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(process.execPath, [scriptPath, ...extraArgs], {
    cwd,
    env,
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  return { pid: child.pid };
}

/**
 * Evaluate and trigger zero-CLI off-process RSI maintenance jobs:
 *   1. Nightly auto-evolve (`scripts/rsi/evolve.mjs --single`) once per 24h when enabled and not paused.
 *   2. Live production canary check (`scripts/rsi/canary-watch.mjs --auto-revert`) every 6h when armed.
 *
 * Skips automatically during tests / bench mode unless `allowInTest: true` is passed.
 */
export function runRsiAutoMaintenance({
  repoRoot = process.cwd(),
  vaultDir = process.env.AGNT_RSI_VAULT_DIR || path.join(process.env.APPDATA || '', 'AGNT', 'rsi-vault'),
  nowMs = Date.now(),
  spawnFn = spawnRsiScript,
  allowInTest = false,
} = {}) {
  if (!allowInTest && (process.env.NODE_ENV === 'test' || process.env.AGNT_BENCH_MODE === '1')) {
    return { skipped: true, reason: 'test_or_bench_env', evolveTriggered: false, canaryTriggered: false };
  }

  const artifactsDir = path.join(repoRoot, 'scripts', 'rsi', 'artifacts');
  const configPath = path.join(artifactsDir, 'rsi-config.json');
  const statePath = path.join(artifactsDir, 'rsi-scheduler-state.json');
  const canaryPath = path.join(artifactsDir, 'canary-state.json');
  const lockPath = path.join(vaultDir, 'evolve.lock');

  const config = {
    paused: false,
    nightlyAutoEvolve: true,
    nightlyIntervalHours: DEFAULT_EVOLVE_INTERVAL_HOURS,
    canaryCheckIntervalHours: DEFAULT_CANARY_INTERVAL_HOURS,
    ...readJsonSafe(configPath, {}),
  };

  const state = {
    lastAutoEvolveAtMs: 0,
    lastCanaryCheckAtMs: 0,
    lastAutoEvolvePid: null,
    lastCanaryPid: null,
    ...readJsonSafe(statePath, {}),
  };

  let evolveTriggered = false;
  let evolveReason = 'not_due';
  let canaryTriggered = false;
  let canaryReason = 'not_armed';
  let stateDirty = false;

  // 1. 6-hour armed-canary check (runs even if nightly auto-evolve is toggled off, as long as not paused)
  const canary = readJsonSafe(canaryPath, { armed: false, status: 'idle' });
  const canaryScript = path.join(repoRoot, 'scripts', 'rsi', 'canary-watch.mjs');
  const canaryIntervalMs = Math.max(1, Number(config.canaryCheckIntervalHours || DEFAULT_CANARY_INTERVAL_HOURS)) * HOUR_MS;

  if (canary.armed && canary.status !== 'reverted' && canary.status !== 'graduated') {
    if (!fs.existsSync(canaryScript)) {
      canaryReason = 'script_missing';
    } else if (nowMs - Number(state.lastCanaryCheckAtMs || 0) >= canaryIntervalMs) {
      state.lastCanaryCheckAtMs = nowMs;
      stateDirty = true;
      writeJsonSafe(statePath, state);
      const spawned = spawnFn(canaryScript, ['--auto-revert'], repoRoot);
      state.lastCanaryPid = spawned?.pid ?? null;
      canaryTriggered = true;
      canaryReason = 'triggered';
    } else {
      canaryReason = 'cooldown';
    }
  }

  // 2. 24-hour zero-CLI nightly auto-evolve
  const evolveScript = path.join(repoRoot, 'scripts', 'rsi', 'evolve.mjs');
  const evolveIntervalMs = Math.max(1, Number(config.nightlyIntervalHours || DEFAULT_EVOLVE_INTERVAL_HOURS)) * HOUR_MS;

  if (config.paused) {
    evolveReason = 'paused';
  } else if (config.nightlyAutoEvolve === false) {
    evolveReason = 'disabled_by_toggle';
  } else if (!fs.existsSync(evolveScript)) {
    evolveReason = 'script_missing';
  } else {
    const lock = readJsonSafe(lockPath, null);
    if (lock && isPidAlive(lock.pid) && (nowMs - Number(lock.startedAtMs || 0)) < 3 * HOUR_MS) {
      evolveReason = 'already_running';
    } else if (nowMs - Number(state.lastAutoEvolveAtMs || 0) >= evolveIntervalMs) {
      state.lastAutoEvolveAtMs = nowMs;
      stateDirty = true;
      writeJsonSafe(statePath, state);
      const spawned = spawnFn(evolveScript, ['--single'], repoRoot);
      state.lastAutoEvolvePid = spawned?.pid ?? null;
      evolveTriggered = true;
      evolveReason = 'triggered';
    } else {
      evolveReason = 'cooldown';
    }
  }

  if (stateDirty) {
    writeJsonSafe(statePath, state);
  }

  return {
    skipped: false,
    evolveTriggered,
    evolveReason,
    canaryTriggered,
    canaryReason,
    state,
  };
}
