import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rememberResumable, getResumable, clearResumable, closeAllSessions } from './sessionPool.js';

const storeFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agnt-resumable-')), 'store.json');
const handle = { sessionId: 's1', sync: { skeletons: ['U:a'], outstanding: [] } };

describe('resumable handles', () => {
  beforeEach(() => { closeAllSessions(); });

  it('returns a handle it saved', () => {
    const storePath = storeFile();
    rememberResumable('k', handle, storePath);
    expect(getResumable('k', storePath)?.sessionId).toBe('s1');
  });

  it('reads a saved handle back after the process forgot it', () => {
    const storePath = storeFile();
    rememberResumable('k', handle, storePath);
    closeAllSessions();
    expect(getResumable('k', storePath)?.sessionId).toBe('s1');
  });

  it('ignores a handle written before held state came from what was sent', () => {
    const storePath = storeFile();
    fs.writeFileSync(storePath, JSON.stringify({ k: { ...handle, updatedAt: Date.now() } }));
    expect(getResumable('k', storePath)).toBe(null);
  });

  it('ignores a handle past its life', () => {
    const storePath = storeFile();
    rememberResumable('k', handle, storePath);
    closeAllSessions();
    const disk = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    disk.k.updatedAt = Date.now() - (25 * 60 * 60 * 1000);
    fs.writeFileSync(storePath, JSON.stringify(disk));
    expect(getResumable('k', storePath)).toBe(null);
  });

  it('forgets a handle on clear', () => {
    const storePath = storeFile();
    rememberResumable('k', handle, storePath);
    clearResumable('k', storePath);
    expect(getResumable('k', storePath)).toBe(null);
  });
});
