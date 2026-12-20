#!/usr/bin/env node
/**
 * Tier 3 (Item 7) — Automated Production Telemetry Ore Miner.
 *
 * Reads live %APPDATA%/AGNT/Data/agnt.db strictly READ-ONLY (never mutates live state),
 * clusters unaddressed failures, retry-thrash, token-burn, and prompt-cache misses across
 * agent_tool_executions, llm_calls, agent_executions, and agent_memory, ranks them by
 * (frequency * estimatedWastedTokens * recencyWeight), and emits scripts/rsi/artifacts/ore-dossier.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { sha256Hex } from './lib/proofChain.mjs';

const require = createRequire(import.meta.url);

const TOOL_TO_FILES = {
  execute_shell_command: {
    lever: 'windows_shell',
    files: [
      'backend/src/services/orchestrator/tools/shellPreflight.js',
      'backend/src/services/orchestrator/tools/execTools.js',
    ],
  },
  edit_file: {
    lever: 'code_edit',
    files: [
      'backend/src/services/orchestrator/codeTools.js',
      'backend/src/services/orchestrator/codeToolSchemas.js',
      'backend/src/services/orchestrator/fileObservations.js',
    ],
  },
  read_file: {
    lever: 'code_edit',
    files: [
      'backend/src/services/orchestrator/codeTools.js',
      'backend/src/services/orchestrator/fileObservations.js',
    ],
  },
  execute_javascript_code: {
    lever: 'tool_routing',
    files: [
      'backend/src/services/orchestrator/tools/execTools.js',
    ],
  },
  analyze_image: {
    lever: 'tool_routing',
    files: [
      'backend/src/services/orchestrator/mediaTools.js',
      'backend/src/services/orchestrator/tools/mediaTools.js',
    ],
  },
  agent_memory: {
    lever: 'memory_recall',
    files: [
      'backend/src/models/AgentMemoryModel.js',
      'backend/src/services/orchestrator/taskMemory.js',
      'backend/src/utils/shared/memoryDigest.js',
    ],
  },
  llm_cache_miss: {
    lever: 'context_recovery',
    files: [
      'backend/src/services/orchestrator/system-prompts/',
      'backend/src/services/orchestrator/cacheRoundTracker.js',
    ],
  },
};

function normalizeErrorSignature(err) {
  return String(err || 'unknown_failure')
    .replace(/[A-Za-z]:\\[^\s'"]+/g, '<WIN_PATH>')
    .replace(/\/[^\s'"]+/g, '<POSIX_PATH>')
    .replace(/\b[0-9a-f]{8,}\b/gi, '<HEX>')
    .replace(/\b\d+\b/g, '<N>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
}

function queryAll(db, sql, params = []) {
  return new Promise((resolve) => {
    db.all(sql, params, (err, rows) => resolve(err ? [] : (rows || [])));
  });
}

export async function mineProductionOre({
  dbPath = path.join(process.env.APPDATA || '', 'AGNT', 'Data', 'agnt.db'),
  repoRoot = process.cwd(),
  windowDays = 14,
  limit = 15,
  outputPath = path.resolve(process.cwd(), 'scripts/rsi/artifacts/ore-dossier.json'),
} = {}) {
  const nowMs = Date.now();
  const sinceMs = nowMs - windowDays * 24 * 60 * 60 * 1000;

  if (!fs.existsSync(dbPath)) {
    const empty = {
      schemaVersion: 1,
      minedAt: new Date().toISOString(),
      dbPath,
      windowDays,
      available: false,
      clusters: [],
      summary: { totalClusters: 0, topClusterId: null },
    };
    if (outputPath) {
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, JSON.stringify(empty, null, 2) + '\n', 'utf8');
    }
    return empty;
  }

  const sqlite3 = require('sqlite3');
  const db = await new Promise((resolve, reject) => {
    const conn = new sqlite3.Database(dbPath, sqlite3.OPEN_READONLY, err => (err ? reject(err) : resolve(conn)));
  });

  try {
    // 1. Mine tool execution failures (both recent window and all-time recency-weighted)
    const toolFailureRows = await queryAll(
      db,
      `SELECT tool_name, status, COALESCE(error, '') AS error,
              COUNT(*) AS freq,
              MAX(COALESCE(start_time, 0)) AS latest_ts,
              SUM(COALESCE(input_tokens, 0)) AS sum_in_tok,
              AVG(CASE WHEN end_time > start_time THEN end_time - start_time ELSE 0 END) AS avg_ms,
              GROUP_CONCAT(id) AS sample_ids
       FROM agent_tool_executions
       WHERE status NOT IN ('completed', 'success')
       GROUP BY tool_name, status, SUBSTR(COALESCE(error, ''), 1, 80)
       ORDER BY freq DESC
       LIMIT 60`
    );

    // 2. Mine recent LLM error / cache-miss clusters
    const llmClusterRows = await queryAll(
      db,
      `SELECT provider, model,
              COUNT(*) AS total_calls,
              SUM(CASE WHEN status NOT IN ('ok', 'success', 'completed') THEN 1 ELSE 0 END) AS err_calls,
              SUM(COALESCE(input_tokens, 0)) AS sum_input,
              SUM(COALESCE(cache_read_tokens, 0)) AS sum_cache_read,
              MAX(COALESCE(ts, 0)) AS latest_ts
       FROM llm_calls
       WHERE COALESCE(ts, 0) >= ?
       GROUP BY provider, model
       ORDER BY total_calls DESC
       LIMIT 15`,
      [sinceMs]
    );

    // 3. Mine memory sludge pressure
    const memRows = await queryAll(
      db,
      `SELECT memory_type AS type, COUNT(*) AS cnt, AVG(LENGTH(COALESCE(content, ''))) AS avg_len
       FROM agent_memory
       GROUP BY memory_type
       ORDER BY cnt DESC`
    );

    const clusters = [];

    // Aggregate normalized tool failure clusters
    const mergedTool = new Map();
    for (const row of toolFailureRows) {
      const sig = normalizeErrorSignature(row.error);
      const key = `${row.tool_name}::${sig}`;
      const existing = mergedTool.get(key) || {
        tool: row.tool_name,
        signature: sig,
        rawSampleError: String(row.error || '').slice(0, 220),
        freq: 0,
        latestTs: 0,
        wastedTokens: 0,
        avgDurationMs: 0,
        sampleIds: [],
      };
      existing.freq += Number(row.freq || 0);
      existing.latestTs = Math.max(existing.latestTs, Number(row.latest_ts || 0));
      const estTokens = Number(row.sum_in_tok || 0) || Number(row.freq || 0) * 1800;
      existing.wastedTokens += estTokens;
      existing.avgDurationMs = Math.round(Number(row.avg_ms || 0));
      const ids = String(row.sample_ids || '').split(',').filter(Boolean).slice(0, 5);
      for (const id of ids) if (existing.sampleIds.length < 5) existing.sampleIds.push(id);
      mergedTool.set(key, existing);
    }

    for (const item of mergedTool.values()) {
      const ageDays = item.latestTs > 0 ? Math.max(0, (nowMs - item.latestTs) / 86400000) : 30;
      const recencyWeight = Number((1 / (1 + ageDays / 7)).toFixed(4));
      const mapping = TOOL_TO_FILES[item.tool] || { lever: 'tool_routing', files: [] };
      const existingFiles = mapping.files.filter(f => fs.existsSync(path.join(repoRoot, f)));
      const score = Math.round(item.freq * Math.max(200, item.wastedTokens / Math.max(1, item.freq)) * recencyWeight);
      const id = `ore-tool-${sha256Hex(`${item.tool}:${item.signature}`).slice(0, 10)}`;

      clusters.push({
        id,
        kind: 'tool_failure',
        lever: mapping.lever,
        tool: item.tool,
        signature: item.signature,
        rawSampleError: item.rawSampleError,
        frequency: item.freq,
        estimatedWastedTokens: Math.round(item.wastedTokens),
        avgDurationMs: item.avgDurationMs,
        recencyWeight,
        rankScore: score,
        implicatedFiles: existingFiles,
        sampleExecutionIds: item.sampleIds,
      });
    }

    // Add cache-miss / LLM error clusters if significant
    for (const row of llmClusterRows) {
      const total = Number(row.total_calls || 0);
      const errs = Number(row.err_calls || 0);
      const sumIn = Number(row.sum_input || 0);
      const sumCr = Number(row.sum_cache_read || 0);
      const uncached = Math.max(0, sumIn - sumCr);
      const cacheRatio = sumIn > 0 ? sumCr / sumIn : 1;
      if (errs >= 20 || (total >= 100 && cacheRatio < 0.5 && uncached > 500000)) {
        const ageDays = row.latest_ts > 0 ? Math.max(0, (nowMs - Number(row.latest_ts)) / 86400000) : 7;
        const recencyWeight = Number((1 / (1 + ageDays / 7)).toFixed(4));
        const sig = errs >= 20
          ? `llm_error_cluster:${row.provider}/${row.model} (${errs}/${total} errs)`
          : `low_cache_read_ratio:${row.provider}/${row.model} (${(cacheRatio * 100).toFixed(1)}%)`;
        const id = `ore-llm-${sha256Hex(sig).slice(0, 10)}`;
        clusters.push({
          id,
          kind: errs >= 20 ? 'llm_error' : 'cache_miss',
          lever: 'context_recovery',
          tool: 'llm_calls',
          signature: sig,
          rawSampleError: sig,
          frequency: errs >= 20 ? errs : total,
          estimatedWastedTokens: Math.round(uncached * 0.1),
          avgDurationMs: 0,
          recencyWeight,
          rankScore: Math.round((errs >= 20 ? errs * 2500 : uncached * 0.05) * recencyWeight),
          implicatedFiles: TOOL_TO_FILES.llm_cache_miss.files.filter(f => fs.existsSync(path.join(repoRoot, f))),
          sampleExecutionIds: [],
        });
      }
    }

    // Memory sludge summary
    const sludgeTypes = new Set(['workflow_insight', 'pattern', 'tool_insight', 'prompt_guidance']);
    const totalMem = memRows.reduce((s, r) => s + Number(r.cnt || 0), 0);
    const sludgeMem = memRows.filter(r => sludgeTypes.has(r.type)).reduce((s, r) => s + Number(r.cnt || 0), 0);

    clusters.sort((a, b) => b.rankScore - a.rankScore);
    const topClusters = clusters.slice(0, limit);

    const dossier = {
      schemaVersion: 1,
      minedAt: new Date().toISOString(),
      dbPath,
      windowDays,
      available: true,
      memoryStats: {
        totalRows: totalMem,
        sludgeRows: sludgeMem,
        sludgeRatio: totalMem > 0 ? Number((sludgeMem / totalMem).toFixed(4)) : 0,
      },
      clusters: topClusters,
      summary: {
        totalClusters: topClusters.length,
        topClusterId: topClusters[0]?.id || null,
        topLever: topClusters[0]?.lever || null,
      },
      dossierSha256: sha256Hex(topClusters),
    };

    if (outputPath) {
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, JSON.stringify(dossier, null, 2) + '\n', 'utf8');
    }
    return dossier;
  } finally {
    db.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
  const dossier = await mineProductionOre();
  console.log(JSON.stringify({
    available: dossier.available,
    memoryStats: dossier.memoryStats,
    totalClusters: dossier.clusters.length,
    top5: dossier.clusters.slice(0, 5).map(c => ({
      id: c.id,
      lever: c.lever,
      tool: c.tool,
      freq: c.frequency,
      rankScore: c.rankScore,
      signature: c.signature.slice(0, 90),
    })),
  }, null, 2));
}
