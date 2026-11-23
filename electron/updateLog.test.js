import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createUpdateLog } from './updateLog.js';

describe('the updater log file', () => {
  it('writes timestamped lines, rolls over past its size, and never throws', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnt-update-log-'));
    try {
      const file = path.join(dir, 'logs', 'update.log');
      const echoed = [];
      const log = createUpdateLog({ fs, path, file, maxBytes: 80, echo: (...a) => echoed.push(a.join(' ')), now: () => new Date('2026-11-23T12:00:00Z') });
      log('[update] 0.6.9 ready');
      log('[update] error:', new Error('offline'), { code: 1 });
      expect(fs.readFileSync(file, 'utf8')).toBe('2026-11-23T12:00:00.000Z [update] 0.6.9 ready\n2026-11-23T12:00:00.000Z [update] error: offline {"code":1}\n');
      expect(echoed).toHaveLength(2);
      log('[update] after the roll');
      expect(fs.readFileSync(file + '.1', 'utf8')).toContain('0.6.9 ready');
      expect(fs.readFileSync(file, 'utf8')).toBe('2026-11-23T12:00:00.000Z [update] after the roll\n');
      const broken = createUpdateLog({ fs: { mkdirSync() { throw new Error('EACCES'); } }, path, file });
      expect(() => broken('[update] still fine')).not.toThrow();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
