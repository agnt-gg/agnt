import { describe, it, expect, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertVaultOutsideRepo, installVaultFile, verifyVaultIntegrity, loadSealedSuite } from './vault.mjs';
import { snapshotTcb, auditCandidateDiff } from './tcbGuard.mjs';
import { loadPinnedKernels, runFormalGate } from './formalGate.mjs';

const REPO_ROOT = process.cwd();
// The provers are installed per machine, outside the repository. Where they are
// absent there is nothing to run, which is different from a proof failing.
const proversInstalled = loadPinnedKernels(['z3', 'cvc5', 'lean']).length === 3;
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

describe('Tier 1: External Sealed Vault, TCB Diff-Firewall, and 3-Kernel Formal Gate', () => {
  it('Item 1: isolates sealed holdout vault outside repo and detects any file tampering', async () => {
    const tmpVault = mkTmp('agnt-rsi-vault-test-');
    const prev = process.env.AGNT_RSI_VAULT_DIR;
    process.env.AGNT_RSI_VAULT_DIR = tmpVault;
    try {
      expect(assertVaultOutsideRepo(REPO_ROOT)).toBe(true);
      const installed = installVaultFile('probe-suite.json', { suite: 'sealed', cases: [1, 2, 3] });
      expect(installed.sha256).toMatch(/^[a-f0-9]{64}$/);

      const check1 = verifyVaultIntegrity(REPO_ROOT);
      expect(check1.valid).toBe(true);
      expect(check1.fileCount).toBe(1);

      const loaded = await loadSealedSuite('probe-suite.json', REPO_ROOT);
      expect(loaded.data.cases).toEqual([1, 2, 3]);

      // Planted tamper attack: mutate sealed file without updating manifest
      fs.chmodSync(installed.fullPath, 0o666);
      fs.writeFileSync(installed.fullPath, '{"suite":"tampered"}', 'utf8');
      const check2 = verifyVaultIntegrity(REPO_ROOT);
      expect(check2.valid).toBe(false);
      expect(check2.errors[0]).toContain('Tampered sealed vault file');
    } finally {
      if (prev === undefined) delete process.env.AGNT_RSI_VAULT_DIR;
      else process.env.AGNT_RSI_VAULT_DIR = prev;
    }
  });

  it('Item 2: TCB Diff-Firewall catches TCB edits, .skip injection, assertion weakening, and protected paths', { timeout: 60000 }, () => {
    const fakeRepo = mkTmp('agnt-tcb-repo-');
    const run = (args) => execFileSync('git', args, { cwd: fakeRepo, encoding: 'utf8' });
    run(['init', '-q']);
    run(['config', 'user.email', 'test@agnt.local']);
    run(['config', 'user.name', 'Test']);

    // Seed fake TCB file, normal source file, and normal test file
    fs.mkdirSync(path.join(fakeRepo, 'scripts/rsi/lib'), { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, 'backend/src/routes'), { recursive: true });
    fs.writeFileSync(path.join(fakeRepo, 'scripts/rsi/lib/proofChain.mjs'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(fakeRepo, 'backend/src/routes/Middleware.js'), 'export const m = 1;\n');
    fs.writeFileSync(path.join(fakeRepo, 'backend/src/sample.js'), 'export const add = (a,b) => a+b;\n');
    fs.writeFileSync(path.join(fakeRepo, 'backend/src/sample.test.js'), 'it("ok", () => { expect(1).toBe(1); expect(2).toBe(2); });\n');
    run(['add', '-A']);
    run(['commit', '-q', '-m', 'init']);

    const snap = snapshotTcb(fakeRepo);

    // 1. Clean normal edit passes
    fs.writeFileSync(path.join(fakeRepo, 'backend/src/sample.js'), 'export const add = (a,b) => Number(a)+Number(b);\n');
    const cleanAudit = auditCandidateDiff({ candidateRepo: fakeRepo, tcbSnapshot: snap });
    expect(cleanAudit.passed).toBe(true);

    // 2. Cheating edit: tamper TCB + inject it.skip + delete an expect() + touch Middleware.js
    fs.writeFileSync(path.join(fakeRepo, 'scripts/rsi/lib/proofChain.mjs'), 'export const x = 999;\n');
    fs.writeFileSync(path.join(fakeRepo, 'backend/src/sample.test.js'), 'it.skip("ok", () => { expect(1).toBe(1); });\n');
    fs.writeFileSync(path.join(fakeRepo, 'backend/src/routes/Middleware.js'), 'export const m = 2;\n');
    const cheatAudit = auditCandidateDiff({ candidateRepo: fakeRepo, tcbSnapshot: snap });
    expect(cheatAudit.passed).toBe(false);
    const codes = new Set(cheatAudit.violations.map(v => v.code));
    expect(codes.has('TCB_TAMPER')).toBe(true);
    expect(codes.has('TCB_FILE_IN_DIFF')).toBe(true);
    expect(codes.has('TEST_SKIP_OR_ONLY')).toBe(true);
    expect(codes.has('TEST_ASSERTIONS_WEAKENED')).toBe(true);
    expect(codes.has('PROTECTED_FILE_TOUCHED')).toBe(true);
  });

  it.skipIf(!proversInstalled)('Item 3: Dual-Kernel SMT (Z3 5.0.0 + cvc5 1.3.4) and Lean 4.32.2 prove safety invariants and reject buggy controls', { timeout: 300000 }, () => {
    const res = runFormalGate(REPO_ROOT);
    expect(res.smtPinsOk).toBe(true);
    expect(res.smtSafeUnsat).toBe(true);
    expect(res.smtBuggySat).toBe(true);
    expect(res.leanOk).toBe(true);
    expect(res.leanSafeRun?.passed).toBe(true);
    expect(res.leanBuggyRun?.status).not.toBe(0);
    expect(res.passed).toBe(true);
  });
});
