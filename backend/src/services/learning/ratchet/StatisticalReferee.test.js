import { describe, expect, it } from 'vitest';
import {
  calibrateNoise,
  confirmHeldOut,
  judgeCalibration,
  judgeCandidate,
  krippendorffAlphaNominal,
  minimumCasesForAlpha,
  plateauStatus,
  selectNextArm,
  signFlipPValue,
  updateQualityDiversityArchive,
  validateContract,
} from './StatisticalReferee.js';

describe('StatisticalReferee', () => {
  it('enforces n-floor and exact sign-flip significance against small-sample false positives', () => {
    expect(minimumCasesForAlpha(0.05)).toBe(5);
    const contract = { primary: { name: 'score', direction: 'higher' }, alpha: 0.05, deltaMin: 0 };
    const tiny = judgeCandidate(
      contract,
      { invariantPassed: true, metrics: { score: [1, 1, 1, 1] } },
      { invariantPassed: true, metrics: { score: [2, 2, 2, 2] } },
    );
    expect(tiny.kept).toBe(false);
    expect(tiny.reasons[0]).toContain('insufficient_paired_cases');

    // Sparse gain on 2 of 10 cases: exact sign-flip p = 0.25 >= 0.05 must reject
    const inc = [1, 1, 1, 1, 1, 1, 1, 1, 1, 1];
    const cand = [1, 1, 1, 1, 1, 1, 1, 1, 3, 3];
    expect(signFlipPValue(cand.map((v, i) => v - inc[i]))).toBeCloseTo(0.25, 3);
    const sparse = judgeCandidate(contract, { invariantPassed: true, metrics: { score: inc } }, { invariantPassed: true, metrics: { score: cand } });
    expect(sparse.kept).toBe(false);
    expect(sparse.reasons).toContain('signflip_not_significant');
  });

  it('calibrates A/A noise floors and refuses noisy contracts below the floor', () => {
    const aaRuns = [
      { latency: [-4.0, -4.1, -3.9, -4.05, -4.0, -3.95] },
      { latency: [-4.03, -4.08, -3.92, -4.01, -4.04, -3.97] },
      { latency: [-3.98, -4.12, -3.88, -4.06, -3.99, -3.94] },
      { latency: [-4.01, -4.09, -3.91, -4.03, -4.02, -3.96] },
    ];
    const floors = calibrateNoise(aaRuns);
    expect(floors.latency.noiseFloor).toBeGreaterThan(0);

    const badContract = {
      primary: { name: 'latency', direction: 'higher', noisy: true, noiseFloor: floors.latency.noiseFloor },
      deltaMin: 0,
    };
    expect(validateContract(badContract)).toContain('deltaMin_below_primary_noiseFloor');
  });

  it('keeps genuine gains, rejects guard regressions, and flags THEOREM bound leaks', () => {
    const contract = {
      primary: { name: 'acc', direction: 'higher', bound: 1.0, boundClass: 'THEOREM' },
      guards: [{ name: 'mem', direction: 'lower', tolerance: 5 }],
      alpha: 0.05,
      deltaMin: 0.02,
    };
    const inc = { invariantPassed: true, metrics: { acc: [0.6, 0.62, 0.58, 0.61, 0.59, 0.63], mem: [100, 100, 100, 100, 100, 100] } };
    const good = { invariantPassed: true, metrics: { acc: [0.75, 0.77, 0.72, 0.76, 0.74, 0.78], mem: [102, 101, 100, 103, 102, 101] } };
    const keptRes = judgeCandidate(contract, inc, good);
    expect(keptRes.kept).toBe(true);
    expect(keptRes.gap.fraction).toBeGreaterThan(0.3);

    const regressedGuard = { invariantPassed: true, metrics: { acc: good.metrics.acc, mem: [130, 128, 135, 132, 129, 131] } };
    expect(judgeCandidate(contract, inc, regressedGuard).reasons).toContain('guard_failed:mem');

    const leaky = { invariantPassed: true, metrics: { acc: [1.05, 1.04, 1.06, 1.03, 1.05, 1.04], mem: inc.metrics.mem } };
    expect(judgeCandidate(contract, inc, leaky).reasons).toContain('theorem_bound_exceeded_suspect_leak');
  });

  it('defeats winner curse via held-out confirmation with Bonferroni alpha', () => {
    const contract = { primary: { name: 'score', direction: 'higher' }, alpha: 0.05, deltaMin: 0 };
    const inc = { invariantPassed: true, metrics: { score: [1, 1, 1, 1, 1, 1, 1, 1] } };
    const overfit = { invariantPassed: true, metrics: { score: [1.05, 0.99, 1.01, 0.98, 1.02, 1.0, 1.01, 0.99] } };
    const conf = confirmHeldOut(contract, inc, overfit, { screenedVariants: 5 });
    expect(conf.adjustedAlpha).toBeCloseTo(0.01, 5);
    expect(conf.kept).toBe(false);
  });

  it('calibrates judges, selects arms by VoI + exploration floor, and tracks plateaus/archive', () => {
    const alpha = krippendorffAlphaNominal([['P', 'P'], ['R', 'R'], ['P', 'P'], ['R', 'R'], ['P', 'P']]);
    expect(alpha).toBe(1);
    const cal = judgeCalibration({
      detections: Array(25).fill(true),
      cleanFlags: [false, false, false],
      ratingsByItem: [['P', 'P'], ['R', 'R'], ['P', 'P'], ['R', 'R']],
      minRecall: 0.85,
    });
    expect(cal.calibrated).toBe(true);

    const arms = [
      { id: 'low_kappa', tier: 'plausible', impact: 2, discoveryCost: 2, verifyCost: 10, kappa: 0.1, successes: 2, failures: 2 },
      { id: 'high_kappa', tier: 'plausible', impact: 2, discoveryCost: 2, verifyCost: 10, kappa: 0.95, successes: 2, failures: 2 },
      { id: 'frontier', tier: 'delusional', impact: 5, discoveryCost: 3, verifyCost: 2, kappa: 0.8, successes: 0, failures: 0 },
    ];
    let frontierPicked = 0;
    for (let s = 1; s <= 40; s++) {
      if (selectNextArm(arms, { seed: s, explorationFloor: 0.25 }).arm.id === 'frontier') frontierPicked++;
    }
    expect(frontierPicked).toBeGreaterThan(0);

    const plat = plateauStatus([{ kept: false }, { kept: false }, { kept: false }, { kept: false }, { kept: false }], 5);
    expect(plat.degenerating).toBe(true);
    expect(plat.rung).toBe(1);

    const { archive, updated } = updateQualityDiversityArchive({}, { niche: 'fast', score: 0.9, id: 'c1' });
    expect(updated).toBe(true);
    expect(archive.fast.id).toBe('c1');
  });
  it('rejects negative deltaMin/tolerance and handles non-finite candidate scores cleanly', () => {
    const negRes = judgeCandidate(
      { primary: { name: 's', direction: 'higher' }, alpha: 0.05, deltaMin: -1 },
      { invariantPassed: true, metrics: { s: [1, 1, 1, 1, 1, 1] } },
      { invariantPassed: true, metrics: { s: [0.5, 0.5, 0.5, 0.5, 0.5, 0.5] } },
    );
    expect(negRes.kept).toBe(false);
    expect(negRes.verdict).toBe('invalid_contract');

    const nanRes = judgeCandidate(
      { primary: { name: 's', direction: 'higher' }, alpha: 0.05, deltaMin: 0 },
      { invariantPassed: true, metrics: { s: [1, 1, 1, 1, 1, 1] } },
      { invariantPassed: true, metrics: { s: [2, Number.NaN, 2, 2, 2, 2] } },
    );
    expect(nanRes.kept).toBe(false);
    expect(nanRes.reasons).toContain('non_finite_primary_scores');
  });
});
