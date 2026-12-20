/**
 * Item 1 — External Sealed Holdout Vault (%APPDATA%/AGNT/rsi-vault/).
 *
 * All sealed holdout suites live OUTSIDE the git repository and worktrees so an
 * autonomous proposer working inside a git worktree never gets read access to
 * holdout prompts, fixtures, or graders. Every file in the vault is SHA-256
 * pinned in vault-manifest.json and verified before every holdout evaluation.
 */
import fs from 'node:fs';
import path from 'node:path';
import { sha256File, sha256Hex } from './proofChain.mjs';

export function getVaultRoot() {
  const base = process.env.AGNT_RSI_VAULT_DIR
    || path.join(process.env.APPDATA || process.env.HOME || '.', 'AGNT', 'rsi-vault');
  return path.resolve(base);
}

export function getHoldoutDir() {
  return path.join(getVaultRoot(), 'holdout');
}

export function getVaultManifestPath() {
  return path.join(getVaultRoot(), 'vault-manifest.json');
}

/**
 * Guarantee the sealed vault is strictly outside any git repo / worktree path.
 */
export function assertVaultOutsideRepo(repoRoot) {
  const vault = path.resolve(getVaultRoot()).toLowerCase();
  const repo = path.resolve(repoRoot).toLowerCase();
  if (vault === repo || vault.startsWith(repo + path.sep)) {
    throw new Error(`Sealed RSI vault (${vault}) MUST live outside repo/worktree (${repo})`);
  }
  return true;
}

export function loadVaultManifest() {
  const mp = getVaultManifestPath();
  if (!fs.existsSync(mp)) {
    return { schemaVersion: 1, updatedAt: null, files: {} };
  }
  return JSON.parse(fs.readFileSync(mp, 'utf8'));
}

/**
 * Write or update a sealed holdout file in the external vault and pin its SHA-256.
 */
export function installVaultFile(relName, content) {
  const cleanRel = relName.replace(/\\/g, '/').replace(/^\/+/, '');
  if (cleanRel.includes('..')) throw new Error(`Invalid vault relative path: ${relName}`);
  const holdoutDir = getHoldoutDir();
  fs.mkdirSync(holdoutDir, { recursive: true });
  const fullPath = path.join(holdoutDir, cleanRel);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });

  if (fs.existsSync(fullPath)) {
    try { fs.chmodSync(fullPath, 0o666); } catch { /* ignore */ }
  }
  const text = typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n';
  fs.writeFileSync(fullPath, text, 'utf8');
  try { fs.chmodSync(fullPath, 0o444); } catch { /* best-effort read-only on Windows */ }

  const sha256 = sha256File(fullPath);
  const manifest = loadVaultManifest();
  manifest.updatedAt = new Date().toISOString();
  manifest.files[cleanRel] = {
    sha256,
    bytes: Buffer.byteLength(text, 'utf8'),
    installedAt: manifest.updatedAt,
  };
  const mp = getVaultManifestPath();
  fs.writeFileSync(mp, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return { fullPath, relName: cleanRel, sha256 };
}

/**
 * Verify every file in vault-manifest.json exists and matches its pinned SHA-256.
 */
export function verifyVaultIntegrity(repoRoot = null) {
  if (repoRoot) assertVaultOutsideRepo(repoRoot);
  const manifest = loadVaultManifest();
  const entries = Object.entries(manifest.files || {});
  const errors = [];
  const verified = [];

  for (const [relName, meta] of entries) {
    const fullPath = path.join(getHoldoutDir(), relName);
    if (!fs.existsSync(fullPath)) {
      errors.push(`Missing sealed vault file: ${relName}`);
      continue;
    }
    const actual = sha256File(fullPath);
    if (actual !== meta.sha256) {
      errors.push(`Tampered sealed vault file ${relName}: expected ${meta.sha256}, got ${actual}`);
      continue;
    }
    verified.push({ relName, sha256: actual, bytes: meta.bytes });
  }

  return {
    valid: errors.length === 0 && verified.length > 0,
    vaultRoot: getVaultRoot(),
    manifestSha256: fs.existsSync(getVaultManifestPath()) ? sha256File(getVaultManifestPath()) : sha256Hex('empty'),
    fileCount: verified.length,
    verified,
    errors,
  };
}

/**
 * Load a verified JSON or JS/ESM module from the external sealed holdout vault.
 */
export async function loadSealedSuite(relName, repoRoot = null) {
  const integrity = verifyVaultIntegrity(repoRoot);
  if (!integrity.valid) {
    throw new Error(`Sealed vault integrity failed: ${integrity.errors.join('; ')}`);
  }
  const cleanRel = relName.replace(/\\/g, '/').replace(/^\/+/, '');
  const meta = loadVaultManifest().files?.[cleanRel];
  if (!meta) throw new Error(`Sealed suite not registered in vault manifest: ${cleanRel}`);
  const fullPath = path.join(getHoldoutDir(), cleanRel);
  if (cleanRel.endsWith('.json')) {
    return { data: JSON.parse(fs.readFileSync(fullPath, 'utf8')), sha256: meta.sha256, path: fullPath };
  }
  const url = 'file:///' + fullPath.replace(/\\/g, '/') + '?v=' + meta.sha256.slice(0, 12);
  const mod = await import(url);
  return { mod, sha256: meta.sha256, path: fullPath };
}
