import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runRsiAutoMaintenance } from './rsiAutoScheduler.js';

const HOUR_MS = 60 * 60 * 1000;
const tmpDirs = [];

function mkFakeEnv() {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agnt-rsi-sched-repo-'));
  const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnt-rsi-sched-vault-'));
  tmpDirs.push(repoRoot, vaultDir);
  const rsiDir = path.join(repoRoot, 'scripts', 'rsi');
  fs.mkdirSync(path.join(rsiDir, 'artifacts'), { recursive: true });
  fs.writeFileSync(path.join(rsiDir, 'evolve.mjs'), '// stub\n', 'utf8');
  fs.writeFileSync(path.join(rsiDir, 'canary-watch.mjs'), '// stub\n', 'utf8');
  return { repoRoot, vaultDir, artifactsDir: path.join(rsiDir, 'artifacts') };
}

afterAll(() => {
  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('rsiAutoScheduler — zero-CLI 24h nightly auto-evolve & 6h armed-canary checks', () => {
  it('skips cleanly by default in test/bench env', () => {
    const res = runRsiAutoMaintenance();
    expect(res.skipped).toBe(true);
    expect(res.evolveTriggered).toBe(false);
    expect(res.canaryTriggered).toBe(false);
  });

  it('triggers nightly auto-evolve once per 24h, cools down inside 24h, and fires again after 24h', () => {
    const { repoRoot, vaultDir } = mkFakeEnv();
    const spawned = [];
    const spawnFn = (script, args) => { spawned.push({ script: path.basename(script), args }); return { pid: 4242 }; };

    const t0 = 1_750_000_000_000;
    const r1 = runRsiAutoMaintenance({ repoRoot, vaultDir, nowMs: t0, spawnFn, allowInTest: true });
    expect(r1.evolveTriggered).toBe(true);
    expect(r1.canaryTriggered).toBe(false);
    expect(spawned).toEqual([{ script: 'evolve.mjs', args: ['--single'] }]);

    // 12 hours later -> still in 24h cooldown
    const r2 = runRsiAutoMaintenance({ repoRoot, vaultDir, nowMs: t0 + 12 * HOUR_MS, spawnFn, allowInTest: true });
    expect(r2.evolveTriggered).toBe(false);
    expect(r2.evolveReason).toBe('cooldown');

    // 25 hours later -> triggers again
    const r3 = runRsiAutoMaintenance({ repoRoot, vaultDir, nowMs: t0 + 25 * HOUR_MS, spawnFn, allowInTest: true });
    expect(r3.evolveTriggered).toBe(true);
    expect(spawned.length).toBe(2);
  });

  it('honors nightlyAutoEvolve toggle, paused flag, and active evolve.lock PID', () => {
    const { repoRoot, vaultDir, artifactsDir } = mkFakeEnv();
    const spawned = [];
    const spawnFn = (script, args) => { spawned.push({ script, args }); return { pid: 100 }; };
    const t0 = 1_750_000_000_000;

    // Disabled by UI toggle
    fs.writeFileSync(path.join(artifactsDir, 'rsi-config.json'), JSON.stringify({ nightlyAutoEvolve: false }), 'utf8');
    const rOff = runRsiAutoMaintenance({ repoRoot, vaultDir, nowMs: t0, spawnFn, allowInTest: true });
    expect(rOff.evolveTriggered).toBe(false);
    expect(rOff.evolveReason).toBe('disabled_by_toggle');

    // Paused
    fs.writeFileSync(path.join(artifactsDir, 'rsi-config.json'), JSON.stringify({ nightlyAutoEvolve: true, paused: true }), 'utf8');
    const rPaused = runRsiAutoMaintenance({ repoRoot, vaultDir, nowMs: t0, spawnFn, allowInTest: true });
    expect(rPaused.evolveTriggered).toBe(false);
    expect(rPaused.evolveReason).toBe('paused');

    // Enabled, not paused, but live PID holds evolve.lock
    fs.writeFileSync(path.join(artifactsDir, 'rsi-config.json'), JSON.stringify({ nightlyAutoEvolve: true, paused: false }), 'utf8');
    fs.writeFileSync(path.join(vaultDir, 'evolve.lock'), JSON.stringify({ pid: process.pid, startedAtMs: t0 - 1000 }), 'utf8');
    const rLocked = runRsiAutoMaintenance({ repoRoot, vaultDir, nowMs: t0, spawnFn, allowInTest: true });
    expect(rLocked.evolveTriggered).toBe(false);
    expect(rLocked.evolveReason).toBe('already_running');
    expect(spawned.length).toBe(0);
  });

  it('runs canary-watch.mjs --auto-revert every 6 hours while a canary is armed', () => {
    const { repoRoot, vaultDir, artifactsDir } = mkFakeEnv();
    fs.writeFileSync(path.join(artifactsDir, 'rsi-config.json'), JSON.stringify({ nightlyAutoEvolve: false }), 'utf8');
    fs.writeFileSync(path.join(artifactsDir, 'canary-state.json'), JSON.stringify({ armed: true, status: 'monitoring' }), 'utf8');

    const spawned = [];
    const spawnFn = (script, args) => { spawned.push({ script: path.basename(script), args }); return { pid: 555 }; };
    const t0 = 1_750_000_000_000;

    const c1 = runRsiAutoMaintenance({ repoRoot, vaultDir, nowMs: t0, spawnFn, allowInTest: true });
    expect(c1.canaryTriggered).toBe(true);
    expect(c1.evolveTriggered).toBe(false);
    expect(spawned).toEqual([{ script: 'canary-watch.mjs', args: ['--auto-revert'] }]);

    // 3h later -> cooldown
    const c2 = runRsiAutoMaintenance({ repoRoot, vaultDir, nowMs: t0 + 3 * HOUR_MS, spawnFn, allowInTest: true });
    expect(c2.canaryTriggered).toBe(false);
    expect(c2.canaryReason).toBe('cooldown');

    // 6.5h later -> fires again
    const c3 = runRsiAutoMaintenance({ repoRoot, vaultDir, nowMs: t0 + 6.5 * HOUR_MS, spawnFn, allowInTest: true });
    expect(c3.canaryTriggered).toBe(true);
    expect(spawned.length).toBe(2);
  });
});
