import { describe, it, expect, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setupTaskWorkspace, gradeTaskDeterministically } from './e2eGraders.mjs';
import { syncOreToFixtures, promoteSolvedFixture } from './oreToFixture.mjs';
import { planNextCycle, recordLineageNode } from './lineage.mjs';
import { runCrossFamilyBlindAdversary, selectCrossFamilyAdversary } from './llmAdversary.mjs';
import { evaluateCanaryBounds } from '../canary-watch.mjs';
import { loadRsiConfig, saveRsiConfig } from './landing.mjs';
import { installVaultFile, verifyVaultIntegrity, assertVaultOutsideRepo } from './vault.mjs';

const tmpDirs = [];
function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('Tiers 2-5: Deterministic Graders, Ore Fixtures, Lineage Plateau, Cross-Family Adversary, Canary', () => {
  it('Item 4: external sealed holdout vault is verified outside repo and detects tampering', () => {
    const vaultDir = mkTmp('agnt-vault-');
    const prev = process.env.AGNT_RSI_VAULT_DIR;
    process.env.AGNT_RSI_VAULT_DIR = vaultDir;
    try {
      const installed = installVaultFile('e2e-holdout-suite.json', { suiteVersion: 1, tasks: [{ id: 't1' }] });
      const check = verifyVaultIntegrity(process.cwd());
      expect(check.valid).toBe(true);
      expect(check.verified.some(v => v.relName === 'e2e-holdout-suite.json')).toBe(true);

      try { fs.chmodSync(installed.fullPath, 0o666); } catch { /* ignore */ }
      fs.writeFileSync(installed.fullPath, '{"tampered":true}\n', 'utf8');
      const tampered = verifyVaultIntegrity(process.cwd());
      expect(tampered.valid).toBe(false);
      expect(tampered.errors.length).toBeGreaterThan(0);

      process.env.AGNT_RSI_VAULT_DIR = path.join(process.cwd(), 'scripts', 'rsi', 'bad-vault');
      expect(() => assertVaultOutsideRepo(process.cwd())).toThrow(/outside repo/i);
    } finally {
      if (prev === undefined) delete process.env.AGNT_RSI_VAULT_DIR;
      else process.env.AGNT_RSI_VAULT_DIR = prev;
    }
  });

  it('Item 4/6: deterministic executable graders verify real node scripts & file state without LLM judge', () => {
    const ws = mkTmp('agnt-grader-ws-');
    setupTaskWorkspace(ws, { 'calc.mjs': 'export const mul = (a, b) => a * b;\n' });
    const passGrade = gradeTaskDeterministically({
      assertions: [
        { type: 'file_exists', path: 'calc.mjs' },
        { type: 'node_eval_passes', script: '_check.mjs', code: 'import { mul } from "./calc.mjs"; if (mul(6,7)!==42) process.exit(1); console.log("OK");', expectStdout: 'OK' },
      ],
    }, { workspaceDir: ws });
    expect(passGrade.passed).toBe(true);
    expect(passGrade.score).toBe(1);

    // Planted bug fails deterministically
    fs.writeFileSync(path.join(ws, 'calc.mjs'), 'export const mul = (a, b) => a + b;\n', 'utf8');
    const failGrade = gradeTaskDeterministically({
      assertions: [
        { type: 'node_eval_passes', script: '_check.mjs', code: 'import { mul } from "./calc.mjs"; if (mul(6,7)!==42) process.exit(1); console.log("OK");', expectStdout: 'OK' },
      ],
    }, { workspaceDir: ws });
    expect(failGrade.passed).toBe(false);
  });

  it('Item 8 & 9: synthesizes ore regression fixtures, promotes solved ones, and escalates lineage to 3-way tournament on plateau', () => {
    const dir = mkTmp('agnt-lineage-');
    const regFile = path.join(dir, 'mined-regressions.json');
    const lineageFile = path.join(dir, 'lineage.json');
    const graveyardFile = path.join(dir, 'graveyard.jsonl');

    const sync = syncOreToFixtures({
      clusters: [
        { id: 'ore-1', lever: 'windows_shell', tool: 'execute_shell_command', signature: 'heredoc trap', frequency: 42 },
      ],
    }, regFile);
    expect(sync.addedCount).toBe(1);

    const promo = promoteSolvedFixture('ore-1', 'abc123def456', regFile);
    expect(promo.promoted).toBe(1);

    // Initially single candidate
    const plan0 = planNextCycle({ lever: 'windows_shell', lineagePath: lineageFile, graveyardPath: graveyardFile });
    expect(plan0.mode).toBe('single');
    expect(plan0.candidateCount).toBe(1);

    // Two consecutive rejections trigger 3-way plateau tournament escalation
    recordLineageNode({ lever: 'windows_shell', slug: 'fail-1', verdict: 'REJECTED', reason: 'guard' }, lineageFile);
    recordLineageNode({ lever: 'windows_shell', slug: 'fail-2', verdict: 'REJECTED', reason: 'adversary' }, lineageFile);
    const plan2 = planNextCycle({ lever: 'windows_shell', lineagePath: lineageFile, graveyardPath: graveyardFile });
    expect(plan2.mode).toBe('tournament');
    expect(plan2.candidateCount).toBe(3);

    // A KEPT win resets consecutive failures and sets elite
    recordLineageNode({ lever: 'windows_shell', slug: 'win-1', verdict: 'KEPT', holdoutDelta: 0.45, receiptHash: 'hash1' }, lineageFile);
    const plan3 = planNextCycle({ lever: 'windows_shell', lineagePath: lineageFile, graveyardPath: graveyardFile });
    expect(plan3.mode).toBe('single');
    expect(plan3.consecutiveFailures).toBe(0);
  });

  it('Item 11: cross-family executable blind adversary enforces cross-family pairing, catches planted bug, and logs counterexample', async () => {
    expect(selectCrossFamilyAdversary('claude')).toBe('codex');
    expect(selectCrossFamilyAdversary('codex')).toBe('claude');

    const incRepo = mkTmp('agnt-adv-inc-');
    const candRepo = mkTmp('agnt-adv-cand-');
    const graveyardFile = path.join(mkTmp('agnt-adv-gy-'), 'graveyard.jsonl');
    const ceDir = mkTmp('agnt-adv-ce-');

    const initGit = (dir, code) => {
      fs.writeFileSync(path.join(dir, 'mod.mjs'), code, 'utf8');
      execFileSync('git', ['init', '-q'], { cwd: dir });
      execFileSync('git', ['config', 'user.email', 't@t.local'], { cwd: dir });
      execFileSync('git', ['config', 'user.name', 'T'], { cwd: dir });
      execFileSync('git', ['add', '-A'], { cwd: dir });
      execFileSync('git', ['commit', '-q', '-m', 'base'], { cwd: dir });
    };

    initGit(incRepo, 'export const divide = (a, b) => (b === 0 ? null : a / b);\n');
    initGit(candRepo, 'export const divide = (a, b) => (b === 0 ? null : a / b);\n');
    // Plant a regression in candidate working tree
    fs.writeFileSync(path.join(candRepo, 'mod.mjs'), 'export const divide = (a, b) => { if (b === 0) throw new Error("boom"); return a / b; };\n', 'utf8');

    const attackScript = [
      'import path from "node:path";',
      'import { pathToFileURL } from "node:url";',
      'const mod = await import(pathToFileURL(path.join(process.env.RSI_TARGET_REPO, "mod.mjs")).href);',
      'if (mod.divide(10, 0) !== null) process.exit(1);',
    ].join('\n');

    const caught = await runCrossFamilyBlindAdversary({
      incumbentRepo: incRepo,
      candidateRepo: candRepo,
      proposerRunner: 'claude',
      wedge: 'test',
      slug: 'planted-bug',
      graveyardPath: graveyardFile,
      counterexamplesDir: ceDir,
      customAttackScript: attackScript,
    });

    expect(caught.crossFamilyVerified).toBe(true);
    expect(caught.adversaryRunner).toBe('codex');
    expect(caught.falsified).toBe(true);
    expect(caught.survived).toBe(false);
    expect(fs.existsSync(caught.savedCounterexample)).toBe(true);
    expect(fs.existsSync(graveyardFile)).toBe(true);
  });

  it('Item 14 & 15: canary bounds detect production degradation and config persists Mode A/B cleanly', () => {
    const base = { toolCount: 200, llmCount: 200, toolErrorRate: 0.04, llmErrorRate: 0.02, cacheReadRatio: 0.78, p95DurationMs: 2000 };
    const good = { toolCount: 80, llmCount: 80, toolErrorRate: 0.03, llmErrorRate: 0.02, cacheReadRatio: 0.81, p95DurationMs: 1900 };
    const bad = { toolCount: 80, llmCount: 80, toolErrorRate: 0.18, llmErrorRate: 0.02, cacheReadRatio: 0.50, p95DurationMs: 6500 };

    expect(evaluateCanaryBounds(base, good).healthy).toBe(true);
    const badRes = evaluateCanaryBounds(base, bad);
    expect(badRes.healthy).toBe(false);
    expect(badRes.regressions.length).toBe(3);

    const cfgPath = path.join(mkTmp('agnt-cfg-'), 'rsi-config.json');
    expect(loadRsiConfig(cfgPath).landingMode).toBe('supervised');
    const saved = saveRsiConfig({ landingMode: 'auto_canary' }, cfgPath);
    expect(saved.landingMode).toBe('auto_canary');
  });
});
