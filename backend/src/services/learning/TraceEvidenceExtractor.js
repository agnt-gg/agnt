import { createHash } from 'node:crypto';
import { READ_ONLY_CAPABILITIES } from './learningContract.js';

const DAY_MS = 86400000;

function stableStringify(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

export function hashInputPayload(rawInput) {
  if (rawInput == null) return 'empty';
  let normalized = rawInput;
  if (typeof rawInput === 'string') {
    try { normalized = JSON.parse(rawInput); } catch { normalized = rawInput.trim(); }
  }
  return createHash('sha256').update(stableStringify(normalized)).digest('hex').slice(0, 24);
}

function safeJsonParse(raw) {
  if (raw == null || typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch { return raw; }
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export async function hasTable(coordinator, tableName) {
  if (!/^[a-zA-Z0-9_]+$/.test(tableName)) return false;
  const row = await coordinator.get(
    "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
    [tableName]
  );
  return Boolean(row);
}

/**
 * Extracts user-scoped tool or workflow-node traces for a capability so replay
 * and authoring operate on real recorded inputs, outputs, errors, and durations.
 */
export async function extractCapabilityTraces(coordinator, userId, { capability, errorKind = null, windowDays = 30, limit = 60 } = {}) {
  coordinator.assertUser(userId);
  const maxRows = Math.max(1, Math.min(200, Number(limit) || 60));
  const sinceIso = new Date(coordinator.clock() - Math.max(1, Number(windowDays) || 30) * DAY_MS).toISOString();

  if (capability.startsWith('node:')) {
    return extractWorkflowNodeTraces(coordinator, userId, capability.slice(5), { sinceIso, maxRows });
  }
  if (!(await hasTable(coordinator, 'agent_executions')) || !(await hasTable(coordinator, 'agent_tool_executions'))) {
    return { source: 'none', traces: [], traceIds: [], duplicateStats: null };
  }

  const rows = await coordinator.all(
    `SELECT ate.id, ate.execution_id, ate.tool_name, ate.start_time, ate.end_time,
            ate.status, ate.input, ate.output, ate.error, ae.agent_id, ae.agent_name, ae.model
     FROM agent_tool_executions ate
     JOIN agent_executions ae ON ae.id = ate.execution_id
     WHERE ae.user_id = ? AND ate.tool_name = ? AND ate.start_time >= ?
     ORDER BY ate.start_time DESC LIMIT ?`,
    [userId, capability, sinceIso, maxRows]
  );

  const traces = rows.map(row => {
    const startMs = Date.parse(row.start_time) || coordinator.clock();
    const endMs = Date.parse(row.end_time) || startMs;
    return {
      id: row.id,
      executionId: row.execution_id,
      agentId: row.agent_id || null,
      agentName: row.agent_name || null,
      model: row.model || null,
      capability: row.tool_name,
      status: row.status,
      occurredAt: startMs,
      durationMs: Math.max(0, endMs - startMs),
      inputKey: hashInputPayload(row.input),
      input: safeJsonParse(row.input),
      output: safeJsonParse(row.output),
      error: row.error || null,
    };
  });

  const inputCounts = new Map();
  let duplicateCalls = 0;
  let duplicateDurationMs = 0;
  const durations = [];
  for (const t of traces) {
    durations.push(t.durationMs);
    if (t.status === 'completed' || t.status === 'succeeded') {
      const seen = inputCounts.get(t.inputKey) || 0;
      if (seen > 0) {
        duplicateCalls++;
        duplicateDurationMs += t.durationMs;
      }
      inputCounts.set(t.inputKey, seen + 1);
    }
  }
  durations.sort((a, b) => a - b);

  const traceIds = [...new Set(traces.map(t => t.executionId).filter(Boolean))].slice(0, 15);
  const errorSamples = traces.filter(t => t.error).map(t => String(t.error).slice(0, 200)).slice(0, 5);
  const duplicateStats = {
    total: traces.length,
    uniqueInputs: inputCounts.size,
    duplicateCalls,
    duplicateRate: traces.length > 0 ? Number((duplicateCalls / traces.length).toFixed(4)) : 0,
    duplicateDurationMs,
    avgDurationMs: durations.length ? Math.round(durations.reduce((s, v) => s + v, 0) / durations.length) : 0,
    p95DurationMs: percentile(durations, 95),
  };

  return { source: 'agent_tool_executions', traces, traceIds, errorSamples, duplicateStats, filterErrorKind: errorKind };
}

async function extractWorkflowNodeTraces(coordinator, userId, nodeId, { sinceIso, maxRows }) {
  if (!(await hasTable(coordinator, 'workflow_executions')) || !(await hasTable(coordinator, 'node_executions'))) {
    return { source: 'none', traces: [], traceIds: [], workflow: null };
  }
  const rows = await coordinator.all(
    `SELECT ne.id, ne.execution_id, ne.node_id, ne.start_time, ne.end_time, ne.status,
            ne.input, ne.output, ne.error, we.workflow_id, we.workflow_name
     FROM node_executions ne
     JOIN workflow_executions we ON we.id = ne.execution_id
     WHERE we.user_id = ? AND ne.node_id = ? AND ne.start_time >= ?
     ORDER BY ne.start_time DESC LIMIT ?`,
    [userId, nodeId, sinceIso, maxRows]
  );

  let workflow = null;
  const workflowId = rows.find(r => r.workflow_id)?.workflow_id || null;
  if (workflowId && (await hasTable(coordinator, 'workflows'))) {
    const wfRow = await coordinator.get(
      'SELECT id, workflow_data, status, updated_at FROM workflows WHERE id = ? AND user_id = ?',
      [workflowId, userId]
    );
    if (wfRow) {
      const parsed = safeJsonParse(wfRow.workflow_data);
      const nodes = Array.isArray(parsed?.nodes) ? parsed.nodes : [];
      const targetNode = nodes.find(n => String(n.id) === String(nodeId)) || null;
      workflow = {
        id: wfRow.id,
        name: parsed?.name || rows[0]?.workflow_name || wfRow.id,
        status: wfRow.status,
        updatedAt: wfRow.updated_at,
        nodeCount: nodes.length,
        targetNode: targetNode ? { id: targetNode.id, type: targetNode.type || targetNode.data?.type || 'unknown', label: targetNode.text || targetNode.data?.label || targetNode.id } : null,
      };
    }
  }

  const traces = rows.map(row => {
    const startMs = Date.parse(row.start_time) || coordinator.clock();
    const endMs = Date.parse(row.end_time) || startMs;
    return {
      id: row.id,
      executionId: row.execution_id,
      workflowId: row.workflow_id,
      capability: `node:${row.node_id}`,
      status: row.status,
      occurredAt: startMs,
      durationMs: Math.max(0, endMs - startMs),
      inputKey: hashInputPayload(row.input),
      input: safeJsonParse(row.input),
      output: safeJsonParse(row.output),
      error: row.error || null,
    };
  });

  const traceIds = [...new Set(traces.map(t => t.executionId).filter(Boolean))].slice(0, 15);
  const errorSamples = traces.filter(t => t.error).map(t => String(t.error).slice(0, 200)).slice(0, 5);
  return { source: 'node_executions', traces, traceIds, errorSamples, workflow };
}

/**
 * Finds read-only capabilities with significant duplicate calls for this user,
 * returning exact measured cacheable call counts and estimated latency savings.
 */
export async function extractCacheableReadHotspots(coordinator, userId, { windowDays = 14, minCalls = 6, minDuplicateRate = 0.1, ttlMs = 120000 } = {}) {
  coordinator.assertUser(userId);
  if (!(await hasTable(coordinator, 'agent_executions')) || !(await hasTable(coordinator, 'agent_tool_executions'))) {
    return [];
  }
  const sinceIso = new Date(coordinator.clock() - Math.max(1, Number(windowDays) || 14) * DAY_MS).toISOString();
  const placeholders = READ_ONLY_CAPABILITIES.map(() => '?').join(',');
  // Bounded recent slice so mining stays fast even on 100k+ historical tool executions
  const rows = await coordinator.all(
    `SELECT ate.tool_name AS capability, ate.start_time, ate.end_time, ate.input
     FROM agent_tool_executions ate
     JOIN agent_executions ae ON ae.id = ate.execution_id
     WHERE ae.user_id = ?
       AND ate.tool_name IN (${placeholders})
       AND ate.status IN ('completed', 'succeeded')
       AND ate.start_time >= ?
     ORDER BY ate.start_time DESC
     LIMIT 1200`,
    [userId, ...READ_ONLY_CAPABILITIES, sinceIso]
  );

  const byCap = new Map();
  for (const row of rows) {
    const list = byCap.get(row.capability) || [];
    const startMs = Date.parse(row.start_time) || 0;
    const endMs = Date.parse(row.end_time) || startMs;
    list.push({ startMs, durationMs: Math.max(10, endMs - startMs), inputKey: hashInputPayload(row.input) });
    byCap.set(row.capability, list);
  }

  const out = [];
  const boundedTtl = Math.max(5000, Math.min(120000, Number(ttlMs) || 120000));
  for (const [capability, calls] of byCap.entries()) {
    if (calls.length < minCalls) continue;
    // Replay chronologically to measure real within-TTL cache hits
    calls.sort((a, b) => a.startMs - b.startMs);
    const lastSeen = new Map();
    let withinTtlHits = 0;
    let savedMs = 0;
    let totalDurationMs = 0;
    for (const c of calls) {
      totalDurationMs += c.durationMs;
      const prev = lastSeen.get(c.inputKey);
      if (prev !== undefined && Math.abs(c.startMs - prev) <= boundedTtl) {
        withinTtlHits++;
        savedMs += Math.max(0, c.durationMs - 1);
      } else {
        lastSeen.set(c.inputKey, c.startMs);
      }
    }
    const duplicateRate = calls.length > 0 ? withinTtlHits / calls.length : 0;
    if (withinTtlHits < 2 || duplicateRate < minDuplicateRate) continue;
    out.push({
      capability,
      totalCalls: calls.length,
      uniqueInputs: lastSeen.size,
      duplicateCalls: withinTtlHits,
      duplicateRate: Number(duplicateRate.toFixed(4)),
      avgDurationMs: Math.round(totalDurationMs / calls.length),
      estimatedSavedMs: Math.round(savedMs),
      recommendedTtlMs: boundedTtl,
    });
  }
  return out.sort((a, b) => b.estimatedSavedMs - a.estimatedSavedMs || b.duplicateCalls - a.duplicateCalls);
}

/**
 * Mines real LLM spend, token volume, latency, and prompt-cache efficiency
 * from llm_calls strictly scoped to userId.
 */
export async function extractLlmCostHotspots(coordinator, userId, { windowDays = 14, limit = 10 } = {}) {
  coordinator.assertUser(userId);
  if (!(await hasTable(coordinator, 'llm_calls'))) return [];
  const sinceIso = new Date(coordinator.clock() - Math.max(1, Number(windowDays) || 14) * DAY_MS).toISOString();
  const maxRows = Math.max(1, Math.min(50, Number(limit) || 10));
  const rows = await coordinator.all(
    `SELECT origin, provider, model,
            COUNT(*) AS calls,
            COALESCE(SUM(input_tokens), 0) AS input_tokens,
            COALESCE(SUM(output_tokens), 0) AS output_tokens,
            COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
            COALESCE(SUM(cost_usd), 0) AS cost_usd,
            COALESCE(AVG(duration_ms), 0) AS avg_duration_ms
     FROM llm_calls
     WHERE user_id = ? AND ts >= ? AND status = 'ok'
     GROUP BY origin, provider, model
     HAVING COUNT(*) >= 3 AND (COALESCE(SUM(input_tokens + output_tokens), 0) >= 2000 OR COALESCE(SUM(cost_usd), 0) >= 0.01)
     ORDER BY cost_usd DESC, input_tokens DESC
     LIMIT ?`,
    [userId, sinceIso, maxRows]
  );

  return rows.map(row => {
    const inputTokens = Number(row.input_tokens) || 0;
    const outputTokens = Number(row.output_tokens) || 0;
    const cacheReadTokens = Number(row.cache_read_tokens) || 0;
    const totalTokens = inputTokens + outputTokens;
    const cacheHitRatio = inputTokens > 0 ? Number(Math.min(1, cacheReadTokens / inputTokens).toFixed(4)) : 0;
    return {
      origin: row.origin,
      provider: row.provider,
      model: row.model,
      calls: Number(row.calls) || 0,
      inputTokens,
      outputTokens,
      totalTokens,
      cacheReadTokens,
      cacheHitRatio,
      costUsd: Number((Number(row.cost_usd) || 0).toFixed(4)),
      costMicros: Math.round((Number(row.cost_usd) || 0) * 1e6),
      avgDurationMs: Math.round(Number(row.avg_duration_ms) || 0),
    };
  });
}

/**
 * Fetches recent user-owned execution IDs matching an LLM origin/model hotspot
 * so prompt optimization proposals cite verifiable trace IDs.
 */
export async function extractLlmHotspotTraces(coordinator, userId, { origin, model, windowDays = 14, limit = 15 } = {}) {
  coordinator.assertUser(userId);
  if (!(await hasTable(coordinator, 'llm_calls'))) return [];
  const sinceIso = new Date(coordinator.clock() - Math.max(1, Number(windowDays) || 14) * DAY_MS).toISOString();
  const rows = await coordinator.all(
    `SELECT id, execution_id, origin, provider, model, input_tokens, output_tokens, cache_read_tokens, cost_usd, duration_ms, ts
     FROM llm_calls
     WHERE user_id = ? AND origin = ? AND model = ? AND ts >= ?
     ORDER BY input_tokens DESC, duration_ms DESC
     LIMIT ?`,
    [userId, origin, model, sinceIso, Math.max(1, Math.min(50, Number(limit) || 15))]
  );
  return rows;
}
