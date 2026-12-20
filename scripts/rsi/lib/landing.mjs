/**
 * Tier 5 (Item 14) — Two-Mode Safe Landing Pipeline.
 *
 * Mode A (Default — Supervised):
 *   Commits candidate changes cleanly on branch `rsi/<seq>-<slug>`, runs verification,
 *   leaves worktree clean and ready for 1-click fast-forward merge from Learning UI.
 *
 * Mode B (Opt-In — Full Autonomy with Safety Net):
 *   Only when ALL CertForge obligations + TCB firewall + 3-kernel formal gate + full
 *   suite pass: tags `rsi-pre-<seq>`, fast-forward merges `--ff-only` onto main,
 *   and writes a 24h Canary Watchdog arming record so canary-watch.mjs monitors
 *   post-merge live telemetry and auto-reverts on statistical degradation.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveMainRepoRoot } from './proposer.mjs';

export const DEFAULT_RSI_CONFIG_PATH = path.resolve(process.cwd(), 'scripts/rsi/artifacts/rsi-config.json');
export const DEFAULT_CANARY_STATE_PATH = path.resolve(process.cwd(), 'scripts/rsi/artifacts/canary-state.json');

export function loadRsiConfig(configPath = DEFAULT_RSI_CONFIG_PATH) {
  const defaults = {
    schemaVersion: 1,
    paused: false,
    nightlyAutoEvolve: true,
    nightlyIntervalHours: 24,
    canaryCheckIntervalHours: 6,
    landingMode: 'supervised', // 'supervised' (Mode A) | 'auto_canary' (Mode B)
    proposerRunner: 'claude',
    adversaryRunner: 'codex',
    nightlyCron: '0 3 * * *',
    maxWallMs: 20 * 60 * 1000,
    maxCandidatesPerCycle: 3,
    updatedAt: null,
  };
  if (!fs.existsSync(configPath)) return defaults;
  try {
    return { ...defaults, ...JSON.parse(fs.readFileSync(configPath, 'utf8')) };
  } catch {
    return defaults;
  }
}

export function saveRsiConfig(patch, configPath = DEFAULT_RSI_CONFIG_PATH) {
  const next = { ...loadRsiConfig(configPath), ...patch, updatedAt: new Date().toISOString() };
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(next, null, 2) + '\n', 'utf8');
  return next;
}

function runGit(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trim();
}

/**
 * Commit verified candidate changes inside its worktree branch.
 */
export function commitCandidateBranch({ wtDir, slug, receiptHash, summary }) {
  runGit(wtDir, ['add', '-A']);
  const staged = runGit(wtDir, ['diff', '--cached', '--name-only']);
  if (staged) {
    const subj = `rsi: verified ${String(slug || 'candidate').slice(0, 32)} [${String(receiptHash || '').slice(0, 8)}]`;
    const msg = `${subj.slice(0, 72)}\n\n${summary || ''}`.trim();
    runGit(wtDir, ['commit', '-m', msg]);
  }
  const head = runGit(wtDir, ['rev-parse', '--short', 'HEAD']);
  return { committed: Boolean(staged), head };
}

/**
 * Arm the 24-hour Live Production Canary watchdog after a landing.
 */
export function armCanaryWatchdog({
  branch,
  preTag,
  commitSha,
  receiptHash,
  slug,
  canaryStatePath = DEFAULT_CANARY_STATE_PATH,
}) {
  const state = {
    schemaVersion: 1,
    armed: true,
    armedAt: new Date().toISOString(),
    armedAtMs: Date.now(),
    windowHours: 24,
    baselineDays: 7,
    branch,
    preTag,
    commitSha,
    receiptHash,
    slug,
    lastCheckAt: null,
    status: 'monitoring',
  };
  fs.mkdirSync(path.dirname(canaryStatePath), { recursive: true });
  fs.writeFileSync(canaryStatePath, JSON.stringify(state, null, 2) + '\n', 'utf8');
  return state;
}

/**
 * Execute Mode A (Supervised branch queue) or Mode B (Opt-in fast-forward merge + Canary).
 */
export function landVerifiedCandidate({
  repoRoot,
  wtDir,
  branch,
  slug,
  receiptSeq,
  receiptHash,
  summary,
  mode = 'supervised',
  dryRun = false,
}) {
  const commitInfo = dryRun
    ? { committed: false, head: runGit(wtDir, ['rev-parse', '--short', 'HEAD']) }
    : commitCandidateBranch({ wtDir, slug, receiptHash, summary });

  if (mode !== 'auto_canary' || dryRun) {
    return {
      mode: 'supervised',
      landed: false,
      queuedForMerge: true,
      branch,
      wtDir,
      head: commitInfo.head,
      preTag: null,
      canaryArmed: false,
    };
  }

  // Mode B: verify main is clean, tag pre-merge point, fast-forward only
  const mainRoot = resolveMainRepoRoot(repoRoot);
  const mainDirty = runGit(mainRoot, ['status', '--porcelain']);
  if (mainDirty) {
    return {
      mode: 'auto_canary',
      landed: false,
      queuedForMerge: true,
      reason: 'main_worktree_dirty_fallback_to_supervised',
      branch,
      wtDir,
      head: commitInfo.head,
      preTag: null,
      canaryArmed: false,
    };
  }

  const preTag = `rsi-pre-${receiptSeq}-${Date.now()}`;
  const mainBranch = runGit(mainRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  runGit(mainRoot, ['tag', preTag]);
  try {
    runGit(wtDir, ['rebase', mainBranch]);
    runGit(mainRoot, ['merge', '--ff-only', branch]);
  } catch (err) {
    try { runGit(wtDir, ['rebase', '--abort']); } catch { /* ignore */ }
    return {
      mode: 'auto_canary',
      landed: false,
      queuedForMerge: true,
      reason: `ff_only_failed:${err.message.slice(0, 160)}`,
      branch,
      wtDir,
      head: commitInfo.head,
      preTag,
      canaryArmed: false,
    };
  }

  const newHead = runGit(mainRoot, ['rev-parse', '--short', 'HEAD']);
  const canary = armCanaryWatchdog({
    branch,
    preTag,
    commitSha: newHead,
    receiptHash,
    slug,
  });

  return {
    mode: 'auto_canary',
    landed: true,
    queuedForMerge: false,
    branch,
    head: newHead,
    preTag,
    canaryArmed: true,
    canary,
  };
}
