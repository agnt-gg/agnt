import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { execFile } from '../security/toolProcess.js';
import { reconcile } from '../../utils/lineEndings.js';
import { learningError } from './learningContract.js';

const execFileAsync = promisify(execFile);

const ALLOWED_PREFIXES = ['backend/src/', 'frontend/src/', 'tests/'];
const BLOCKED_SEGMENTS = ['.env', '.git', 'node_modules', 'Middleware.js', 'server.js', 'auth/', 'security/', 'authorization/'];

function sha256(text) {
  return createHash('sha256').update(String(text)).digest('hex');
}

export function normalizePatchPath(relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) return null;
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized) || normalized.includes('..')) return null;
  if (!ALLOWED_PREFIXES.some(prefix => normalized.startsWith(prefix))) return null;
  if (BLOCKED_SEGMENTS.some(seg => normalized.includes(seg))) return null;
  if (/\.(db|sqlite|sqlite3|key|pem|pfx)$/i.test(normalized)) return null;
  return normalized;
}

function resolveInsideRoot(rootDir, relPath) {
  const safeRel = normalizePatchPath(relPath);
  if (!safeRel) throw learningError('invalid_patch_path');
  const rootAbs = path.resolve(rootDir);
  const fullAbs = path.resolve(rootAbs, safeRel);
  if (!fullAbs.startsWith(rootAbs + path.sep) && fullAbs !== rootAbs) {
    throw learningError('invalid_patch_path');
  }
  return { safeRel, fullAbs };
}

function applyFileChangesInDir(rootDir, { edits = [], generatedFiles = [] }) {
  const snapshots = [];
  const stagedWrites = [];

  for (const edit of edits) {
    const { safeRel, fullAbs } = resolveInsideRoot(rootDir, edit.path);
    if (!fs.existsSync(fullAbs)) throw learningError('patch_target_missing');
    const before = fs.readFileSync(fullAbs, 'utf8');
    if (typeof edit.search !== 'string' || !edit.search || typeof edit.replace !== 'string') {
      throw learningError('invalid_patch_edit');
    }
    const firstIdx = before.indexOf(edit.search);
    if (firstIdx === -1) throw learningError('patch_mismatch', 409);
    if (before.indexOf(edit.search, firstIdx + 1) !== -1) throw learningError('patch_ambiguous', 409);
    const after = before.slice(0, firstIdx) + edit.replace + before.slice(firstIdx + edit.search.length);
    snapshots.push({ path: safeRel, existed: true, content: before, sha256: sha256(before) });
    stagedWrites.push({ fullAbs, content: reconcile(before, after).content });
  }

  for (const file of generatedFiles) {
    const { safeRel, fullAbs } = resolveInsideRoot(rootDir, file.path);
    if (typeof file.content !== 'string') throw learningError('invalid_patch_file');
    const existed = fs.existsSync(fullAbs);
    const before = existed ? fs.readFileSync(fullAbs, 'utf8') : null;
    snapshots.push({ path: safeRel, existed, content: before, sha256: existed ? sha256(before) : null });
    stagedWrites.push({ fullAbs, content: reconcile(before, file.content).content });
  }

  for (const item of stagedWrites) {
    fs.mkdirSync(path.dirname(item.fullAbs), { recursive: true });
    fs.writeFileSync(item.fullAbs, item.content, 'utf8');
  }

  return snapshots;
}

/**
 * Applies validated file edits or generated test files to repoRoot and returns
 * byte-exact pre-change snapshots for guaranteed rollback.
 */
export function applyRepoPatch(repoRoot, patchSpec) {
  if (!repoRoot || !fs.existsSync(repoRoot)) throw learningError('repo_unavailable', 409);
  const edits = Array.isArray(patchSpec?.edits) ? patchSpec.edits : [];
  const generatedFiles = Array.isArray(patchSpec?.generatedFiles) ? patchSpec.generatedFiles : [];
  if (!edits.length && !generatedFiles.length) throw learningError('empty_patch');
  const snapshots = applyFileChangesInDir(repoRoot, { edits, generatedFiles });
  return {
    appliedAt: Date.now(),
    repoRoot: path.resolve(repoRoot),
    filesChanged: snapshots.map(s => s.path),
    snapshots,
  };
}

/**
 * Restores exact pre-change file state and verifies restored hashes match.
 */
export function revertRepoPatch(receipt) {
  if (!receipt || !receipt.repoRoot || !Array.isArray(receipt.snapshots)) {
    throw learningError('invalid_rollback_receipt');
  }
  const rootAbs = path.resolve(receipt.repoRoot);
  for (const snap of [...receipt.snapshots].reverse()) {
    const { fullAbs } = resolveInsideRoot(rootAbs, snap.path);
    if (snap.existed) {
      fs.mkdirSync(path.dirname(fullAbs), { recursive: true });
      fs.writeFileSync(fullAbs, snap.content, 'utf8');
      const restoredHash = sha256(fs.readFileSync(fullAbs, 'utf8'));
      if (restoredHash !== snap.sha256) throw learningError('restore_not_verified', 500);
    } else if (fs.existsSync(fullAbs)) {
      fs.unlinkSync(fullAbs);
      if (fs.existsSync(fullAbs)) throw learningError('restore_not_verified', 500);
    }
  }
  return { restored: true, filesRestored: receipt.snapshots.length };
}

function linkNodeModulesIfPresent(repoRoot, targetDir) {
  const srcNm = path.join(repoRoot, 'node_modules');
  const dstNm = path.join(targetDir, 'node_modules');
  if (!fs.existsSync(srcNm) || fs.existsSync(dstNm)) return;
  try {
    fs.symlinkSync(srcNm, dstNm, process.platform === 'win32' ? 'junction' : 'dir');
  } catch { /* fallback if symlink unavailable */ }
}

function unlinkNodeModulesIfLinked(targetDir) {
  const dstNm = path.join(targetDir, 'node_modules');
  try {
    if (fs.lstatSync(dstNm).isSymbolicLink()) fs.unlinkSync(dstNm);
  } catch { /* ignore */ }
}

function parseVitestCounts(output) {
  const passedMatch = output.match(/(\d+)\s+passed/);
  const failedMatch = output.match(/(\d+)\s+failed/);
  return {
    passedTests: passedMatch ? Number(passedMatch[1]) : 0,
    failedTests: failedMatch ? Number(failedMatch[1]) : 0,
  };
}

async function prepareIsolatedSandbox(repoRoot, { useGitWorktree = true }) {
  const sandboxDir = path.join(os.tmpdir(), `agnt-verify-${randomUUID().slice(0, 12)}`);
  const hasGit = fs.existsSync(path.join(repoRoot, '.git'));
  if (useGitWorktree && hasGit) {
    try {
      await execFileAsync('git', ['worktree', 'add', '--detach', sandboxDir, 'HEAD'], { cwd: repoRoot, timeout: 20000 });
      linkNodeModulesIfPresent(repoRoot, sandboxDir);
      return { sandboxDir, mode: 'git_worktree' };
    } catch { /* fall through to lightweight temp sandbox */ }
  }
  fs.mkdirSync(sandboxDir, { recursive: true });
  for (const rel of ['package.json', 'vitest.config.js', 'vitest.config.mjs']) {
    const src = path.join(repoRoot, rel);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(sandboxDir, rel));
  }
  linkNodeModulesIfPresent(repoRoot, sandboxDir);
  return { sandboxDir, mode: 'temp_sandbox' };
}

function copyReferencedSources(repoRoot, sandboxDir, edits) {
  for (const edit of edits) {
    const { safeRel } = resolveInsideRoot(repoRoot, edit.path);
    const src = path.join(repoRoot, safeRel);
    const dst = path.join(sandboxDir, safeRel);
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
  }
}

async function cleanupSandbox(repoRoot, sandboxDir, mode) {
  unlinkNodeModulesIfLinked(sandboxDir);
  if (mode === 'git_worktree') {
    try {
      await execFileAsync('git', ['worktree', 'remove', '--force', sandboxDir], { cwd: repoRoot, timeout: 15000 });
    } catch { /* best-effort cleanup */ }
  }
  try { fs.rmSync(sandboxDir, { recursive: true, force: true }); } catch { /* ignore */ }
}

/**
 * Verifies a code_patch or regression_test inside an isolated sandbox/worktree
 * without touching the live working tree, running targeted Vitest checks and
 * cleaning up deterministically.
 */
export async function verifyPatchInSandbox({
  repoRoot,
  edits = [],
  generatedFiles = [],
  testFiles = [],
  useGitWorktree = false,
  timeoutMs = 60000,
  runCommand = null,
}) {
  if (!repoRoot || !fs.existsSync(repoRoot)) {
    return { passed: false, reason: 'repo_unavailable', mode: 'none', durationMs: 0 };
  }
  const startedAt = Date.now();
  const { sandboxDir, mode } = await prepareIsolatedSandbox(repoRoot, { useGitWorktree });
  try {
    if (mode === 'temp_sandbox') {
      copyReferencedSources(repoRoot, sandboxDir, edits);
    }
    const snapshots = applyFileChangesInDir(sandboxDir, { edits, generatedFiles });
    const targets = testFiles.length
      ? testFiles.map(f => resolveInsideRoot(sandboxDir, f).safeRel)
      : generatedFiles.filter(f => /\.(test|spec)\.[cm]?[jt]s$/i.test(f.path)).map(f => resolveInsideRoot(sandboxDir, f.path).safeRel);

    if (!targets.length) {
      return {
        passed: true,
        mode,
        filesVerified: snapshots.map(s => s.path),
        passedTests: 0,
        failedTests: 0,
        durationMs: Date.now() - startedAt,
        reason: 'patch_applied_cleanly',
      };
    }

    if (typeof runCommand === 'function') {
      const custom = await runCommand({ sandboxDir, targets });
      return {
        passed: Boolean(custom?.passed),
        mode,
        filesVerified: snapshots.map(s => s.path),
        passedTests: Number(custom?.passedTests) || 0,
        failedTests: Number(custom?.failedTests) || 0,
        durationMs: Date.now() - startedAt,
        summary: custom?.summary || null,
      };
    }

    const vitestBin = path.join(repoRoot, 'node_modules', 'vitest', 'vitest.mjs');
    const args = [vitestBin, 'run', '--reporter=verbose', ...targets];
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, args, {
        cwd: sandboxDir,
        timeout: timeoutMs,
        env: { ...process.env, CI: '1', FORCE_COLOR: '0' },
      });
      const combined = `${stdout}\n${stderr}`;
      const counts = parseVitestCounts(combined);
      return {
        passed: counts.failedTests === 0,
        mode,
        filesVerified: snapshots.map(s => s.path),
        ...counts,
        durationMs: Date.now() - startedAt,
        summary: combined.trim().slice(-600),
      };
    } catch (err) {
      const combined = `${err.stdout || ''}\n${err.stderr || ''}\n${err.message || ''}`;
      const counts = parseVitestCounts(combined);
      return {
        passed: false,
        mode,
        filesVerified: snapshots.map(s => s.path),
        ...counts,
        durationMs: Date.now() - startedAt,
        reason: 'test_execution_failed',
        summary: combined.trim().slice(-600),
      };
    }
  } catch (err) {
    return {
      passed: false,
      mode,
      durationMs: Date.now() - startedAt,
      reason: err.code || err.message || 'verification_failed',
    };
  } finally {
    await cleanupSandbox(repoRoot, sandboxDir, mode);
  }
}
