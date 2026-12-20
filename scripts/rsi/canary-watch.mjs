#!/usr/bin/env node
/**
 * Tier 5 (Item 15) — Live Production Canary Watchdog & Auto-Revert.
 *
 * Compares the 24-hour post-merge telemetry window in live %APPDATA%/AGNT/Data/agnt.db
 * (read-only) against the preceding 7-day baseline across:
 *   - tool_error_rate
 *   - llm_error_rate
 *   - cache_read_ratio
 *   - p95_duration_ms
 *
 * If any guard degrades beyond its statistical bound (with minimum sample size),
 * flags the regression, optionally executes `git revert --no-edit` (when --auto-revert
 * is passed and repo is clean), and records the regression permanently in graveyard.jsonl.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { DEFAULT_CANARY_STATE_PATH } from './lib/landing.mjs';
import { recordDeadEnd, DEFAULT_GRAVEYARD_PATH } from './lib/graveyard.mjs';
import { resolveMainRepoRoot } from './lib/proposer.mjs';

const require = createRequire(import.meta.url);

function queryAll(db, sql, params = []) {
  return new Promise(resolve => db.all(sql, params, (e, rows) => resolve(e ? [] : (rows || []))));
}

function p95(values) {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(0.95 * (s.length - 1)))];
}

async function computeWindowMetrics(db, fromMs, toMs) {
  const llm = await queryAll(
    db,
    `SELECT status, COALESCE(input_tokens, 0) AS inp, COALESCE(cache_read_tokens, 0) AS cr, COALESCE(duration_ms, 0) AS dur
     FROM llm_calls WHERE COALESCE(ts, 0) >= ? AND COALESCE(ts, 0) < ?`,
    [fromMs, toMs]
  );
  const tools = await queryAll(
    db,
    `SELECT status, (COALESCE(end_time, 0) - COALESCE(start_time, 0)) AS dur
     FROM agent_tool_executions WHERE COALESCE(start_time, 0) >= ? AND COALESCE(start_time, 0) < ?`,
    [fromMs, toMs]
  );

  const llmCount = llm.length;
  const llmErrs = llm.filter(r => r.status && !['ok', 'success', 'completed'].includes(r.status)).length;
  const totalIn = llm.reduce((s, r) => s + Number(r.inp || 0), 0);
  const totalCr = llm.reduce((s, r) => s + Number(r.cr || 0), 0);

  const toolCount = tools.length;
  const toolErrs = tools.filter(r => r.status && !['completed', 'success'].includes(r.status)).length;
  const durs = [...llm.map(r => Number(r.dur || 0)), ...tools.map(r => Math.max(0, Number(r.dur || 0)))].filter(x => x > 0);

  return {
    llmCount,
    toolCount,
    llmErrorRate: llmCount > 0 ? Number((llmErrs / llmCount).toFixed(4)) : 0,
    toolErrorRate: toolCount > 0 ? Number((toolErrs / toolCount).toFixed(4)) : 0,
    cacheReadRatio: totalIn > 0 ? Number((totalCr / totalIn).toFixed(4)) : 1,
    p95DurationMs: Math.round(p95(durs)),
  };
}

export function evaluateCanaryBounds(baseline, post, { minSamples = 20 } = {}) {
  const regressions = [];
  const enoughTools = baseline.toolCount >= minSamples && post.toolCount >= minSamples;
  const enoughLlm = baseline.llmCount >= minSamples && post.llmCount >= minSamples;

  if (enoughTools && post.toolErrorRate > baseline.toolErrorRate + 0.05) {
    regressions.push(`tool_error_rate_degraded:${baseline.toolErrorRate}->${post.toolErrorRate}`);
  }
  if (enoughLlm && post.llmErrorRate > baseline.llmErrorRate + 0.05) {
    regressions.push(`llm_error_rate_degraded:${baseline.llmErrorRate}->${post.llmErrorRate}`);
  }
  if (enoughLlm && post.cacheReadRatio < baseline.cacheReadRatio - 0.12) {
    regressions.push(`cache_read_ratio_dropped:${baseline.cacheReadRatio}->${post.cacheReadRatio}`);
  }
  if ((enoughTools || enoughLlm) && baseline.p95DurationMs > 0 && post.p95DurationMs > baseline.p95DurationMs * 1.6 + 1500) {
    regressions.push(`p95_duration_spiked:${baseline.p95DurationMs}->${post.p95DurationMs}ms`);
  }

  return {
    healthy: regressions.length === 0,
    sufficientSamples: enoughTools || enoughLlm,
    regressions,
  };
}

export async function runCanaryWatch({
  dbPath = path.join(process.env.APPDATA || '', 'AGNT', 'Data', 'agnt.db'),
  canaryStatePath = DEFAULT_CANARY_STATE_PATH,
  graveyardPath = DEFAULT_GRAVEYARD_PATH,
  autoRevert = false,
  repoRoot = process.cwd(),
} = {}) {
  const nowMs = Date.now();
  const state = fs.existsSync(canaryStatePath)
    ? JSON.parse(fs.readFileSync(canaryStatePath, 'utf8'))
    : { armed: false, armedAtMs: nowMs - 24 * 3600 * 1000, windowHours: 24, baselineDays: 7, status: 'idle' };

  const anchorMs = state.armedAtMs || (nowMs - 24 * 3600 * 1000);
  const baseFrom = anchorMs - (state.baselineDays || 7) * 86400000;
  const postTo = Math.min(nowMs, anchorMs + (state.windowHours || 24) * 3600000);

  if (!fs.existsSync(dbPath)) {
    return { status: 'no_db', healthy: true, armed: Boolean(state.armed), regressions: [] };
  }

  const sqlite3 = require('sqlite3');
  const db = await new Promise((resolve, reject) => {
    const conn = new sqlite3.Database(dbPath, sqlite3.OPEN_READONLY, e => (e ? reject(e) : resolve(conn)));
  });

  try {
    const baseline = await computeWindowMetrics(db, baseFrom, anchorMs);
    const post = await computeWindowMetrics(db, anchorMs, postTo);
    const verdict = evaluateCanaryBounds(baseline, post);

    let reverted = false;
    if (state.armed && !verdict.healthy) {
      recordDeadEnd({
        wedge: 'live_canary',
        target: state.slug || state.commitSha || 'unknown',
        hypothesis: `canary:${state.commitSha}:${verdict.regressions.join('|')}`,
        minimalObstruction: `canary_regression:${verdict.regressions.join(',')}`,
        failingCaseIds: verdict.regressions,
      }, graveyardPath);

      if (autoRevert && state.commitSha) {
        const mainRoot = resolveMainRepoRoot(repoRoot);
        const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: mainRoot, encoding: 'utf8' }).trim();
        if (!dirty) {
          execFileSync('git', ['revert', '--no-edit', state.commitSha], { cwd: mainRoot, encoding: 'utf8' });
          reverted = true;
        }
      }
    }

    const updatedState = {
      ...state,
      lastCheckAt: new Date().toISOString(),
      baseline,
      post,
      healthy: verdict.healthy,
      regressions: verdict.regressions,
      reverted,
      status: !state.armed
        ? 'idle'
        : !verdict.healthy
          ? (reverted ? 'reverted' : 'degraded_alert')
          : (nowMs >= anchorMs + (state.windowHours || 24) * 3600000 ? 'graduated' : 'monitoring'),
    };
    if (fs.existsSync(canaryStatePath) || state.armed) {
      fs.mkdirSync(path.dirname(canaryStatePath), { recursive: true });
      fs.writeFileSync(canaryStatePath, JSON.stringify(updatedState, null, 2) + '\n', 'utf8');
    }

    return updatedState;
  } finally {
    db.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
  const autoRevert = process.argv.includes('--auto-revert');
  const report = await runCanaryWatch({ autoRevert });
  console.log(JSON.stringify(report, null, 2));
}
