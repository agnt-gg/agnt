import { createHash } from 'node:crypto';
import { CACHE_TTL_MS, toolOutcome } from './learningContract.js';
import { evaluateCaseQuality, evaluateReplayGate } from './QualityGate.js';
import { extractCapabilityTraces } from './TraceEvidenceExtractor.js';

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function deterministicUnit(seed) {
  const hex = createHash('sha256').update(String(seed)).digest('hex').slice(0, 8);
  return parseInt(hex, 16) / 0xffffffff;
}

function defaultErrorMessage(errorKind) {
  if (errorKind === 'timeout') return 'ETIMEDOUT';
  if (errorKind === 'unavailable') return '503 service unavailable';
  if (errorKind === 'rate_limit') return '429 rate limit exceeded';
  if (errorKind === 'authentication') return '401 unauthorized';
  if (errorKind === 'permission') return '403 permission denied';
  if (errorKind === 'missing_resource') return 'ENOENT not found';
  if (errorKind === 'invalid_input') return 'validation invalid argument';
  return 'execution failed';
}

function createCaseStub(testCase) {
  const script = Array.isArray(testCase.attemptsScript) && testCase.attemptsScript.length
    ? testCase.attemptsScript
    : [{ outcome: testCase.baselineOutcome || 'succeeded', errorKind: testCase.baselineErrorKind || null, output: testCase.output, durationMs: testCase.durationMs || 100, tokens: testCase.tokens || 0 }];

  const state = { calls: 0, totalDurationMs: 0, totalTokens: 0 };
  return {
    get calls() { return state.calls; },
    get totalDurationMs() { return state.totalDurationMs; },
    get totalTokens() { return state.totalTokens; },
    async invoke() {
      const idx = Math.min(state.calls, script.length - 1);
      const step = script[idx];
      state.calls += 1;
      state.totalDurationMs += Math.max(0, Number(step.durationMs) || 0);
      state.totalTokens += Math.max(0, Number(step.tokens) || 0);
      if (step.throwError) {
        throw new Error(step.throwError);
      }
      if (step.output !== undefined) return step.output;
      if (step.outcome === 'failed' || step.outcome === 'blocked') {
        return {
          success: false,
          status: step.outcome === 'blocked' ? 'blocked' : 'failed',
          error: defaultErrorMessage(step.errorKind),
        };
      }
      return { success: true, data: { caseId: testCase.id, capability: testCase.capability, status: 'ok' } };
    },
  };
}

async function selectReplayHistoryRows(coordinator, userId, capability, errorKind, maxRows) {
  const recentQuery = `SELECT id, work_id, capability, outcome, error_kind, occurred_at, payload_json
     FROM learning_events
     WHERE user_id=? AND type='tool_outcome' AND capability=? AND outcome IN ('succeeded','failed','blocked')
     ORDER BY occurred_at DESC LIMIT ?`;
  if (!errorKind) {
    return coordinator.all(recentQuery, [userId, capability, maxRows]);
  }
  const failureCap = Math.max(1, Math.floor(maxRows / 2));
  const [targetFailures, recentRows] = await Promise.all([
    coordinator.all(
      `SELECT id, work_id, capability, outcome, error_kind, occurred_at, payload_json
       FROM learning_events
       WHERE user_id=? AND type='tool_outcome' AND capability=? AND error_kind=? AND outcome IN ('failed','blocked')
       ORDER BY occurred_at DESC LIMIT ?`,
      [userId, capability, errorKind, failureCap]
    ),
    coordinator.all(recentQuery, [userId, capability, maxRows]),
  ]);
  const seen = new Set();
  const merged = [];
  for (const row of [...targetFailures, ...recentRows]) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    merged.push(row);
    if (merged.length >= maxRows) break;
  }
  return merged;
}

/**
 * Builds a deterministic, side-effect-free replay suite from recorded history.
 */
export async function buildReplaySuiteFromHistory(coordinator, userId, { capability, errorKind = null, limit = 50, recoveryProbability = 0.85 } = {}) {
  coordinator.assertUser(userId);
  const maxRows = Math.max(1, Math.min(200, Number(limit) || 50));
  const rows = await selectReplayHistoryRows(coordinator, userId, capability, errorKind, maxRows);

  const cases = rows.map(row => {
    const payload = row.payload_json ? JSON.parse(row.payload_json) : {};
    const durationMs = Number(payload.durationMs) || 120;
    const tokens = Number(payload.tokens) || 0;
    const isTransientFailure = row.outcome === 'failed' && (!errorKind || row.error_kind === errorKind) && ['timeout', 'unavailable', 'rate_limit'].includes(row.error_kind);
    const recoversOnRetry = isTransientFailure && deterministicUnit(`${row.id}:${row.work_id}`) < recoveryProbability;
    const attemptsScript = row.outcome === 'succeeded'
      ? [{ outcome: 'succeeded', errorKind: null, durationMs, tokens, output: { success: true, caseId: row.id, capability: row.capability } }]
      : recoversOnRetry
        ? [
            { outcome: 'failed', errorKind: row.error_kind, durationMs },
            { outcome: 'succeeded', errorKind: null, durationMs: Math.round(durationMs * 0.7), tokens, output: { success: true, caseId: row.id, capability: row.capability, recovered: true } },
          ]
        : [
            { outcome: row.outcome, errorKind: row.error_kind, durationMs },
            { outcome: row.outcome, errorKind: row.error_kind, durationMs },
          ];
    return {
      id: row.id,
      workId: row.work_id,
      capability: row.capability,
      baselineOutcome: row.outcome,
      baselineErrorKind: row.error_kind,
      occurredAt: row.occurred_at,
      durationMs,
      tokens,
      attemptsScript,
      contract: { validJson: true, nonEmpty: true },
    };
  });

  return {
    capability,
    errorKind,
    builtAt: coordinator.clock(),
    cases,
  };
}

/**
 * Builds a replay suite from real recorded agent_tool_executions or node_executions
 * preserving chronological order and input hashes for cache_read_only & workflow replay.
 */
export async function buildReplaySuiteFromTraces(coordinator, userId, { capability, errorKind = null, windowDays = 30, limit = 80, recoveryProbability = 0.85 } = {}) {
  const extracted = await extractCapabilityTraces(coordinator, userId, { capability, errorKind, windowDays, limit });
  if (!extracted.traces.length) {
    return buildReplaySuiteFromHistory(coordinator, userId, { capability, errorKind, limit, recoveryProbability });
  }
  const chronological = [...extracted.traces].reverse();
  const cases = chronological.map(trace => {
    const parsed = toolOutcome(trace.output, trace.error ? { message: trace.error } : null, trace.status);
    const baseOutput = parsed.outcome === 'succeeded'
      ? (trace.output && typeof trace.output === 'object' ? { success: true, ...trace.output } : { success: true, value: String(trace.output ?? 'ok').slice(0, 500) })
      : { success: false, error: trace.error || defaultErrorMessage(parsed.errorKind) };
    const recovers = parsed.outcome === 'failed' && deterministicUnit(`${trace.id}:${trace.executionId}`) < recoveryProbability;
    const attemptsScript = parsed.outcome === 'succeeded'
      ? [{ outcome: 'succeeded', errorKind: null, durationMs: Math.max(10, trace.durationMs || 50), output: baseOutput }]
      : recovers
        ? [
            { outcome: 'failed', errorKind: parsed.errorKind, durationMs: Math.max(10, trace.durationMs || 50), output: baseOutput },
            { outcome: 'succeeded', errorKind: null, durationMs: Math.max(10, Math.round((trace.durationMs || 50) * 0.7)), output: { success: true, recovered: true, traceId: trace.id } },
          ]
        : [
            { outcome: parsed.outcome, errorKind: parsed.errorKind, durationMs: Math.max(10, trace.durationMs || 50), output: baseOutput },
            { outcome: parsed.outcome, errorKind: parsed.errorKind, durationMs: Math.max(10, trace.durationMs || 50), output: baseOutput },
          ];
    return {
      id: trace.id,
      executionId: trace.executionId,
      capability: trace.capability,
      inputKey: trace.inputKey,
      occurredAt: trace.occurredAt,
      baselineOutcome: parsed.outcome,
      baselineErrorKind: parsed.errorKind,
      durationMs: Math.max(10, trace.durationMs || 50),
      attemptsScript,
      contract: { validJson: true, nonEmpty: true },
    };
  });
  return {
    capability,
    errorKind,
    source: extracted.source,
    traceIds: extracted.traceIds,
    builtAt: coordinator.clock(),
    cases,
  };
}

/**
 * Candidate executor for learning policies (retry_read_only, retry_read_only_backoff, cache_read_only).
 */
export function createPolicyReplayExecutor(candidate) {
  const actionType = candidate?.action?.type;
  const targetCap = candidate?.when?.capability;
  const targetErr = candidate?.when?.error_kind;
  const backoffMs = actionType === 'retry_read_only_backoff' ? (Number(candidate?.action?.backoff_ms) || 500) : 0;
  const ttlMs = actionType === 'cache_read_only' ? (Number(candidate?.action?.ttl_ms) || CACHE_TTL_MS) : 0;
  const cache = new Map();

  return async (testCase, stub) => {
    if (actionType === 'cache_read_only' && testCase.capability === targetCap && testCase.inputKey) {
      const hit = cache.get(testCase.inputKey);
      const nowMs = Number(testCase.occurredAt) || 0;
      const withinTtl = hit && (!nowMs || !hit.at || Math.abs(nowMs - hit.at) <= ttlMs);
      if (withinTtl) {
        return {
          outcome: 'succeeded',
          errorKind: null,
          output: hit.output,
          durationMs: 1,
          tokens: 0,
          attempts: 0,
          cacheHit: true,
        };
      }
    }

    let output, thrown;
    try { output = await stub.invoke(); } catch (err) { thrown = err; }
    let parsed = toolOutcome(output, thrown);
    let extraMs = 0;

    if (
      testCase.capability === targetCap
      && parsed.outcome === 'failed'
      && parsed.errorKind === targetErr
      && (actionType === 'retry_read_only' || actionType === 'retry_read_only_backoff')
    ) {
      extraMs += backoffMs;
      thrown = null;
      try { output = await stub.invoke(); } catch (err) { thrown = err; }
      parsed = toolOutcome(output, thrown);
    }

    if (actionType === 'cache_read_only' && testCase.capability === targetCap && testCase.inputKey && parsed.outcome === 'succeeded') {
      cache.set(testCase.inputKey, { output, at: Number(testCase.occurredAt) || 0 });
    }

    return {
      outcome: parsed.outcome,
      errorKind: parsed.errorKind,
      output,
      durationMs: stub.totalDurationMs + extraMs,
      tokens: stub.totalTokens,
      attempts: stub.calls,
    };
  };
}

/**
 * Default baseline executor: invokes the stub once with no policy intervention.
 */
export async function defaultBaselineExecutor(_testCase, stub) {
  let output, thrown;
  try { output = await stub.invoke(); } catch (err) { thrown = err; }
  const parsed = toolOutcome(output, thrown);
  return {
    outcome: parsed.outcome,
    errorKind: parsed.errorKind,
    output,
    durationMs: stub.totalDurationMs,
    tokens: stub.totalTokens,
    attempts: stub.calls,
  };
}

/**
 * Runs a deterministic paired causal replay comparing baselineExecutor vs
 * candidateExecutor across every case in a replay suite, then gates the
 * outcome through QualityGate to block regressions and Goodharting.
 */
export async function runCausalReplay({
  suite,
  baselineExecutor = defaultBaselineExecutor,
  candidateExecutor,
  thresholds = {},
}) {
  if (!suite || !Array.isArray(suite.cases)) {
    throw new Error('invalid_replay_suite');
  }
  if (typeof candidateExecutor !== 'function') {
    throw new Error('candidate_executor_required');
  }

  const caseReports = [];
  const baseDurations = [];
  const candDurations = [];
  let baseFailed = 0;
  let candFailed = 0;
  let totalDurationBeforeMs = 0;
  let totalDurationAfterMs = 0;
  let totalTokensBefore = 0;
  let totalTokensAfter = 0;

  for (const testCase of suite.cases) {
    const baseStub = createCaseStub(testCase);
    const candStub = createCaseStub(testCase);

    const baseline = await baselineExecutor(testCase, baseStub);
    const candidate = await candidateExecutor(testCase, candStub);
    const quality = evaluateCaseQuality(baseline, candidate, testCase.contract || {});

    if (baseline.outcome !== 'succeeded') baseFailed++;
    if (candidate.outcome !== 'succeeded') candFailed++;
    const bMs = Math.max(0, Number(baseline.durationMs) || 0);
    const cMs = Math.max(0, Number(candidate.durationMs) || 0);
    const bTok = Math.max(0, Number(baseline.tokens) || 0);
    const cTok = Math.max(0, Number(candidate.tokens) || 0);

    baseDurations.push(bMs);
    candDurations.push(cMs);
    totalDurationBeforeMs += bMs;
    totalDurationAfterMs += cMs;
    totalTokensBefore += bTok;
    totalTokensAfter += cTok;

    caseReports.push({
      caseId: testCase.id,
      capability: testCase.capability,
      baseline: { outcome: baseline.outcome, errorKind: baseline.errorKind, durationMs: bMs, tokens: bTok },
      candidate: { outcome: candidate.outcome, errorKind: candidate.errorKind, durationMs: cMs, tokens: cTok },
      quality,
    });
  }

  baseDurations.sort((a, b) => a - b);
  candDurations.sort((a, b) => a - b);
  const n = caseReports.length;
  const failureRateBefore = n > 0 ? Number((baseFailed / n).toFixed(4)) : 0;
  const failureRateAfter = n > 0 ? Number((candFailed / n).toFixed(4)) : 0;
  const failureRateDelta = Number((failureRateBefore - failureRateAfter).toFixed(4));

  const metrics = {
    cases: n,
    failedBefore: baseFailed,
    failedAfter: candFailed,
    failureRateBefore,
    failureRateAfter,
    failureRateDelta,
    p50BeforeMs: percentile(baseDurations, 50),
    p50AfterMs: percentile(candDurations, 50),
    p95BeforeMs: percentile(baseDurations, 95),
    p95AfterMs: percentile(candDurations, 95),
    totalDurationBeforeMs,
    totalDurationAfterMs,
    latencyReductionPct: totalDurationBeforeMs > 0
      ? Number((((totalDurationBeforeMs - totalDurationAfterMs) / totalDurationBeforeMs) * 100).toFixed(2))
      : 0,
    totalTokensBefore,
    totalTokensAfter,
    tokenReductionPct: totalTokensBefore > 0
      ? Number((((totalTokensBefore - totalTokensAfter) / totalTokensBefore) * 100).toFixed(2))
      : 0,
  };

  const gate = evaluateReplayGate(caseReports, metrics, thresholds);
  const replayHash = createHash('sha256')
    .update(JSON.stringify({ capability: suite.capability || null, metrics, verdict: gate.verdict, counterexamples: gate.counterexamples }))
    .digest('hex');

  return {
    method: 'causal_paired_replay',
    verdict: gate.verdict,
    passed: gate.passed,
    replayHash,
    metrics,
    gate,
    counterexamples: gate.counterexamples,
  };
}
