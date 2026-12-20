/**
 * Mathematical referee for paired evaluation, A/A noise calibration,
 * held-out confirmation, arm selection, plateau tracking, and judge calibration.
 */

export const PLATEAU_LADDER = Object.freeze([
  'change the representation',
  'change the objective or attack its dual',
  'delete an assumed constraint',
  'import a mechanism from another domain',
  'switch to novelty search maximizing behavioral distance',
  'revisit high-uncertainty frontier hypotheses',
]);

export function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function pairedDiffs(candidateScores, incumbentScores, higherIsBetter = true) {
  if (!Array.isArray(candidateScores) || !Array.isArray(incumbentScores)) {
    throw new Error('paired_scores_must_be_arrays');
  }
  if (candidateScores.length !== incumbentScores.length) {
    throw new Error(`paired_length_mismatch:${candidateScores.length}!=${incumbentScores.length}`);
  }
  const sign = higherIsBetter ? 1 : -1;
  return candidateScores.map((c, idx) => {
    const cv = Number(c);
    const iv = Number(incumbentScores[idx]);
    if (!Number.isFinite(cv) || !Number.isFinite(iv)) {
      throw new Error(`non_finite_score_at_index:${idx}`);
    }
    return sign * (cv - iv);
  });
}

export function mean(values) {
  if (!values.length) return 0;
  return values.reduce((acc, v) => acc + v, 0) / values.length;
}

export function minimumCasesForAlpha(alpha = 0.05) {
  return Math.floor(Math.log2(1 / alpha)) + 1;
}

export function pairedImprovementLowerBound(
  candidateScores,
  incumbentScores,
  { higherIsBetter = true, alpha = 0.05, resamples = 4000, seed = 1 } = {},
) {
  const diffs = pairedDiffs(candidateScores, incumbentScores, higherIsBetter);
  const n = diffs.length;
  if (n === 0) return { mean: 0, lcb: -Infinity, ucb: Infinity, n: 0, diffs };
  const observedMean = mean(diffs);
  const rand = mulberry32(seed);
  const means = new Array(resamples);
  for (let r = 0; r < resamples; r++) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += diffs[Math.floor(rand() * n)];
    means[r] = sum / n;
  }
  means.sort((a, b) => a - b);
  const loIdx = Math.max(0, Math.min(resamples - 1, Math.floor(alpha * resamples)));
  const hiIdx = Math.max(0, Math.min(resamples - 1, Math.floor((1 - alpha) * resamples)));
  return { mean: observedMean, lcb: means[loIdx], ucb: means[hiIdx], n, diffs };
}

export function signFlipPValue(diffs, { shift = 0, seed = 1, maxExact = 20, monteCarlo = 8000 } = {}) {
  const n = diffs.length;
  if (n === 0) return 1;
  const shifted = diffs.map(d => d - shift);
  const observed = shifted.reduce((acc, v) => acc + v, 0);
  const eps = 1e-12;
  if (n <= maxExact) {
    const total = 1 << n;
    let extreme = 0;
    for (let mask = 0; mask < total; mask++) {
      let sum = 0;
      for (let i = 0; i < n; i++) sum += ((mask >>> i) & 1) ? shifted[i] : -shifted[i];
      if (sum >= observed - eps) extreme++;
    }
    return extreme / total;
  }
  const rand = mulberry32(seed);
  let extreme = 1;
  for (let r = 0; r < monteCarlo; r++) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += rand() < 0.5 ? shifted[i] : -shifted[i];
    if (sum >= observed - eps) extreme++;
  }
  return extreme / (monteCarlo + 1);
}

export function calibrateNoise(runs, { alpha = 0.05, resamples = 4000, seed = 1, safety = 1.5 } = {}) {
  if (!Array.isArray(runs) || runs.length < 4) {
    throw new Error('aa_calibration_requires_at_least_4_runs');
  }
  const metricNames = Object.keys(runs[0]);
  const floors = {};
  for (const name of metricNames) {
    let maxDrift = 0;
    let worstNegLcb = 0;
    let pairCount = 0;
    for (let i = 0; i < runs.length; i++) {
      for (let j = i + 1; j < runs.length; j++) {
        const a = runs[i][name];
        const b = runs[j][name];
        const ab = pairedImprovementLowerBound(a, b, { higherIsBetter: true, alpha, resamples, seed: seed + pairCount * 2 });
        const ba = pairedImprovementLowerBound(b, a, { higherIsBetter: true, alpha, resamples, seed: seed + pairCount * 2 + 1 });
        maxDrift = Math.max(maxDrift, Math.abs(ab.mean), Math.abs(ba.mean));
        worstNegLcb = Math.max(worstNegLcb, -ab.lcb, -ba.lcb);
        pairCount++;
      }
    }
    floors[name] = {
      pairs: pairCount,
      maxAbsMean: Number(maxDrift.toFixed(6)),
      worstNegLcb: Number(worstNegLcb.toFixed(6)),
      noiseFloor: Number((safety * Math.max(maxDrift, worstNegLcb)).toFixed(6)),
    };
  }
  return floors;
}

export function validateContract(contract) {
  const errors = [];
  if (!contract || typeof contract !== 'object') return ['contract_required'];
  if (!contract.primary || typeof contract.primary.name !== 'string') errors.push('primary_metric_required');
  const alpha = contract.alpha ?? 0.05;
  if (!(alpha > 0 && alpha < 0.5)) errors.push('alpha_out_of_range');
  const deltaMin = contract.deltaMin ?? 0;
  if (!(typeof deltaMin === 'number' && Number.isFinite(deltaMin) && deltaMin >= 0)) {
    errors.push('deltaMin_must_be_non_negative');
  }
  if (contract.primary?.noisy) {
    const floor = contract.primary.noiseFloor;
    if (!(typeof floor === 'number' && floor >= 0)) errors.push('primary_noisy_requires_noiseFloor');
    else if (deltaMin < floor) errors.push('deltaMin_below_primary_noiseFloor');
  }
  for (const guard of contract.guards || []) {
    if (!guard.name) errors.push('guard_name_required');
    if (guard.tolerance !== undefined && !(typeof guard.tolerance === 'number' && Number.isFinite(guard.tolerance) && guard.tolerance >= 0)) {
      errors.push(`guard_tolerance_must_be_non_negative:${guard.name}`);
    }
    if (guard.noisy) {
      if (!(typeof guard.noiseFloor === 'number' && guard.noiseFloor >= 0)) {
        errors.push(`guard_noisy_requires_noiseFloor:${guard.name}`);
      } else if ((guard.tolerance ?? 0) < guard.noiseFloor) {
        errors.push(`guard_tolerance_below_noiseFloor:${guard.name}`);
      }
    }
  }
  return errors;
}

function evaluateMetricGuard(guard, incumbent, candidate, alpha, resamples, seed) {
  const incScores = incumbent.metrics?.[guard.name];
  const candScores = candidate.metrics?.[guard.name];
  if (!Array.isArray(incScores) || !Array.isArray(candScores)) {
    return { name: guard.name, passed: false, reason: 'missing_guard_scores' };
  }
  if (!incScores.every(Number.isFinite) || !candScores.every(Number.isFinite)) {
    return { name: guard.name, passed: false, reason: 'non_finite_guard_scores' };
  }
  const higher = guard.direction !== 'lower';
  const stat = pairedImprovementLowerBound(candScores, incScores, { higherIsBetter: higher, alpha, resamples, seed });
  const tol = guard.tolerance ?? 0;
  const passed = stat.lcb >= -tol;
  return { name: guard.name, passed, mean: stat.mean, lcb: stat.lcb, tolerance: tol, reason: passed ? 'ok' : 'guard_regressed' };
}

export function gapClosed(primary, baselineMean, currentMean) {
  if (!primary || typeof primary.bound !== 'number') return null;
  const denom = primary.bound - baselineMean;
  if (Math.abs(denom) < 1e-12) return null;
  const fraction = (currentMean - baselineMean) / denom;
  const boundViolation = primary.boundClass === 'THEOREM' && fraction > 1 + 1e-9;
  return { fraction: Number(fraction.toFixed(6)), boundClass: primary.boundClass || 'ESTIMATE', boundViolation };
}

export function judgeCandidate(contract, incumbent, candidate, { resamples = 4000, seed = 1 } = {}) {
  const contractErrors = validateContract(contract);
  if (contractErrors.length) {
    return { kept: false, verdict: 'invalid_contract', reasons: contractErrors };
  }
  const reasons = [];
  if (candidate.invariantPassed !== true) {
    reasons.push('invariant_failed');
  }
  const alpha = contract.alpha ?? 0.05;
  const deltaMin = contract.deltaMin ?? 0;
  const pName = contract.primary.name;
  const higher = contract.primary.direction !== 'lower';
  const incPrimary = incumbent.metrics?.[pName] || [];
  const candPrimary = candidate.metrics?.[pName] || [];
  const minCases = minimumCasesForAlpha(alpha);
  if (candPrimary.length < minCases || incPrimary.length !== candPrimary.length) {
    reasons.push(`insufficient_paired_cases:need_${minCases}_got_${candPrimary.length}`);
    return { kept: false, verdict: 'rejected', reasons, n: candPrimary.length, minCases };
  }

  if (!incPrimary.every(Number.isFinite) || !candPrimary.every(Number.isFinite)) {
    reasons.push('non_finite_primary_scores');
    return { kept: false, verdict: 'rejected', reasons, n: candPrimary.length, minCases };
  }
  const primaryStat = pairedImprovementLowerBound(candPrimary, incPrimary, { higherIsBetter: higher, alpha, resamples, seed });
  const pValue = signFlipPValue(primaryStat.diffs, { shift: deltaMin, seed: seed + 17 });
  if (!(primaryStat.lcb > deltaMin)) reasons.push('lcb_not_above_deltaMin');
  if (!(pValue < alpha)) reasons.push('signflip_not_significant');

  const guardReports = (contract.guards || []).map((g, idx) =>
    evaluateMetricGuard(g, incumbent, candidate, alpha, resamples, seed + 100 + idx),
  );
  for (const gr of guardReports) {
    if (!gr.passed) reasons.push(`guard_failed:${gr.name}`);
  }

  const gap = gapClosed(contract.primary, mean(incPrimary), mean(candPrimary));
  if (gap?.boundViolation) reasons.push('theorem_bound_exceeded_suspect_leak');

  const kept = reasons.length === 0;
  return {
    kept,
    verdict: kept ? 'kept' : 'rejected',
    reasons,
    n: primaryStat.n,
    minCases,
    alpha,
    deltaMin,
    primary: {
      name: pName,
      meanDelta: Number(primaryStat.mean.toFixed(6)),
      lcb: Number(primaryStat.lcb.toFixed(6)),
      ucb: Number(primaryStat.ucb.toFixed(6)),
      pValue: Number(pValue.toFixed(6)),
    },
    guards: guardReports,
    gap,
  };
}

export function confirmHeldOut(contract, heldOutIncumbent, heldOutCandidate, { screenedVariants = 1, resamples = 4000, seed = 99 } = {}) {
  const adjustedAlpha = (contract.alpha ?? 0.05) / Math.max(1, Number(screenedVariants) || 1);
  const heldOutContract = { ...contract, alpha: adjustedAlpha };
  const result = judgeCandidate(heldOutContract, heldOutIncumbent, heldOutCandidate, { resamples, seed });
  return { ...result, screenedVariants, adjustedAlpha };
}

export function wilsonLowerBound(successes, trials, z = 1.6449) {
  if (trials <= 0) return 0;
  const p = successes / trials;
  const z2 = z * z;
  const denom = 1 + z2 / trials;
  const center = p + z2 / (2 * trials);
  const radius = z * Math.sqrt((p * (1 - p) + z2 / (4 * trials)) / trials);
  return Math.max(0, (center - radius) / denom);
}

export function krippendorffAlphaNominal(ratingsByItem) {
  const validItems = ratingsByItem.filter(r => Array.isArray(r) && r.length >= 2);
  if (!validItems.length) return 0;
  let observedDisagreement = 0;
  let totalPairs = 0;
  const valueCounts = new Map();
  let totalRatings = 0;
  for (const item of validItems) {
    const m = item.length;
    for (const v of item) {
      valueCounts.set(v, (valueCounts.get(v) || 0) + 1);
      totalRatings++;
    }
    let mismatches = 0;
    for (let i = 0; i < m; i++) {
      for (let j = i + 1; j < m; j++) {
        if (item[i] !== item[j]) mismatches++;
      }
    }
    observedDisagreement += (2 * mismatches) / (m - 1);
    totalPairs += m;
  }
  const Do = observedDisagreement / totalPairs;
  let expectedMatch = 0;
  for (const c of valueCounts.values()) expectedMatch += c * (c - 1);
  const De = 1 - expectedMatch / (totalRatings * (totalRatings - 1));
  if (De <= 1e-12) return Do <= 1e-12 ? 1 : 0;
  return Number((1 - Do / De).toFixed(6));
}

export function judgeCalibration({ detections, cleanFlags = [], ratingsByItem = [], minRecall = 0.9, minAlpha = 0.8 }) {
  const caught = detections.filter(Boolean).length;
  const recall = detections.length ? caught / detections.length : 0;
  const recallLcb = Number(wilsonLowerBound(caught, detections.length).toFixed(6));
  const falsePositives = cleanFlags.filter(Boolean).length;
  const alpha = ratingsByItem.length ? krippendorffAlphaNominal(ratingsByItem) : null;
  const recallOk = recallLcb >= minRecall;
  const alphaOk = alpha === null || alpha >= minAlpha;
  const cleanOk = falsePositives === 0;
  return {
    calibrated: recallOk && alphaOk && cleanOk,
    caught,
    plantedTotal: detections.length,
    recall: Number(recall.toFixed(6)),
    recallLcb,
    falsePositives,
    krippendorffAlpha: alpha,
    thresholds: { minRecall, minAlpha },
  };
}

function sampleGamma(shape, rand) {
  if (shape < 1) return sampleGamma(shape + 1, rand) * Math.pow(rand(), 1 / shape);
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    const u1 = Math.max(1e-12, rand());
    const u2 = rand();
    const x = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    const v = Math.pow(1 + c * x, 3);
    if (v <= 0) continue;
    const u = rand();
    if (u < 1 - 0.0331 * x * x * x * x || Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) {
      return d * v;
    }
  }
}

function sampleBeta(a, b, rand) {
  const x = sampleGamma(a, rand);
  const y = sampleGamma(b, rand);
  return x / (x + y);
}

export function selectNextArm(arms, { seed = 1, explorationFloor = 0.15 } = {}) {
  if (!Array.isArray(arms) || !arms.length) throw new Error('arms_required');
  const rand = mulberry32(seed);
  const frontierArms = arms.filter(a => a.tier === 'delusional' || a.tier === 'frontier');
  const pool = frontierArms.length > 0 && rand() < explorationFloor ? frontierArms : arms;
  let best = null;
  let bestScore = -Infinity;
  for (const arm of pool) {
    const pSample = sampleBeta((arm.successes || 0) + 1, (arm.failures || 0) + 1, rand);
    const impact = Math.max(0.01, Number(arm.impact) || 1);
    const discoveryCost = Math.max(0.01, Number(arm.discoveryCost) || 1);
    const verifyCost = Math.max(0, Number(arm.verifyCost) || 1);
    const kappa = Math.max(0, Math.min(1, Number(arm.kappa) ?? 0.5));
    const voi = (pSample * impact) / (discoveryCost + verifyCost * (1 - kappa));
    if (voi > bestScore) {
      bestScore = voi;
      best = { arm, voi: Number(voi.toFixed(6)), sampledP: Number(pSample.toFixed(6)), fromExplorationFloor: pool === frontierArms };
    }
  }
  return best;
}

export function plateauStatus(ledger, windowSize = 5) {
  let consecutiveRejects = 0;
  for (let i = ledger.length - 1; i >= 0; i--) {
    if (ledger[i].kept) break;
    consecutiveRejects++;
  }
  const recent = ledger.slice(-windowSize);
  const progress = recent.reduce((sum, entry) => sum + (entry.kept ? 1 : 0) + (entry.predictionsVerified || 0), 0);
  const rungIndex = Math.min(PLATEAU_LADDER.length - 1, Math.max(0, Math.floor(consecutiveRejects / Math.max(1, windowSize)) - 1));
  const degenerating = ledger.length >= windowSize && progress === 0;
  return {
    consecutiveRejects,
    windowSize,
    progress,
    degenerating,
    rung: degenerating ? rungIndex + 1 : 0,
    recommendation: degenerating ? PLATEAU_LADDER[rungIndex] : 'continue_progressive_branch',
  };
}

export function updateQualityDiversityArchive(archive, candidate) {
  const next = { ...(archive || {}) };
  const niche = String(candidate.niche || 'default');
  const existing = next[niche];
  if (!existing || candidate.score > existing.score) {
    next[niche] = { ...candidate, niche };
    return { archive: next, updated: true, niche };
  }
  return { archive: next, updated: false, niche };
}
