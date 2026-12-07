import { hash, toolOutcome, RETRY_BACKOFF_MS } from './learningContract.js';
import { evaluateCaseQuality, evaluateReplayGate } from './QualityGate.js';

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function pctReduction(before, after) {
  if (!Number.isFinite(before) || before <= 0) return 0;
  return Number((((before - after) / before) * 100).toFixed(2));
}

/**
 * Deterministic stub runner for one replay case: serves scripted attempts
 * with zero external I/O so baseline and candidate see identical conditions.
 */
function createCaseStub(testCase) {
  const script = Array.isArray(testCase.attemptsScript) && testCase.attemptsScript.length > 0
    ? testCase.attemptsScript
    : [{
      outcome: testCase.baselineOutcome || 'succeeded',
      errorKind: testCase.baselineErrorKind || null,
      durationMs: testCase.baselineDurationMs ?? 50,
      tokens: testCase.baselineTokens ?? 0,
      output: testCase.baselineOutput ?? { success: true, data: 'ok' },
    }];
  let index = 0;
  let totalDurationMs = 0;
  let totalTokens = 0;
  return {
    get calls() { return index; },
    get totalDurationMs() { return totalDurationMs; },
    get totalTokens() { return totalTokens; },
    async invoke() {
      const step = script[Math.min(index, script.length - 1)];
      index++;
      totalDurationMs += Math.max(0, Number(step.durationMs) || 0);
      totalTokens += Math.max(0, Number(step.tokens) || 0);
      if (step.throws) {
        const err = new Error(step.error || step.errorKind || 'error');
        err.code = step.errorKind || undefined;
        throw err;
      }
      return step.output !== undefined
        ? step.output
        : (step.outcome === 'failed'
          ? { success: false, error: step.error || step.errorKind || 'failed' }
          : { success: true, data: 'ok' });
    },
    addOverhead(ms = 0, tokens = 0) {
      totalDurationMs += Math.max(0, Number(ms) || 0);
      totalTokens += Math.max(0, Number(tokens) || 0);
    },
  };
}

/**
 * Builds a deterministic replay suite from recorded learning events for an
 * account and capability. Events are content-free, so structural contracts
 * reflect recorded outcomes, error kinds, durations, and token counts.
 */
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

export async function buildReplaySuiteFromHistory(coordinator, userId, { capability, errorKind = null, limit = 50, recoveryProbability = 0.85 } = {}) {
  coordinator.assertUser(userId);
  const maxRows = Math.max(1, Math.min(200, Number(limit) || 50));
  const rows = await selectReplayHistoryRows(coordinator, userId, capability, errorKind, maxRows);
  const cases = rows.map((row, idx) => {
    const payload = JSON.parse(row.payload_json || '{}');
    const durationMs = Math.max(1, Number(payload.durationMs) || 40);
    const tokens = Math.max(0, Number(payload.tokens) || 0);
    const isTargetTransient = row.outcome === 'failed'
      && (errorKind ? row.error_kind === errorKind : ['timeout', 'unavailable', 'rate_limit'].includes(row.error_kind));
    // Deterministic hash-seeded second-attempt outcome for recorded transient failures
    const seedByte = parseInt(hash([row.id, idx]).slice(0, 2), 16) / 255;
    const recoversOnRetry = isTargetTransient && seedByte <= recoveryProbability;

    const firstStep = row.outcome === 'succeeded'
      ? { outcome: 'succeeded', durationMs, tokens, output: { success: true, capability, ref: row.id } }
      : { outcome: row.outcome, errorKind: row.error_kind || 'other', durationMs, tokens, output: { success: false, error: row.error_kind || 'other' } };
    const secondStep = recoversOnRetry
      ? { outcome: 'succeeded', durationMs: Math.max(1, Math.round(durationMs * 0.7)), tokens, output: { success: true, capability, ref: row.id, recovered: true } }
      : firstStep;

    return {
      id: `trace:${row.id}`,
      capability: row.capability,
      baselineOutcome: row.outcome,
      baselineErrorKind: row.error_kind || null,
      baselineDurationMs: durationMs,
      baselineTokens: tokens,
      attemptsScript: isTargetTransient ? [firstStep, secondStep] : [firstStep],
      contract: { validJson: true, nonEmpty: true, preserveKeys: true },
    };
  });
  return {
    capability,
    errorKind,
    suiteHash: hash(cases.map(c => ({ id: c.id, capability: c.capability, baselineOutcome: c.baselineOutcome, baselineErrorKind: c.baselineErrorKind }))),
    cases,
  };
}

/**
 * Generates a replay executor for a canonical learning policy candidate.
 */
export function createPolicyReplayExecutor(candidate) {
  const actionType = candidate?.action?.type;
  const targetError = candidate?.when?.error_kind;
  const targetCap = candidate?.when?.capability;

  return async (testCase, stub) => {
    let output, thrown;
    try { output = await stub.invoke(); } catch (err) { thrown = err; }
    let parsed = toolOutcome(output, thrown);

    const shouldRetry = (actionType === 'retry_read_only' || actionType === 'retry_read_only_backoff')
      && (!targetCap || testCase.capability === targetCap)
      && parsed.outcome === 'failed'
      && (!targetError || parsed.errorKind === targetError);

    if (shouldRetry) {
      if (actionType === 'retry_read_only_backoff') {
        stub.addOverhead(Number(candidate.action.backoff_ms) || RETRY_BACKOFF_MS, 0);
      }
      thrown = null;
      try { output = await stub.invoke(); } catch (err) { thrown = err; }
      parsed = toolOutcome(output, thrown);
    }

    return {
      outcome: parsed.outcome,
      errorKind: parsed.errorKind,
      output,
      durationMs: stub.totalDurationMs,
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
    latencyReductionPct: pctReduction(totalDurationBeforeMs, totalDurationAfterMs),
    totalTokensBefore,
    totalTokensAfter,
    tokenReductionPct: pctReduction(totalTokensBefore, totalTokensAfter),
  };

  const gate = evaluateReplayGate(caseReports, metrics, thresholds);
  const suiteHash = suite.suiteHash || hash(suite.cases.map(c => c.id));
  const replayHash = hash({ suiteHash, metrics, verdict: gate.verdict });

  return {
    method: 'causal_paired_replay',
    suiteHash,
    replayHash,
    metrics,
    gate,
    verdict: gate.verdict,
    passed: gate.passed,
    counterexamples: gate.counterexamples,
  };
}
