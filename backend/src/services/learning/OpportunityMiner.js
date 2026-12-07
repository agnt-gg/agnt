import { canonicalCandidate, hash } from './learningContract.js';

const DAY_MS = 86400000;
const SKIPPED_FINDING_STATES = new Set(['dismissed', 'watching', 'active']);

function compareOpportunities(a, b) {
  const aPolicy = a.category === 'auto_policy' ? 0 : 1;
  const bPolicy = b.category === 'auto_policy' ? 0 : 1;
  if (aPolicy !== bPolicy) return aPolicy - bPolicy;
  return b.impactScore - a.impactScore;
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function tryCanonicalCandidate(capability, errorKind) {
  try { return canonicalCandidate(capability, errorKind); } catch { return null; }
}

function collectFindingOpportunities(findings, statsByCap) {
  const out = [];
  for (const f of findings) {
    if (SKIPPED_FINDING_STATES.has(f.state) || f.occurrences < 3 || f.independent_runs < 2) continue;
    const candidate = tryCanonicalCandidate(f.capability, f.error_kind);
    const capStats = statsByCap.get(f.capability);
    const eligible = capStats?.total || 0;
    const unknownCount = capStats?.unknown || 0;
    const failureRate = eligible > 0 ? Number((capStats.failed / eligible).toFixed(4)) : null;
    const impactScore = Math.round(
      f.occurrences * (1 + Math.log2(Math.max(1, f.independent_runs))) * (candidate ? 1.5 : 1.0)
    );
    const recommendedAction = !candidate
      ? 'generate_patch_and_regression_test'
      : unknownCount > 0 ? 'clear_unknown_baseline_then_trial' : eligible >= 20 ? 'start_trial' : 'collect_baseline';
    out.push({
      id: `finding:${f.id}`,
      category: candidate ? 'auto_policy' : 'reliability_hotspot',
      findingId: f.id,
      capability: f.capability,
      errorKind: f.error_kind,
      state: f.state,
      impactScore,
      evidence: { occurrences: f.occurrences, independentRuns: f.independent_runs, windowCalls: eligible, failureRate, unknownCount },
      candidate,
      candidateHash: candidate ? hash(candidate) : null,
      recommendedAction,
    });
  }
  return out;
}

function collectLatencyOpportunities(durationRows) {
  const durationsByCap = new Map();
  for (const row of durationRows) {
    if (!Number.isFinite(row.duration_ms) || row.duration_ms < 0) continue;
    const list = durationsByCap.get(row.capability) || [];
    list.push(row.duration_ms);
    durationsByCap.set(row.capability, list);
  }
  const out = [];
  for (const [capability, durations] of durationsByCap.entries()) {
    if (durations.length < 3) continue;
    durations.sort((a, b) => a - b);
    const totalMs = durations.reduce((sum, v) => sum + v, 0);
    const avgMs = Math.round(totalMs / durations.length);
    const p95Ms = percentile(durations, 95);
    if (p95Ms < 500 && totalMs < 5000) continue;
    out.push({
      id: `latency:${capability}`,
      category: 'latency_hotspot',
      findingId: null,
      capability,
      errorKind: null,
      state: 'detected',
      impactScore: Math.round(totalMs / 250 + p95Ms / 100),
      evidence: { calls: durations.length, totalDurationMs: totalMs, avgDurationMs: avgMs, p95DurationMs: p95Ms },
      candidate: null,
      candidateHash: null,
      recommendedAction: 'optimize_hot_path_with_replay_benchmark',
    });
  }
  return out;
}

function collectCostOpportunities(tokenStats) {
  const out = [];
  for (const row of tokenStats) {
    if (row.total_tokens <= 0 && row.total_cost_micros <= 0) continue;
    out.push({
      id: `cost:${row.capability}`,
      category: 'cost_hotspot',
      findingId: null,
      capability: row.capability,
      errorKind: null,
      state: 'detected',
      impactScore: Math.round(row.total_tokens / 500 + row.total_cost_micros / 1000),
      evidence: { calls: row.calls, totalTokens: row.total_tokens, totalCostMicros: row.total_cost_micros },
      candidate: null,
      candidateHash: null,
      recommendedAction: 'compress_context_with_quality_gate',
    });
  }
  return out;
}

function collectHygieneOpportunities(capabilityStats) {
  const out = [];
  for (const row of capabilityStats) {
    if (row.total < 5 || row.unknown < 3) continue;
    const unknownRate = row.unknown / row.total;
    if (unknownRate < 0.2) continue;
    out.push({
      id: `hygiene:${row.capability}`,
      category: 'baseline_hygiene',
      findingId: null,
      capability: row.capability,
      errorKind: null,
      state: 'detected',
      impactScore: Math.round(row.unknown * 2 + unknownRate * 100),
      evidence: { calls: row.total, unknownCount: row.unknown, unknownRate: Number(unknownRate.toFixed(4)), runs: row.runs },
      candidate: null,
      candidateHash: null,
      recommendedAction: 'normalize_outcome_reporting',
    });
  }
  return out;
}

/**
 * Mines content-free learning telemetry for ranked reliability, latency,
 * cost, and baseline-hygiene improvement opportunities.
 */
export class OpportunityMiner {
  constructor(coordinator) {
    this.coordinator = coordinator;
  }

  async mine(userId, { windowDays = 14, limit = 25 } = {}) {
    this.coordinator.assertUser(userId);
    const days = Math.max(1, Math.min(90, Number(windowDays) || 14));
    const maxItems = Math.max(1, Math.min(100, Number(limit) || 25));
    const now = this.coordinator.clock();
    const since = now - days * DAY_MS;

    const [findings, capabilityStats, durationRows, tokenStats] = await Promise.all([
      this.coordinator.findings(userId),
      this.coordinator.all(
        `SELECT capability, COUNT(*) AS total,
          COALESCE(SUM(outcome IN ('failed','blocked')),0) AS failed,
          COALESCE(SUM(outcome='unknown'),0) AS unknown,
          COUNT(DISTINCT work_id) AS runs
         FROM learning_events
         WHERE user_id=? AND type='tool_outcome' AND capability IS NOT NULL AND occurred_at>=?
         GROUP BY capability`,
        [userId, since]
      ),
      this.coordinator.all(
        `SELECT capability, CAST(json_extract(payload_json,'$.durationMs') AS INTEGER) AS duration_ms
         FROM learning_events
         WHERE user_id=? AND type='tool_outcome' AND capability IS NOT NULL AND occurred_at>=?
           AND json_extract(payload_json,'$.durationMs') IS NOT NULL
         ORDER BY occurred_at DESC LIMIT 5000`,
        [userId, since]
      ),
      this.coordinator.all(
        `SELECT capability, COUNT(*) AS calls,
          COALESCE(SUM(CAST(json_extract(payload_json,'$.tokens') AS INTEGER)),0) AS total_tokens,
          COALESCE(SUM(CAST(json_extract(payload_json,'$.costMicros') AS INTEGER)),0) AS total_cost_micros
         FROM learning_events
         WHERE user_id=? AND type='tool_outcome' AND capability IS NOT NULL AND occurred_at>=?
           AND (json_extract(payload_json,'$.tokens') IS NOT NULL OR json_extract(payload_json,'$.costMicros') IS NOT NULL)
         GROUP BY capability`,
        [userId, since]
      ),
    ]);

    const statsByCap = new Map(capabilityStats.map(row => [row.capability, row]));
    const opportunities = [
      ...collectFindingOpportunities(findings, statsByCap),
      ...collectLatencyOpportunities(durationRows),
      ...collectCostOpportunities(tokenStats),
      ...collectHygieneOpportunities(capabilityStats),
    ].sort(compareOpportunities);

    const top = opportunities.slice(0, maxItems);
    const byCategory = top.reduce((acc, item) => {
      acc[item.category] = (acc[item.category] || 0) + 1;
      return acc;
    }, {});

    return { windowDays: days, generatedAt: now, totalFound: opportunities.length, byCategory, opportunities: top };
  }
}
