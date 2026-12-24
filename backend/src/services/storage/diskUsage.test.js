import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { volumeSpaceStats, cleanupStaleTempFiles } from './diskUsage.js';

let tmpDir;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agnt-disk-usage-'));
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('volumeSpaceStats', () => {
  it('returns valid volume statistics for an existing directory', async () => {
    const stats = await volumeSpaceStats(tmpDir);
    expect(stats.totalBytes).toBeGreaterThan(0);
    expect(stats.usedPct).toBeGreaterThanOrEqual(0);
    expect(stats.usedPct).toBeLessThanOrEqual(100);
    expect(['ok', 'warn', 'critical']).toContain(stats.warningLevel);
  });
});

describe('cleanupStaleTempFiles', () => {
  it('prunes aged temp/pre-repair/diagnostics files while preserving recent and user files', async () => {
    const now = Date.now();
    const oldDate = new Date(now - 20 * 24 * 60 * 60 * 1000);
    const freshDate = new Date(now - 5 * 60 * 1000);

    await fs.mkdir(path.join(tmpDir, '.tool-tmp', 'old-dir'), { recursive: true });
    await fs.mkdir(path.join(tmpDir, 'projects'), { recursive: true });
    await fs.mkdir(path.join(tmpDir, 'diagnostics'), { recursive: true });

    const oldTmp = path.join(tmpDir, '.tool-tmp', 'old-dir', 'stale.bin');
    const freshTmp = path.join(tmpDir, '.tool-tmp', 'recent.bin');
    const oldPreRepair = path.join(tmpDir, 'agnt.pre-repair-2026-10-30.db');
    const oldExport = path.join(tmpDir, '.export.db');
    const zeroTmp = path.join(tmpDir, 'last-models.json.1.tmp');
    const userProject = path.join(tmpDir, 'projects', 'important.txt');
    const diag1 = path.join(tmpDir, 'diagnostics', 'old.log');
    const diag2 = path.join(tmpDir, 'diagnostics', 'new.log');

    await fs.writeFile(oldTmp, Buffer.alloc(4096));
    await fs.writeFile(freshTmp, Buffer.alloc(1024));
    await fs.writeFile(oldPreRepair, Buffer.alloc(8192));
    await fs.writeFile(oldExport, Buffer.alloc(2048));
    await fs.writeFile(zeroTmp, '');
    await fs.writeFile(userProject, 'keep me');
    await fs.writeFile(diag1, Buffer.alloc(6000));
    await fs.writeFile(diag2, Buffer.alloc(4000));

    for (const f of [oldTmp, oldPreRepair, oldExport, zeroTmp, userProject, diag1]) {
      await fs.utimes(f, oldDate, oldDate);
    }
    for (const f of [freshTmp, diag2]) {
      await fs.utimes(f, freshDate, freshDate);
    }

    const res = await cleanupStaleTempFiles(tmpDir, { now, diagnosticsMaxBytes: 5000 });
    expect(res.status).toBe('complete');
    expect(res.byCategory.toolTmp.filesRemoved).toBe(1);
    expect(res.byCategory.preRepair.filesRemoved).toBe(1);
    expect(res.byCategory.orphanTemp.filesRemoved).toBe(2);
    expect(res.byCategory.diagnostics.filesRemoved).toBe(1);
    expect(res.bytesFreed).toBe(4096 + 8192 + 2048 + 6000);

    await expect(fs.access(userProject)).resolves.toBeUndefined();
    await expect(fs.access(freshTmp)).resolves.toBeUndefined();
    await expect(fs.access(diag2)).resolves.toBeUndefined();
    await expect(fs.access(oldTmp)).rejects.toThrow();
    await expect(fs.access(oldPreRepair)).rejects.toThrow();
    await expect(fs.access(oldExport)).rejects.toThrow();
  });
});
