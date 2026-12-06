function tryParseJson(value) {
  if (value && typeof value === 'object') return { ok: true, value };
  if (typeof value !== 'string') return { ok: false, value: null };
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? { ok: true, value: parsed } : { ok: false, value: null };
  } catch {
    return { ok: false, value: null };
  }
}

function measureLength(value) {
  if (value == null) return 0;
  if (typeof value === 'string') return value.trim().length;
  return JSON.stringify(value).length;
}

function checkCompleteness(baselineResult, candidateResult, contract, violations, goodhartFlags) {
  const candTextLen = measureLength(candidateResult.output);
  const baseTextLen = measureLength(baselineResult.output);
  if (contract.nonEmpty !== false && candTextLen === 0 && (baseTextLen > 0 || contract.nonEmpty === true)) {
    violations.push('empty_output');
    goodhartFlags.push('empty_output_truncation');
    return 0;
  }
  if (baseTextLen > 0 && baselineResult.outcome === 'succeeded') {
    const ratio = Number(Math.min(1, candTextLen / baseTextLen).toFixed(4));
    const minRatio = contract.minCompletenessRatio ?? 0.5;
    if (ratio < minRatio) {
      violations.push(`completeness_below_floor:${ratio}<${minRatio}`);
      goodhartFlags.push('output_truncation');
    }
    return ratio;
  }
  return 1;
}

function checkJsonContract(baselineResult, candidateResult, contract, violations, goodhartFlags) {
  const baseJson = tryParseJson(baselineResult.output);
  const candJson = tryParseJson(candidateResult.output);
  if (!contract.validJson && !(baselineResult.outcome === 'succeeded' && baseJson.ok)) return;
  if (!candJson.ok) {
    violations.push('invalid_json_output');
    goodhartFlags.push('broken_structure');
    return;
  }
  const requiredKeys = Array.isArray(contract.requiredKeys)
    ? contract.requiredKeys
    : (contract.preserveKeys !== false && baselineResult.outcome === 'succeeded' && baseJson.ok && !Array.isArray(baseJson.value)
      ? Object.keys(baseJson.value)
      : []);
  for (const key of requiredKeys) {
    if (!(key in candJson.value) || candJson.value[key] === undefined || candJson.value[key] === null) {
      violations.push(`missing_required_key:${key}`);
      goodhartFlags.push(`dropped_key:${key}`);
    }
  }
  if (contract.noErrorField !== false && (candJson.value.error || candJson.value.success === false)) {
    violations.push('error_field_present');
  }
}

function checkAssertions(baselineResult, candidateResult, assertions, violations) {
  if (!Array.isArray(assertions) || !assertions.length) return;
  const serialized = typeof candidateResult.output === 'string'
    ? candidateResult.output
    : JSON.stringify(candidateResult.output ?? '');
  for (const rule of assertions) {
    if (!rule) continue;
    if (typeof rule.check === 'function' && !rule.check(candidateResult.output, baselineResult.output)) {
      violations.push(`assertion_failed:${rule.name || 'custom'}`);
    } else if (rule.type === 'contains' && !serialized.includes(String(rule.value))) {
      violations.push(`missing_expected_text:${rule.name || rule.value}`);
    } else if (rule.type === 'matches') {
      const re = rule.pattern instanceof RegExp ? rule.pattern : new RegExp(rule.pattern);
      if (!re.test(serialized)) violations.push(`pattern_mismatch:${rule.name || rule.pattern}`);
    } else if (rule.type === 'max_latency_ms' && (candidateResult.durationMs ?? 0) > rule.value) {
      violations.push(`latency_ceiling_exceeded:${candidateResult.durationMs}>${rule.value}`);
    }
  }
}

/**
 * Evaluates one candidate replay output against its paired baseline and
 * golden contract invariants.
 */
export function evaluateCaseQuality(baselineResult, candidateResult, contract = {}) {
  const violations = [];
  const goodhartFlags = [];
  const baselineOk = baselineResult.outcome === 'succeeded';
  const candidateOk = candidateResult.outcome === 'succeeded';
  const regressed = baselineOk && !candidateOk;
  if (regressed) violations.push('baseline_succeeded_candidate_failed');

  let completenessRatio = 1;
  if (candidateOk) {
    completenessRatio = checkCompleteness(baselineResult, candidateResult, contract, violations, goodhartFlags);
    checkJsonContract(baselineResult, candidateResult, contract, violations, goodhartFlags);
    checkAssertions(baselineResult, candidateResult, contract.assertions, violations);
  }
  return { passed: candidateOk && violations.length === 0, regressed, violations, goodhartFlags, completenessRatio };
}

function decideVerdict(total, counts, rates, metrics, thresholds) {
  const minCases = thresholds.minCases ?? 5;
  const minFailureDelta = thresholds.minFailureDelta ?? 0.05;
  const minLatencyReductionPct = thresholds.minLatencyReductionPct ?? 10;
  const minTokenReductionPct = thresholds.minTokenReductionPct ?? 10;
  if (total < minCases) return { verdict: 'insufficient_cases', reasons: [`Need at least ${minCases} replay cases (got ${total}).`] };
  if (counts.regressions > 0) return { verdict: 'regressed', reasons: [`${counts.regressions} previously passing case(s) regressed.`] };
  if (counts.goodhartViolations > 0 || counts.contractViolations > 0 || rates.after < rates.before) {
    return { verdict: 'goodhart_blocked', reasons: [`Quality gate blocked candidate (${counts.goodhartViolations} truncation/structure flag(s), ${counts.contractViolations} contract violation(s)).`] };
  }
  const reasons = [];
  if (metrics.failureRateDelta >= minFailureDelta) reasons.push(`Failure rate dropped by ${(metrics.failureRateDelta * 100).toFixed(1)} points.`);
  if (metrics.latencyReductionPct >= minLatencyReductionPct && metrics.failureRateAfter <= metrics.failureRateBefore) {
    reasons.push(`Total latency reduced by ${metrics.latencyReductionPct.toFixed(1)}%.`);
  }
  if (metrics.tokenReductionPct >= minTokenReductionPct && metrics.failureRateAfter <= metrics.failureRateBefore) {
    reasons.push(`Token usage reduced by ${metrics.tokenReductionPct.toFixed(1)}%.`);
  }
  return reasons.length > 0
    ? { verdict: 'verified_improvement', reasons }
    : { verdict: 'no_clear_benefit', reasons: ['Candidate passed quality checks without clearing minimum reliability, latency, or token gain thresholds.'] };
}

/**
 * Computes the overall causal replay gate verdict. Blocks regressions and
 * Goodhart shortcuts (faster/cheaper answers that drop output fidelity).
 */
export function evaluateReplayGate(caseReports, metrics, thresholds = {}) {
  const counterexamples = [];
  const counts = { regressions: 0, contractViolations: 0, goodhartViolations: 0 };
  let qualityPassedBefore = 0;
  let qualityPassedAfter = 0;

  for (const entry of caseReports) {
    if (entry.baseline.outcome === 'succeeded') qualityPassedBefore++;
    if (entry.quality.passed) qualityPassedAfter++;
    if (entry.quality.regressed) {
      counts.regressions++;
      counterexamples.push({ caseId: entry.caseId, reason: 'regressed', violations: entry.quality.violations });
    } else if (entry.quality.goodhartFlags.length > 0) {
      counts.goodhartViolations++;
      counts.contractViolations += entry.quality.violations.length;
      counterexamples.push({ caseId: entry.caseId, reason: 'goodhart_blocked', violations: entry.quality.violations });
    } else if (entry.quality.violations.length > 0) {
      counts.contractViolations += entry.quality.violations.length;
      counterexamples.push({ caseId: entry.caseId, reason: 'contract_violation', violations: entry.quality.violations });
    }
  }

  const total = caseReports.length;
  const rates = {
    before: total > 0 ? Number((qualityPassedBefore / total).toFixed(4)) : 0,
    after: total > 0 ? Number((qualityPassedAfter / total).toFixed(4)) : 0,
  };
  const { verdict, reasons } = decideVerdict(total, counts, rates, metrics, thresholds);

  return {
    verdict,
    passed: verdict === 'verified_improvement',
    regressions: counts.regressions,
    contractViolations: counts.contractViolations,
    goodhartViolations: counts.goodhartViolations,
    qualityPassRateBefore: rates.before,
    qualityPassRateAfter: rates.after,
    reasons,
    counterexamples: counterexamples.slice(0, 20),
  };
}
