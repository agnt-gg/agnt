import fs from 'node:fs/promises';
import path from 'node:path';

export const DISK_WARN_PCT = 80;
export const DISK_CRIT_PCT = 90;

const DEFAULT_TOOL_TMP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_PRE_REPAIR_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const DEFAULT_EXPORT_TEMP_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const DEFAULT_EMPTY_TMP_MAX_AGE_MS = 60 * 60 * 1000;
const DEFAULT_DIAGNOSTICS_MAX_BYTES = 100 * 1024 * 1024;

/** Measure total, used, and available bytes on the filesystem containing dataDir. */
export async function volumeSpaceStats(dataDir) {
  const st = await fs.statfs(dataDir);
  const blockSize = Number(st.bsize) || 4096;
  const totalBytes = blockSize * Number(st.blocks || 0);
  const freeBytes = blockSize * Number(st.bfree || 0);
  const availableBytes = blockSize * Number(st.bavail || 0);
  const usedBytes = Math.max(0, totalBytes - availableBytes);
  const usedPct = totalBytes > 0 ? Math.min(100, Math.round((usedBytes / totalBytes) * 100)) : 0;
  const warningLevel = availableBytes === 0 || usedPct >= DISK_CRIT_PCT
    ? 'critical'
    : (usedPct >= DISK_WARN_PCT ? 'warn' : 'ok');
  return { totalBytes, freeBytes, availableBytes, usedBytes, usedPct, warningLevel };
}

async function pruneOldTree(dirPath, cutoffMs, stats) {
  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return false;
  }
  let remaining = 0;
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isSymbolicLink()) {
      remaining++;
      continue;
    }
    if (entry.isDirectory()) {
      const removed = await pruneOldTree(full, cutoffMs, stats);
      if (!removed) remaining++;
      continue;
    }
    try {
      const st = await fs.stat(full);
      if (st.mtimeMs < cutoffMs) {
        await fs.unlink(full);
        stats.filesRemoved++;
        stats.bytesFreed += st.size;
      } else {
        remaining++;
      }
    } catch {
      remaining++;
    }
  }
  if (remaining === 0) {
    try {
      await fs.rmdir(dirPath);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

async function collectFiles(dirPath, out = []) {
  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      await collectFiles(full, out);
    } else {
      try {
        const st = await fs.stat(full);
        out.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        // skip vanished files
      }
    }
  }
  return out;
}

/**
 * Remove stale internal temporary and diagnostic files under dataDir.
 * User project, workspace, upload, plugin, and live database files are never touched.
 */
export async function cleanupStaleTempFiles(dataDir, {
  now = Date.now(),
  toolTmpMaxAgeMs = DEFAULT_TOOL_TMP_MAX_AGE_MS,
  preRepairMaxAgeMs = DEFAULT_PRE_REPAIR_MAX_AGE_MS,
  exportTempMaxAgeMs = DEFAULT_EXPORT_TEMP_MAX_AGE_MS,
  emptyTmpMaxAgeMs = DEFAULT_EMPTY_TMP_MAX_AGE_MS,
  diagnosticsMaxBytes = DEFAULT_DIAGNOSTICS_MAX_BYTES,
} = {}) {
  const byCategory = {
    toolTmp: { filesRemoved: 0, bytesFreed: 0 },
    preRepair: { filesRemoved: 0, bytesFreed: 0 },
    orphanTemp: { filesRemoved: 0, bytesFreed: 0 },
    diagnostics: { filesRemoved: 0, bytesFreed: 0 },
  };

  // 1. Prune aged files in .tool-tmp (preserve the root .tool-tmp directory itself)
  const toolTmpDir = path.join(dataDir, '.tool-tmp');
  try {
    const entries = await fs.readdir(toolTmpDir, { withFileTypes: true });
    const cutoff = now - toolTmpMaxAgeMs;
    for (const entry of entries) {
      const full = path.join(toolTmpDir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await pruneOldTree(full, cutoff, byCategory.toolTmp);
      } else {
        try {
          const st = await fs.stat(full);
          if (st.mtimeMs < cutoff) {
            await fs.unlink(full);
            byCategory.toolTmp.filesRemoved++;
            byCategory.toolTmp.bytesFreed += st.size;
          }
        } catch { /* ignore */ }
      }
    }
  } catch { /* .tool-tmp absent */ }

  // 2. Root-level old pre-repair DB backups and orphaned export/tmp files
  try {
    const rootEntries = await fs.readdir(dataDir, { withFileTypes: true });
    for (const entry of rootEntries) {
      if (!entry.isFile()) continue;
      const full = path.join(dataDir, entry.name);
      let st;
      try { st = await fs.stat(full); } catch { continue; }

      if (/^agnt\.pre-repair-.+\.db$/.test(entry.name) && st.mtimeMs < now - preRepairMaxAgeMs) {
        try {
          await fs.unlink(full);
          byCategory.preRepair.filesRemoved++;
          byCategory.preRepair.bytesFreed += st.size;
        } catch { /* ignore */ }
      } else if ((entry.name === '.export.db' || entry.name === '.export.db-journal') && st.mtimeMs < now - exportTempMaxAgeMs) {
        try {
          await fs.unlink(full);
          byCategory.orphanTemp.filesRemoved++;
          byCategory.orphanTemp.bytesFreed += st.size;
        } catch { /* ignore */ }
      } else if (entry.name.endsWith('.1.tmp') && st.size === 0 && st.mtimeMs < now - emptyTmpMaxAgeMs) {
        try {
          await fs.unlink(full);
          byCategory.orphanTemp.filesRemoved++;
        } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }

  // 3. Cap diagnostics directory size by pruning oldest files first
  const diagDir = path.join(dataDir, 'diagnostics');
  const diagFiles = await collectFiles(diagDir);
  let totalDiag = diagFiles.reduce((sum, f) => sum + f.size, 0);
  if (totalDiag > diagnosticsMaxBytes) {
    diagFiles.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const file of diagFiles) {
      if (totalDiag <= diagnosticsMaxBytes) break;
      try {
        await fs.unlink(file.path);
        totalDiag -= file.size;
        byCategory.diagnostics.filesRemoved++;
        byCategory.diagnostics.bytesFreed += file.size;
      } catch { /* ignore */ }
    }
  }

  const filesRemoved = Object.values(byCategory).reduce((s, c) => s + c.filesRemoved, 0);
  const bytesFreed = Object.values(byCategory).reduce((s, c) => s + c.bytesFreed, 0);
  return { status: 'complete', filesRemoved, bytesFreed, byCategory };
}
