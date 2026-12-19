import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveWrappedEncryptionKey } from './keystore.js';

function makeMockSafeStorage(available = true) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (str) => Buffer.from(`wrapped:${str}`, 'utf8'),
    decryptString: (buf) => {
      const s = buf.toString('utf8');
      if (!s.startsWith('wrapped:')) throw new Error('bad blob');
      return s.slice('wrapped:'.length);
    },
  };
}

describe('electron keystore', () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnt-keystore-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('honors an explicit envKey without touching disk', () => {
    const key = resolveWrappedEncryptionKey({
      safeStorage: makeMockSafeStorage(true),
      secretsDir: dir,
      envKey: 'operator-override-key',
    });
    expect(key).toBe('operator-override-key');
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('returns null when OS encryption is unavailable', () => {
    const key = resolveWrappedEncryptionKey({
      safeStorage: makeMockSafeStorage(false),
      secretsDir: dir,
      envKey: '',
    });
    expect(key).toBeNull();
  });

  it('generates, wraps, and reloads a stable key without writing plaintext', () => {
    const ss = makeMockSafeStorage(true);
    const first = resolveWrappedEncryptionKey({ safeStorage: ss, secretsDir: dir });
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(fs.existsSync(path.join(dir, 'ENCRYPTION_KEY.enc'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'ENCRYPTION_KEY'))).toBe(false);

    const second = resolveWrappedEncryptionKey({ safeStorage: ss, secretsDir: dir });
    expect(second).toBe(first);
  });

  it('migrates an existing plaintext keyfile into ENCRYPTION_KEY.enc and deletes the plaintext file', () => {
    const ss = makeMockSafeStorage(true);
    fs.writeFileSync(path.join(dir, 'ENCRYPTION_KEY'), 'legacy-install-key-abc', 'utf8');

    const migrated = resolveWrappedEncryptionKey({ safeStorage: ss, secretsDir: dir });
    expect(migrated).toBe('legacy-install-key-abc');
    expect(fs.existsSync(path.join(dir, 'ENCRYPTION_KEY.enc'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'ENCRYPTION_KEY'))).toBe(false);
  });
});
