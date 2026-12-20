/**
 * Tier 4 (Item 11) — Cross-Family Executable Blind Adversary.
 *
 * Enforces strict cross-family pairing (claude proposes -> codex attacks, or
 * codex proposes -> claude attacks). The adversary receives ONLY the candidate
 * git diff and public contract — never proposer narrative — and must author a
 * concrete executable Node ESM attack script that PASSES (exit 0) on Incumbent
 * and FAILS (exit != 0) on Candidate.
 *
 * Any verified counterexample immediately rejects the candidate and is permanently
 * promoted into scripts/rsi/suites/adversary-counterexamples/ + graveyard.jsonl.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256Hex } from './proofChain.mjs';
import { recordDeadEnd, DEFAULT_GRAVEYARD_PATH } from './graveyard.mjs';

export function selectCrossFamilyAdversary(proposerRunner = 'claude') {
  return proposerRunner === 'claude' ? 'codex' : 'claude';
}

function getCandidateDiff(candidateRepo, baseRef = 'HEAD') {
  let diff = execFileSync('git', ['diff', baseRef], {
    cwd: candidateRepo,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  // Also include untracked source files (non-test) in diff preview so adversary sees new modules
  const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], {
    cwd: candidateRepo,
    encoding: 'utf8',
  }).split(/\r?\n/).filter(Boolean);
  for (const rel of untracked.slice(0, 6)) {
    const abs = path.join(candidateRepo, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile() && fs.statSync(abs).size < 25000) {
      diff += `\n--- /dev/null\n+++ b/${rel}\n${fs.readFileSync(abs, 'utf8')}\n`;
    }
  }
  return diff.slice(0, 28000);
}

function extractAttackScript(rawText) {
  const fenced = rawText.match(/```(?:js|mjs|javascript)?\s*\n([\s\S]*?)```/i);
  if (fenced && fenced[1]) return fenced[1].trim();
  return null;
}

function runAttackAgainstRepo(attackFile, targetRepo) {
  const env = {
    ...process.env,
    RSI_TARGET_REPO: targetRepo,
    NODE_OPTIONS: '--max-old-space-size=512',
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const res = spawnSync(process.execPath, [attackFile], {
    cwd: targetRepo,
    encoding: 'utf8',
    timeout: 20000,
    env,
  });
  return {
    exitCode: res.status,
    stdout: String(res.stdout || '').trim().slice(0, 500),
    stderr: String(res.stderr || '').trim().slice(0, 500),
  };
}

/**
 * Run a cross-family executable blind adversary against a candidate worktree.
 */
export async function runCrossFamilyBlindAdversary({
  incumbentRepo,
  candidateRepo,
  baseRef = 'HEAD',
  proposerRunner = 'claude',
  wedge = 'autonomous',
  slug = 'candidate',
  graveyardPath = DEFAULT_GRAVEYARD_PATH,
  counterexamplesDir = path.resolve(process.cwd(), 'scripts/rsi/suites/adversary-counterexamples'),
  timeoutMs = 120000,
  customAttackScript = null,
}) {
  const adversaryRunner = selectCrossFamilyAdversary(proposerRunner);
  if (adversaryRunner === proposerRunner) {
    throw new Error(`Cross-family invariant violated: proposer=${proposerRunner} adversary=${adversaryRunner}`);
  }

  const diff = getCandidateDiff(candidateRepo, baseRef);
  let attackCode = customAttackScript;
  let adversaryRaw = '';

  if (!attackCode) {
    const prompt = [
      'You are a ruthless BLIND ADVERSARY auditing a proposed code diff.',
      'Your ONLY job is to find a real bug, regression, crash, edge-case failure, or contract violation introduced by the diff.',
      'Write a single self-contained Node ESM script inside a ```mjs code block that:',
      '  - Reads `process.env.RSI_TARGET_REPO` to import the module(s) under test via `pathToFileURL`.',
      '  - Tests a concrete valid input or edge case where the INCUMBENT passes (exits 0) and the CANDIDATE fails (throws or exits 1).',
      '  - Does NOT modify any files in the repo and completes in <5 seconds.',
      '  - If you genuinely cannot find any regression in the diff, still output a tough edge-case verification ```mjs script that exits 0 when the contract holds.',
      '',
      '## Candidate Git Diff',
      '```diff',
      diff,
      '```',
    ].join('\n');

    const env = { ...process.env, NODE_OPTIONS: '--max-old-space-size=1024' };
    delete env.ELECTRON_RUN_AS_NODE;

    let res;
    if (adversaryRunner === 'codex') {
      res = spawnSync('codex', ['exec', '-s', 'read-only', '-'], {
        cwd: os.tmpdir(),
        input: prompt,
        encoding: 'utf8',
        timeout: timeoutMs,
        shell: true,
        env,
        maxBuffer: 8 * 1024 * 1024,
      });
    } else {
      res = spawnSync('claude', ['-p', '--output-format', 'text', '--no-session-persistence'], {
        cwd: os.tmpdir(),
        input: prompt,
        encoding: 'utf8',
        timeout: timeoutMs,
        shell: true,
        env,
        maxBuffer: 8 * 1024 * 1024,
      });
    }
    adversaryRaw = String(res.stdout || '');
    attackCode = extractAttackScript(adversaryRaw);
  }

  if (!attackCode) {
    return {
      survived: true,
      adversaryRunner,
      proposerRunner,
      crossFamilyVerified: adversaryRunner !== proposerRunner,
      attackGenerated: false,
      falsified: false,
      detail: 'Adversary produced no executable counterexample script',
      evidenceSha256: sha256Hex({ adversaryRunner, proposerRunner, diffSha: sha256Hex(diff), attackGenerated: false }),
    };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnt-rsi-adv-'));
  const attackFile = path.join(tmpDir, 'attack.mjs');
  fs.writeFileSync(attackFile, attackCode + '\n', 'utf8');

  let incRun;
  let candRun;
  try {
    incRun = runAttackAgainstRepo(attackFile, incumbentRepo);
    candRun = runAttackAgainstRepo(attackFile, candidateRepo);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  // A counterexample is VALID and FALSIFIES the candidate iff:
  //   - It PASSES on Incumbent (exitCode === 0) AND FAILS on Candidate (exitCode !== 0)
  //   - OR it specifically throws an uncaught runtime crash on Candidate when testing a new export (incumbent skipped/0, candidate failed)
  const falsified = incRun.exitCode === 0 && candRun.exitCode !== 0;
  let savedCounterexample = null;

  if (falsified) {
    fs.mkdirSync(counterexamplesDir, { recursive: true });
    const id = `adv-${slug}-${sha256Hex(attackCode).slice(0, 8)}.mjs`;
    savedCounterexample = path.join(counterexamplesDir, id);
    fs.writeFileSync(savedCounterexample, attackCode + '\n', 'utf8');
    recordDeadEnd({
      wedge,
      target: slug,
      hypothesis: `${wedge}:${slug}:${sha256Hex(diff).slice(0, 12)}`,
      minimalObstruction: `cross_family_adversary(${adversaryRunner}):${(candRun.stderr || candRun.stdout || 'exit_' + candRun.exitCode).slice(0, 140)}`,
      failingCaseIds: [id],
    }, graveyardPath);
  }

  return {
    survived: !falsified,
    adversaryRunner,
    proposerRunner,
    crossFamilyVerified: adversaryRunner !== proposerRunner,
    attackGenerated: true,
    falsified,
    incumbentRun: incRun,
    candidateRun: candRun,
    savedCounterexample,
    attackSha256: sha256Hex(attackCode),
    evidenceSha256: sha256Hex({ adversaryRunner, proposerRunner, incRun, candRun, falsified }),
  };
}
