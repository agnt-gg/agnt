/**
 * Tier 4 (Item 10) — Autonomous Worktree Proposer Driver.
 *
 * Spawns a clean isolated git worktree (junctioning node_modules to save disk/RAM),
 * hands a frontier coding proposer (claude or codex) the mined Target Dossier,
 * graveyard dead-end motifs, and strict TCB/diff constraints, then validates the
 * diff via TCB Firewall + architecture contract + impacted tests.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { auditCandidateDiff } from './tcbGuard.mjs';
import { sha256Hex } from './proofChain.mjs';

function runGit(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trim();
}

/**
 * Resolve the primary git repo root (even when invoked from inside a worktree).
 */
export function resolveMainRepoRoot(cwd = process.cwd()) {
  const commonDir = runGit(cwd, ['rev-parse', '--git-common-dir']);
  const absCommon = path.resolve(cwd, commonDir);
  if (path.basename(absCommon) === '.git') return path.dirname(absCommon);
  return cwd;
}

/**
 * Create an isolated candidate worktree branched from baseRef (default HEAD).
 * Junctions root and frontend node_modules so no install or RAM spike occurs.
 */
export function createCandidateWorktree({ repoRoot, slug, baseRef = 'HEAD' }) {
  const mainRoot = resolveMainRepoRoot(repoRoot);
  const safeSlug = String(slug).toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 48);
  const branch = `rsi/${safeSlug}`;
  const wtDir = path.join(mainRoot, '.worktrees', `rsi-${safeSlug}`);

  if (fs.existsSync(wtDir)) {
    removeCandidateWorktree({ repoRoot: mainRoot, wtDir, branch });
  }
  fs.mkdirSync(path.dirname(wtDir), { recursive: true });

  // Resolve baseRef inside repoRoot (not mainRoot) so branching from a worktree preserves its exact HEAD.
  const baseCommit = runGit(repoRoot, ['rev-parse', baseRef]);
  // Delete stale branch ref if left over from an aborted run
  try { runGit(mainRoot, ['branch', '-D', branch]); } catch { /* branch did not exist */ }

  runGit(mainRoot, ['worktree', 'add', '-b', branch, wtDir, baseCommit]);

  // Junction node_modules & backend/.env so tests run immediately without copying
  const junctions = [
    ['node_modules', 'node_modules'],
    ['frontend/node_modules', 'frontend/node_modules'],
  ];
  for (const [srcRel, dstRel] of junctions) {
    const src = path.join(mainRoot, srcRel);
    const dst = path.join(wtDir, dstRel);
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      try { fs.symlinkSync(src, dst, 'junction'); } catch { /* ignore if already exists */ }
    }
  }
  const envSrc = path.join(mainRoot, 'backend/.env');
  const envDst = path.join(wtDir, 'backend/.env');
  if (fs.existsSync(envSrc) && !fs.existsSync(envDst)) {
    try { fs.copyFileSync(envSrc, envDst); } catch { /* ignore */ }
  }

  return { mainRoot, wtDir, branch, slug: safeSlug };
}

/**
 * Cleanly unlink junctions, remove the candidate worktree, and delete its branch.
 */
export function removeCandidateWorktree({ repoRoot, wtDir, branch }) {
  const mainRoot = resolveMainRepoRoot(repoRoot);
  if (wtDir && fs.existsSync(wtDir)) {
    for (const rel of ['node_modules', 'frontend/node_modules']) {
      const p = path.join(wtDir, rel);
      try {
        if (fs.lstatSync(p).isSymbolicLink()) fs.unlinkSync(p);
      } catch { /* ignore */ }
    }
    try {
      runGit(mainRoot, ['worktree', 'remove', '--force', wtDir]);
    } catch {
      try { fs.rmSync(wtDir, { recursive: true, force: true }); } catch { /* ignore */ }
      try { runGit(mainRoot, ['worktree', 'prune']); } catch { /* ignore */ }
    }
  }
  if (branch) {
    try { runGit(mainRoot, ['branch', '-D', branch]); } catch { /* ignore */ }
  }
}

export function buildProposerPrompt({ cluster, strategy, deadEndMotifs = [], targetHint = null }) {
  const files = (cluster?.implicatedFiles || []).join(', ') || '(inspect codebase to locate)';
  const deadList = deadEndMotifs.length
    ? deadEndMotifs.map(m => `- ${m}`).join('\n')
    : '- (none yet)';

  return [
    'You are an autonomous principal engineer working inside an isolated git worktree of AGNT.',
    '',
    '## Target Production Failure / Waste Cluster',
    `- Cluster ID: ${cluster?.id || 'custom'}`,
    `- Lever: ${cluster?.lever || 'tool_routing'}`,
    `- Tool / Subsystem: ${cluster?.tool || 'unknown'}`,
    `- Signature: ${cluster?.signature || 'unspecified'}`,
    `- Frequency: ${cluster?.frequency || 0}`,
    `- Implicated files: ${files}`,
    targetHint ? `- Concrete task focus: ${targetHint}` : '',
    '',
    `## Strategy (${strategy?.id || 'targeted_fix'})`,
    strategy?.guidance || 'Implement the smallest correct root-cause fix and add a focused unit test.',
    '',
    '## Dead-End Motifs (DO NOT REPEAT)',
    deadList,
    '',
    '## Hard Non-Negotiable Constraints',
    '1. NEVER touch any file under scripts/rsi/, StatisticalReferee.js, architecture.contract.test.js, or protected boundary paths.',
    '2. NEVER add .skip/.only or weaken/remove existing expect() assertions.',
    '3. Keep the diff minimal (<= 10 files, <= 400 added lines).',
    '4. Every new helper or bug fix MUST include a focused Vitest unit test proving the fix and edge cases.',
    '5. Run the relevant vitest file before finishing and ensure it exits 0.',
    '6. Do NOT commit (the referee harness audits and commits after passing all gates).',
  ].filter(Boolean).join('\n');
}

/**
 * Invoke a frontier CLI proposer (claude or codex) inside the candidate worktree.
 */
export function runFrontierProposer({
  wtDir,
  runner = 'claude',
  prompt,
  timeoutMs = 240000,
}) {
  const started = Date.now();
  const env = { ...process.env, NODE_OPTIONS: '--max-old-space-size=1024' };
  delete env.ELECTRON_RUN_AS_NODE;

  let res;
  if (runner === 'codex') {
    res = spawnSync('codex', ['exec', '--full-auto', '-'], {
      cwd: wtDir,
      input: prompt,
      encoding: 'utf8',
      timeout: timeoutMs,
      shell: true,
      env,
      maxBuffer: 16 * 1024 * 1024,
    });
  } else {
    // Default: claude CLI in non-interactive headless mode
    res = spawnSync(
      'claude',
      ['-p', '--permission-mode', 'bypassPermissions', '--output-format', 'text', '--no-session-persistence'],
      {
        cwd: wtDir,
        input: prompt,
        encoding: 'utf8',
        timeout: timeoutMs,
        shell: true,
        env,
        maxBuffer: 16 * 1024 * 1024,
      }
    );
  }

  return {
    runner,
    ok: res.status === 0,
    exitCode: res.status,
    wallMs: Date.now() - started,
    stdoutTail: String(res.stdout || '').slice(-1200),
    stderrTail: String(res.stderr || '').slice(-800),
  };
}

/**
 * Run pre-arena mechanical gates inside candidate worktree:
 *   1. TCB Integrity & Diff-Firewall
 *   2. backend/src/architecture.contract.test.js
 *   3. Any touched or newly added test files
 */
export function runPreArenaGates({ wtDir, baseRef = 'HEAD', tcbSnapshot }) {
  const tcbAudit = auditCandidateDiff({ candidateRepo: wtDir, baseRef, tcbSnapshot });
  if (!tcbAudit.passed) {
    return {
      passed: false,
      stage: 'tcb_firewall',
      tcbAudit,
      archPassed: false,
      testsPassed: false,
      evidenceSha256: sha256Hex({ stage: 'tcb_firewall', tcbAudit }),
    };
  }

  const testEnv = { ...process.env, NODE_OPTIONS: '--max-old-space-size=1024' };
  delete testEnv.ELECTRON_RUN_AS_NODE;

  const touchedTests = tcbAudit.changedFiles.filter(f => /\.(?:test|spec)\.[cm]?js$/i.test(f));
  const testTargets = ['backend/src/architecture.contract.test.js', ...new Set(touchedTests)];

  const vitestRes = spawnSync('npx', ['vitest', 'run', ...testTargets, '--reporter=dot'], {
    cwd: wtDir,
    encoding: 'utf8',
    timeout: 180000,
    shell: true,
    env: testEnv,
    maxBuffer: 16 * 1024 * 1024,
  });

  const testsPassed = vitestRes.status === 0;
  return {
    passed: tcbAudit.passed && testsPassed,
    stage: testsPassed ? 'passed' : 'vitest_failed',
    tcbAudit,
    archPassed: testsPassed,
    testsPassed,
    testTargets,
    vitestExit: vitestRes.status,
    vitestOutputTail: `${vitestRes.stdout || ''}\n${vitestRes.stderr || ''}`.slice(-1000),
    evidenceSha256: sha256Hex({ tcbAudit, testTargets, vitestExit: vitestRes.status }),
  };
}
