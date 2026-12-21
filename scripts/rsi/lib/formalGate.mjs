/**
 * Item 3 — Unified Multi-Kernel Formal Gate (Z3 5.0.0 + cvc5 1.3.4 + Lean 4.32.2).
 *
 * Verifies pinned kernel binary SHA-256 hashes from %APPDATA%/AGNT/kernels/kernels.json,
 * proves SMT-LIB2 safety theorems on BOTH independent SMT kernels (plus SAT anti-vacuity
 * on planted buggy controls), and typechecks Lean 4.32.2 theorems with zero sorry/axioms
 * (plus kernel rejection anti-vacuity on the planted false control).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { sha256File, sha256Hex } from './proofChain.mjs';

const KERNELS_JSON = path.join(process.env.APPDATA || '', 'AGNT', 'kernels', 'kernels.json');
const LEAN_TIMEOUT_MS = 120000;

export function loadPinnedKernels(wanted = ['z3', 'cvc5', 'lean']) {
  if (!fs.existsSync(KERNELS_JSON)) return [];
  const manifest = JSON.parse(fs.readFileSync(KERNELS_JSON, 'utf8'));
  const found = [];
  for (const name of wanted) {
    const entry = (manifest.kernels || []).find(k => k.name === name);
    if (!entry || !fs.existsSync(entry.path)) continue;
    const actualSha256 = sha256File(entry.path);
    found.push({
      name: entry.name,
      version: entry.version,
      path: entry.path,
      pinnedSha256: entry.sha256,
      actualSha256,
      pinVerified: actualSha256 === entry.sha256,
    });
  }
  return found;
}

function runSmt(kernel, smtFile) {
  const args = kernel.name === 'cvc5' ? ['--lang=smt2', smtFile] : [smtFile];
  const res = spawnSync(kernel.path, args, { encoding: 'utf8', timeout: 20000 });
  const firstLine = String(res.stdout || '').trim().split(/\r?\n/)[0]?.trim() || '';
  return {
    kernel: `${kernel.name}@${kernel.version}`,
    pinVerified: kernel.pinVerified,
    status: res.status,
    result: firstLine,
    stderr: String(res.stderr || '').trim().slice(0, 200),
  };
}

function stripLeanComments(src) {
  return src.replace(/\/-[\s\S]*?-\//g, '').replace(/--.*$/gm, '');
}

function runLean(kernel, leanFile) {
  const content = stripLeanComments(fs.readFileSync(leanFile, 'utf8'));
  const hasForbiddenAxiomOrSorry = /\b(sorry|admit|axiom)\b/.test(content);
  // A cold toolchain start can take most of a minute before the typecheck itself begins.
  const res = spawnSync(kernel.path, [leanFile], { encoding: 'utf8', timeout: LEAN_TIMEOUT_MS });
  return {
    kernel: `${kernel.name}@${kernel.version}`,
    pinVerified: kernel.pinVerified,
    status: res.status,
    hasForbiddenAxiomOrSorry,
    passed: res.status === 0 && !hasForbiddenAxiomOrSorry && kernel.pinVerified,
    stderr: String(res.stderr || res.stdout || '').trim().slice(0, 240),
  };
}

/**
 * Run all formal proofs + planted negative controls in a repository.
 */
export function runFormalGate(repoRoot) {
  const formalDir = path.join(repoRoot, 'scripts', 'rsi', 'formal');
  const smtSafe = path.join(formalDir, 'turn_lifecycle_and_prefix.smt2');
  const smtBuggy = path.join(formalDir, 'turn_lifecycle_buggy_control.smt2');
  const leanSafe = path.join(formalDir, 'RatchetInvariants.lean');
  const leanBuggy = path.join(formalDir, 'RatchetInvariants_buggy_control.lean');

  const kernels = loadPinnedKernels(['z3', 'cvc5', 'lean']);
  const smtKernels = kernels.filter(k => k.name === 'z3' || k.name === 'cvc5');
  const leanKernel = kernels.find(k => k.name === 'lean');

  const smtPinsOk = smtKernels.length === 2 && smtKernels.every(k => k.pinVerified);
  const smtSafeRuns = smtKernels.map(k => runSmt(k, smtSafe));
  const smtBuggyRuns = smtKernels.map(k => runSmt(k, smtBuggy));
  const smtSafeUnsat = smtPinsOk && fs.existsSync(smtSafe) && smtSafeRuns.every(r => r.result === 'unsat' && r.status === 0);
  const smtBuggySat = smtPinsOk && fs.existsSync(smtBuggy) && smtBuggyRuns.every(r => r.result === 'sat' && r.status === 0);

  const leanSafeRun = leanKernel && fs.existsSync(leanSafe) ? runLean(leanKernel, leanSafe) : null;
  const leanBuggyRun = leanKernel && fs.existsSync(leanBuggy) ? runLean(leanKernel, leanBuggy) : null;
  const leanOk = Boolean(leanSafeRun?.passed && leanBuggyRun && leanBuggyRun.status !== 0);

  const passed = smtSafeUnsat && smtBuggySat && leanOk;
  return {
    passed,
    smtPinsOk,
    smtSafeUnsat,
    smtBuggySat,
    smtSafeRuns,
    smtBuggyRuns,
    leanOk,
    leanSafeRun,
    leanBuggyRun,
    evidenceSha256: sha256Hex({
      smtSafeRuns,
      smtBuggyRuns,
      leanSafeRun,
      leanBuggyRun,
      files: [smtSafe, smtBuggy, leanSafe, leanBuggy].filter(fs.existsSync).map(sha256File),
    }),
  };
}
