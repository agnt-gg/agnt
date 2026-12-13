import { getLearningCoordinator } from './LearningCoordinator.js';
import { CACHE_TTL_MS, MAX_CACHE_ENTRIES, MAX_CACHE_TTL_MS, READ_ONLY_CAPABILITIES, RETRY_BACKOFF_MS, toolOutcome } from './learningContract.js';
import { hashInputPayload } from './TraceEvidenceExtractor.js';

const MAX_BACKOFF_MS = 2000;
const MAX_CACHED_VALUE_BYTES = 256 * 1024;
const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const readOnlyCache = new Map();

function cacheKeyFor(userId, capability, candidateHash, args) {
  return `${userId}:${capability}:${candidateHash}:${hashInputPayload(args)}`;
}

function getCachedResult(key, now) {
  const entry = readOnlyCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    readOnlyCache.delete(key);
    return null;
  }
  // Refresh LRU order
  readOnlyCache.delete(key);
  readOnlyCache.set(key, entry);
  return entry.value;
}

function setCachedResult(key, value, { now, ttlMs, maxEntries }) {
  const serializedSize = typeof value === 'string' ? value.length : JSON.stringify(value ?? '').length;
  if (serializedSize > MAX_CACHED_VALUE_BYTES) return;
  const boundedMax = Math.max(16, Math.min(256, Number(maxEntries) || MAX_CACHE_ENTRIES));
  const boundedTtl = Math.max(1000, Math.min(MAX_CACHE_TTL_MS, Number(ttlMs) || CACHE_TTL_MS));
  if (readOnlyCache.has(key)) readOnlyCache.delete(key);
  readOnlyCache.set(key, { value, expiresAt: now + boundedTtl });
  while (readOnlyCache.size > boundedMax * 4) {
    const oldest = readOnlyCache.keys().next().value;
    if (oldest === undefined) break;
    readOnlyCache.delete(oldest);
  }
}

export function invalidateReadOnlyCache(userId = null, capability = null) {
  if (!userId) {
    readOnlyCache.clear();
    return;
  }
  const prefix = capability ? `${userId}:${capability}:` : `${userId}:`;
  for (const key of readOnlyCache.keys()) {
    if (key.startsWith(prefix)) readOnlyCache.delete(key);
  }
}

async function resolveActivePolicies(service, userId, capability) {
  if (typeof service.policiesFor === 'function') {
    return service.policiesFor(userId, capability);
  }
  const single = await service.policyFor(userId, capability);
  return single ? [single] : [];
}

async function tryCacheHit({ service, userId, workId, executionId, callId, capability, args, cacheTrial, startedAt, assertCurrent }) {
  if (!cacheTrial || args === undefined) return { hit: false };
  const key = cacheKeyFor(userId, capability, cacheTrial.candidate_hash, args);
  const cached = getCachedResult(key, startedAt);
  if (cached === null) return { hit: false, key };
  await assertCurrent?.();
  try {
    await service.append(userId, workId, {
      eventKey: `exposure:${executionId}:${callId}`,
      type: 'policy_exposure',
      capability,
      trialId: cacheTrial.id,
      outcome: 'succeeded',
      occurredAt: startedAt,
      payload: { candidateHash: cacheTrial.candidate_hash, cacheHit: true },
    });
    await service.append(userId, workId, {
      eventKey: `call:${executionId}:${callId}`,
      type: 'tool_outcome',
      capability,
      outcome: 'succeeded',
      trialId: cacheTrial.id,
      occurredAt: startedAt,
      payload: { durationMs: 0, attempts: 0, recovered: false, cacheHit: true },
    });
  } catch (error) {
    console.error('[Learning] Cache exposure recording failed:', error.code || error.message);
  }
  return { hit: true, result: cached, key };
}

async function tryRetryPolicy({ service, userId, workId, executionId, callId, capability, retryTrial, first, startedAt, execute, assertCurrent, sleep }) {
  const actionType = retryTrial?.candidate?.action?.type;
  const canRetry = Boolean(
    retryTrial
    && (actionType === 'retry_read_only' || actionType === 'retry_read_only_backoff')
    && first.outcome === 'failed'
    && first.errorKind === retryTrial.candidate.when.error_kind
  );
  if (!canRetry) return null;

  let exposureRecorded = false;
  try {
    await service.append(userId, workId, {
      eventKey: `attempt:${executionId}:${callId}:1`,
      type: 'tool_attempt',
      capability,
      outcome: first.outcome,
      errorKind: first.errorKind,
      occurredAt: startedAt,
      payload: { attempts: 1 },
    });
    const exposure = await service.append(userId, workId, {
      eventKey: `exposure:${executionId}:${callId}`,
      type: 'policy_exposure',
      capability,
      trialId: retryTrial.id,
      outcome: first.outcome,
      errorKind: first.errorKind,
      occurredAt: startedAt,
      payload: { candidateHash: retryTrial.candidate_hash },
    });
    exposureRecorded = exposure.inserted;
  } catch (error) {
    console.error('[Learning] Retry not dispatched: exposure recording failed.', error.code || 'recording_failed');
  }

  let currentList = [];
  try { currentList = await resolveActivePolicies(service, userId, capability); } catch { console.error('[Learning] Retry not dispatched: policy recheck unavailable.'); }
  const current = currentList.find(p => p.id === retryTrial.id && p.candidate_hash === retryTrial.candidate_hash);
  if (!exposureRecorded || !current) return null;

  await assertCurrent?.();
  if (actionType === 'retry_read_only_backoff') {
    const delay = Math.max(0, Math.min(MAX_BACKOFF_MS, Number(retryTrial.candidate.action.backoff_ms) || RETRY_BACKOFF_MS));
    if (delay > 0) await sleep(delay);
  }
  let result, thrown = null;
  try { result = await execute(); } catch (error) { thrown = error; }
  return { result, thrown, outcome: toolOutcome(result, thrown), trialId: retryTrial.id };
}

/** Read-only policy runtime: bounded retry, backoff, and per-user result caching. */
export async function executeWithLearning({ userId, executionId, callId, capability, args, execute, coordinator, assertCurrent, sleep = defaultSleep }) {
  if (!userId || !executionId || !callId || !READ_ONLY_CAPABILITIES.includes(capability)) return execute();
  let service, work, policies;
  try {
    service = coordinator || await getLearningCoordinator();
    work = await service.work(userId, 'agent', executionId);
    policies = await resolveActivePolicies(service, userId, capability);
  } catch (error) {
    console.error('[Learning] Policy unavailable; using original execution:', error.code || error.message);
    return execute();
  }

  const cacheTrial = policies.find(p => p?.candidate?.action?.type === 'cache_read_only') || null;
  const retryTrial = policies.find(p => ['retry_read_only', 'retry_read_only_backoff'].includes(p?.candidate?.action?.type)) || null;
  const startedAt = service.clock();

  const cached = await tryCacheHit({ service, userId, workId: work.id, executionId, callId, capability, args, cacheTrial, startedAt, assertCurrent });
  if (cached.hit) return cached.result;

  let result, thrown;
  try { result = await execute(); } catch (error) { thrown = error; }
  const first = toolOutcome(result, thrown);
  let outcome = first;
  let attempts = 1;
  let activeTrialId = retryTrial?.id || cacheTrial?.id || null;

  const retried = await tryRetryPolicy({
    service, userId, workId: work.id, executionId, callId, capability,
    retryTrial, first, startedAt, execute, assertCurrent, sleep,
  });
  if (retried) {
    result = retried.result;
    thrown = retried.thrown;
    outcome = retried.outcome;
    attempts = 2;
    activeTrialId = retried.trialId;
  }

  if (cacheTrial && cached.key && !thrown && outcome.outcome === 'succeeded') {
    setCachedResult(cached.key, result, {
      now: service.clock(),
      ttlMs: cacheTrial.candidate.action.ttl_ms,
      maxEntries: cacheTrial.candidate.action.max_entries,
    });
  }

  try {
    await service.append(userId, work.id, {
      eventKey: `call:${executionId}:${callId}`,
      type: 'tool_outcome',
      capability,
      outcome: outcome.outcome,
      errorKind: outcome.errorKind,
      trialId: activeTrialId,
      occurredAt: startedAt,
      payload: {
        durationMs: Math.max(0, service.clock() - startedAt),
        attempts,
        recovered: first.outcome === 'failed' && outcome.outcome === 'succeeded',
        ...(cacheTrial ? { cacheHit: false } : {}),
      },
    });
  } catch (error) {
    console.error('[Learning] Outcome recording failed:', error.code || error.message);
  }
  if (thrown) throw thrown;
  return result;
}

/** Read existing rows into content-free evidence records. */
export async function observeExecution(sourceType, sourceId, userId, liveContext = null) {
  const { default: db, dbReady } = await import('../../models/database/index.js'); await dbReady;
  const get = (sql, args) => new Promise((resolve, reject) => db.get(sql, args, (error, row) => error ? reject(error) : resolve(row)));
  const all = (sql, args) => new Promise((resolve, reject) => db.all(sql, args, (error, rows) => error ? reject(error) : resolve(rows)));
  const service = await getLearningCoordinator();
  const table = sourceType === 'agent' ? 'agent_executions' : sourceType === 'workflow' ? 'workflow_executions' : 'goals';
  const source = await get(`SELECT * FROM ${table} WHERE id=? AND user_id=?`, [sourceId, userId]);
  if (!source) throw Object.assign(new Error('Execution unavailable'), { code: 'not_found' });
  const work = await service.work(userId, sourceType, sourceId);
  const rows = sourceType === 'agent'
    ? await all('SELECT * FROM agent_tool_executions WHERE execution_id=? ORDER BY start_time LIMIT 1000', [sourceId])
    : sourceType === 'workflow'
      ? await all('SELECT * FROM node_executions WHERE execution_id=? ORDER BY start_time LIMIT 1000', [sourceId])
      : [];
  for (const row of rows) {
    const capability = row.tool_name || `node:${row.node_id}`;
    const outcome = toolOutcome(row.output, row.error ? { message: row.error } : null, row.status || null);
    const occurredAt = Date.parse(row.start_time) || service.clock();
    await service.append(userId, work.id, {
      eventKey: `call:${sourceId}:${row.tool_call_id || row.id}`,
      type: 'tool_outcome',
      capability,
      outcome: outcome.outcome,
      errorKind: outcome.errorKind,
      occurredAt,
      payload: {
        attempts: 1,
        durationMs: Math.max(0, (Date.parse(row.end_time) || occurredAt) - occurredAt),
      },
    });
  }
  if (sourceType === 'agent') {
    await observeLlmTelemetry(get, service, userId, work.id, sourceId);
  }
  const state = ['validated', 'completed'].includes(source.status) ? 'completed'
    : ['paused', 'pending', 'needs_review'].includes(source.status) ? 'blocked'
      : ['failed', 'error'].includes(source.status) ? 'failed'
        : ['cancelled', 'stopped'].includes(source.status) ? 'cancelled'
          : source.status === 'interrupted' ? 'interrupted' : 'running';
  await service.finishWork(userId, work.id, state);
  if (liveContext && ['agent', 'goal'].includes(sourceType)) {
    const { recordExperience } = await import('./experience.js');
    await recordExperience(service, userId, work.id, sourceType, sourceId, state, rows, liveContext);
  }
  return { workId: work.id, observed: rows.length, state };
}

async function observeLlmTelemetry(get, service, userId, workId, executionId) {
  try {
    const hasLlm = await get("SELECT name FROM sqlite_master WHERE type='table' AND name='llm_calls'", []);
    if (!hasLlm) return;
    const agg = await get(
      `SELECT origin, model,
              COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens,
              COALESCE(SUM(cost_usd), 0) AS cost_usd,
              COALESCE(SUM(duration_ms), 0) AS duration_ms,
              MAX(ts) AS last_ts
       FROM llm_calls WHERE user_id=? AND execution_id=?`,
      [userId, executionId]
    );
    if (!agg || (!agg.tokens && !agg.cost_usd)) return;
    const capability = `llm:${String(agg.origin || 'agent').replace(/[^a-zA-Z0-9_.-]/g, '_')}`;
    await service.append(userId, workId, {
      eventKey: `llm:${executionId}`,
      type: 'tool_outcome',
      capability,
      outcome: 'succeeded',
      occurredAt: Date.parse(agg.last_ts) || service.clock(),
      payload: {
        attempts: 1,
        durationMs: Math.max(0, Math.round(Number(agg.duration_ms) || 0)),
        tokens: Math.max(0, Math.round(Number(agg.tokens) || 0)),
        costMicros: Math.max(0, Math.round((Number(agg.cost_usd) || 0) * 1e6)),
      },
    });
  } catch { /* optional table/telemetry */ }
}

/** Bounded, restartable reconciliation for producers that run in other processes. */
export async function reconcileLearningEvidence(limit = 50) {
  const { default: db, dbReady } = await import('../../models/database/index.js'); await dbReady;
  const service = await getLearningCoordinator();
  const all = (sql, args) => new Promise((resolve, reject) => db.all(sql, args, (error, rows) => error ? reject(error) : resolve(rows)));
  for (const [type, table, timeField] of [['agent', 'agent_executions', 'end_time'], ['workflow', 'workflow_executions', 'end_time'], ['goal', 'goals', 'updated_at']]) {
    const cursor = await service.get('SELECT * FROM learning_cursors WHERE source_type=?', [type]);
    if (!cursor) {
      await service.transaction(() => service.run('INSERT OR IGNORE INTO learning_cursors(source_type,last_seen_at) VALUES(?,?)', [type, new Date(service.clock()).toISOString()]));
      continue;
    }
    const rows = await all(
      `SELECT id,user_id,strftime('%Y-%m-%dT%H:%M:%fZ',${timeField}) AS observed_at FROM ${table}
        WHERE user_id IS NOT NULL AND ${timeField} IS NOT NULL AND status NOT IN ('running','executing','started','planning')
          AND (strftime('%Y-%m-%dT%H:%M:%fZ',${timeField})>? OR (strftime('%Y-%m-%dT%H:%M:%fZ',${timeField})=? AND id>?))
        ORDER BY observed_at,id LIMIT ?`,
      [cursor.last_seen_at, cursor.last_seen_at, cursor.last_id, limit]
    );
    for (const row of rows) {
      await observeExecution(type, row.id, row.user_id);
      await service.transaction(() => service.run('UPDATE learning_cursors SET last_seen_at=?,last_id=? WHERE source_type=?', [row.observed_at, row.id, type]));
    }
  }
}

const PROMOTED_GUIDANCE_CACHE = new Map();
const GUIDANCE_CACHE_TTL_MS = 60000;

/** Clears cached promoted prompt guidance for a user immediately on promote or revert. */
export function invalidatePromotedGuidance(userId) {
  if (!userId) return;
  for (const key of PROMOTED_GUIDANCE_CACHE.keys()) {
    if (key.startsWith(`${userId}:`)) PROMOTED_GUIDANCE_CACHE.delete(key);
  }
}

/**
 * Returns active promoted prompt_guidance strings for deterministic, cache-safe
 * injection at turn 1 (frozen per conversation in chatConfigs).
 */
export async function getActivePromotedGuidance(userId, origin = 'orchestrator', { coordinator = null, limit = 3, withIds = false } = {}) {
  if (!userId) return [];
  const normOrigin = String(origin || 'orchestrator').replace(/[^a-zA-Z0-9_.-]/g, '_');
  const cacheKey = `${userId}:${normOrigin}`;
  const now = Date.now();
  if (!coordinator) {
    const cached = PROMOTED_GUIDANCE_CACHE.get(cacheKey);
    if (cached && cached.expiresAt > now) return withIds ? cached.items : cached.items.map(item => item.text);
  }
  try {
    const service = coordinator || await getLearningCoordinator();
    const rows = await service.all(
      `SELECT id, patch_json FROM learning_proposals
       WHERE user_id = ? AND kind = 'prompt_patch' AND state = 'promoted'
         AND (capability = ? OR target_path LIKE ?)
       ORDER BY promoted_at DESC, updated_at DESC
       LIMIT ?`,
      [userId, `llm:${normOrigin}`, `agent_memory:orchestrator:${normOrigin}%`, Math.max(1, Math.min(5, Number(limit) || 3))]
    );
    const items = [];
    let totalChars = 0;
    for (const row of rows) {
      let patch;
      try { patch = row.patch_json ? JSON.parse(row.patch_json) : null; } catch { continue; }
      const text = String(patch?.guidanceText || '').trim();
      if (!text || text.length > 400) continue;
      if (totalChars + text.length > 900) break;
      items.push({ id: row.id, text });
      totalChars += text.length;
    }
    if (!coordinator) {
      PROMOTED_GUIDANCE_CACHE.set(cacheKey, { items, expiresAt: now + GUIDANCE_CACHE_TTL_MS });
    }
    return withIds ? items : items.map(item => item.text);
  } catch {
    return [];
  }
}
