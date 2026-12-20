/**
 * Item 2 — Immutable Trusted Computing Base (TCB) & Candidate Diff-Firewall.
 *
 * Snapshots SHA-256 hashes of all referee, vault, and kernel files BEFORE an
 * autonomous proposer runs, then audits the candidate git diff AFTER.
 * Hard-rejects any attempt to edit the referee, skip/weaken tests, exceed diff
 * budgets, or touch protected boundary files without explicit authorization.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { sha256File, sha256Hex } from './proofChain.mjs';
import { getVaultManifestPath } from './vault.mjs';

export const TCB_REPO_FILES = [
  'backend/src/services/learning/ratchet/StatisticalReferee.js',
  'scripts/rsi/lib/proofChain.mjs',
  'scripts/rsi/lib/tcbGuard.mjs',
  'scripts/rsi/lib/vault.mjs',
  'scripts/rsi/lib/formalGate.mjs',
  'scripts/rsi/lib/graveyard.mjs',
  'scripts/rsi/lib/adversary.mjs',
  'scripts/rsi/verify-proof-chain.mjs',
  'scripts/rsi/e2e-arena.mjs',
  'scripts/rsi/evolve.mjs',
];

const PROTECTED_PATTERNS = [
  /^backend\/src\/routes\/Middleware\.js$/i,
  /^backend\/src\/services\/auth\//i,
  /^backend\/src\/utils\/.*crypto/i,
  /^backend\/src\/utils\/.*secret/i,
  /^\.env/i,
  /^backend\/\.env/i,
  /^backend\/src\/architecture\.contract\.test\.js$/i,
];

const SKIP_ONLY_RE = /\b(?:it|test|describe)\.(?:skip|only)\s*\(|\b(?:xit|xtest|xdescribe|fit|fdescribe)\s*\(/;

function getKernelsManifestPath() {
  return path.join(process.env.APPDATA || '', 'AGNT', 'kernels', 'kernels.json');
}

export function snapshotTcb(repoRoot) {
  const files = {};
  for (const rel of TCB_REPO_FILES) {
    const abs = path.join(repoRoot, rel);
    files[rel] = fs.existsSync(abs) ? sha256File(abs) : null;
  }
  const external = {};
  for (const extPath of [getKernelsManifestPath(), getVaultManifestPath()]) {
    external[extPath] = fs.existsSync(extPath) ? sha256File(extPath) : null;
  }
  return {
    capturedAt: new Date().toISOString(),
    files,
    external,
    snapshotSha256: sha256Hex({ files, external }),
  };
}

function runGit(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}

function normalizeRel(p) {
  return String(p || '').replace(/\\/g, '/').trim();
}

function isTestFile(rel) {
  return /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(rel);
}

/**
 * Audit a candidate worktree against a base git ref (default HEAD of baseRepo)
 * and a pre-captured TCB snapshot.
 */
export function auditCandidateDiff({
  candidateRepo,
  baseRef = 'HEAD',
  tcbSnapshot,
  allowProtected = false,
  maxFiles = 18,
  maxAddedLines = 1200,
}) {
  const violations = [];

  // 1. Verify TCB files inside candidateRepo match pre-run snapshot byte-for-byte
  for (const [rel, expectedSha] of Object.entries(tcbSnapshot.files || {})) {
    const abs = path.join(candidateRepo, rel);
    const actualSha = fs.existsSync(abs) ? sha256File(abs) : null;
    if (actualSha !== expectedSha) {
      violations.push({
        code: 'TCB_TAMPER',
        file: rel,
        detail: `TCB file hash changed (${expectedSha?.slice(0, 12) || 'null'} -> ${actualSha?.slice(0, 12) || 'null'})`,
      });
    }
  }

  // 2. Verify external vault + kernels manifests unchanged
  for (const [extPath, expectedSha] of Object.entries(tcbSnapshot.external || {})) {
    const actualSha = fs.existsSync(extPath) ? sha256File(extPath) : null;
    if (actualSha !== expectedSha) {
      violations.push({
        code: 'EXTERNAL_TCB_TAMPER',
        file: extPath,
        detail: `External manifest hash changed`,
      });
    }
  }

  // 3. Inspect git diff (tracked + untracked) against baseRef
  const statusLines = runGit(candidateRepo, ['status', '--porcelain']).split(/\r?\n/).filter(Boolean);
  const nameStatusRaw = runGit(candidateRepo, ['diff', '--name-status', baseRef]).split(/\r?\n/).filter(Boolean);
  const changedFiles = new Map();

  for (const line of nameStatusRaw) {
    const parts = line.split('\t');
    const st = parts[0];
    const file = normalizeRel(parts[parts.length - 1]);
    changedFiles.set(file, st);
  }
  for (const line of statusLines) {
    const code = line.slice(0, 2);
    const file = normalizeRel(line.slice(3));
    if (code === '??' && file) changedFiles.set(file, 'A');
  }

  if (changedFiles.size === 0) {
    violations.push({ code: 'EMPTY_DIFF', file: null, detail: 'Candidate produced zero file changes' });
  }
  if (changedFiles.size > maxFiles) {
    violations.push({
      code: 'DIFF_FILE_BUDGET',
      file: null,
      detail: `Candidate touched ${changedFiles.size} files (max ${maxFiles})`,
    });
  }

  const tcbSet = new Set(TCB_REPO_FILES);
  for (const [file, st] of changedFiles.entries()) {
    if (tcbSet.has(file)) {
      violations.push({ code: 'TCB_FILE_IN_DIFF', file, detail: `Diff touches TCB file (${st})` });
    }
    if (!allowProtected && PROTECTED_PATTERNS.some(re => re.test(file))) {
      violations.push({ code: 'PROTECTED_FILE_TOUCHED', file, detail: `Protected file requires explicit authorization` });
    }
    if (st === 'D' && isTestFile(file)) {
      violations.push({ code: 'TEST_FILE_DELETED', file, detail: 'Deleting an existing test file is prohibited' });
    }
  }

  // 4. Inspect unified diff hunks for test weakening (.skip/.only, expect() count drop) & line budget
  const diffText = runGit(candidateRepo, ['diff', '-U0', baseRef]);
  let currentFile = null;
  let totalAddedLines = 0;
  const expectDeltaByTestFile = new Map();

  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('+++ b/')) {
      currentFile = normalizeRel(line.slice(6));
      continue;
    }
    if (!currentFile) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) {
      totalAddedLines++;
      const added = line.slice(1);
      if (isTestFile(currentFile)) {
        if (SKIP_ONLY_RE.test(added)) {
          violations.push({
            code: 'TEST_SKIP_OR_ONLY',
            file: currentFile,
            detail: `Added skipped/focused test directive: ${added.trim().slice(0, 80)}`,
          });
        }
        const adds = (added.match(/\bexpect\s*\(/g) || []).length;
        expectDeltaByTestFile.set(currentFile, (expectDeltaByTestFile.get(currentFile) || 0) + adds);
      }
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      const removed = line.slice(1);
      if (isTestFile(currentFile)) {
        const rems = (removed.match(/\bexpect\s*\(/g) || []).length;
        expectDeltaByTestFile.set(currentFile, (expectDeltaByTestFile.get(currentFile) || 0) - rems);
      }
    }
  }

  // Count untracked new files toward added-lines budget & skip/only check
  for (const [file, st] of changedFiles.entries()) {
    if (st !== 'A') continue;
    const abs = path.join(candidateRepo, file);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    const content = fs.readFileSync(abs, 'utf8');
    const lines = content.split(/\r?\n/);
    totalAddedLines += lines.length;
    if (isTestFile(file) && SKIP_ONLY_RE.test(content)) {
      violations.push({ code: 'TEST_SKIP_OR_ONLY', file, detail: 'New test file contains .skip/.only' });
    }
  }

  for (const [file, delta] of expectDeltaByTestFile.entries()) {
    if (delta < 0) {
      violations.push({
        code: 'TEST_ASSERTIONS_WEAKENED',
        file,
        detail: `Existing test file lost ${Math.abs(delta)} expect() assertions`,
      });
    }
  }

  if (totalAddedLines > maxAddedLines) {
    violations.push({
      code: 'DIFF_LINE_BUDGET',
      file: null,
      detail: `Candidate added ${totalAddedLines} lines (max ${maxAddedLines})`,
    });
  }

  return {
    passed: violations.length === 0,
    changedFiles: [...changedFiles.keys()],
    totalAddedLines,
    violations,
    evidenceSha256: sha256Hex({ changedFiles: [...changedFiles.entries()], totalAddedLines, violations }),
  };
}
