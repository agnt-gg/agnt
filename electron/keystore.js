import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const KEY_NAME = 'ENCRYPTION_KEY';
const WRAPPED_NAME = `${KEY_NAME}.enc`;

/** Resolves and stores the local key using the OS keystore when available. */
export function resolveWrappedEncryptionKey({ safeStorage, secretsDir, envKey }) {
  if (typeof envKey === 'string' && envKey.trim().length > 0) {
    return envKey.trim();
  }
  if (!safeStorage || typeof safeStorage.isEncryptionAvailable !== 'function' || !safeStorage.isEncryptionAvailable()) {
    return null;
  }
  if (!secretsDir) return null;

  const wrappedPath = path.join(secretsDir, WRAPPED_NAME);
  const plainPath = path.join(secretsDir, KEY_NAME);

  if (fs.existsSync(wrappedPath)) {
    const cipherBuf = fs.readFileSync(wrappedPath);
    const decrypted = safeStorage.decryptString(cipherBuf).trim();
    if (!decrypted) {
      throw new Error('Stored wrapped key was empty');
    }
    return decrypted;
  }

  fs.mkdirSync(secretsDir, { recursive: true, mode: 0o700 });

  let rawKey = null;
  let hadPlaintext = false;
  if (fs.existsSync(plainPath)) {
    const existing = fs.readFileSync(plainPath, 'utf8').trim();
    if (existing) {
      rawKey = existing;
      hadPlaintext = true;
    }
  }
  if (!rawKey) {
    rawKey = crypto.randomBytes(32).toString('hex');
  }

  const wrapped = safeStorage.encryptString(rawKey);
  if (safeStorage.decryptString(wrapped) !== rawKey) {
    throw new Error('OS keystore roundtrip check failed');
  }

  const tmpPath = `${wrappedPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, wrapped, { mode: 0o600 });
  fs.renameSync(tmpPath, wrappedPath);
  try {
    fs.chmodSync(wrappedPath, 0o600);
  } catch {
    // No-op on Windows.
  }

  if (hadPlaintext) {
    try {
      fs.unlinkSync(plainPath);
    } catch {
      // Keep running even if removal fails on a locked file.
    }
  }

  return rawKey;
}
