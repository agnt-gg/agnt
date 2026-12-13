import { scoreTrial } from './learningContract.js';

const DAY = 86400000;
const fallback = { strategy: 'impact', verdict: 'inconclusive' };

function groups(rows, key) {
  const result = new Map();
  for (const row of rows) {
    const id = row[key];
    if (!result.has(id)) result.set(id, []);
    result.get(id).push(row);
  }
  return result;
}

function cohort(rows) {
  return { eligible: rows.length, failed: rows.filter(r => !r.recovered).length,
    independent_runs: new Set(rows.map(r => r.work_id)).size, unknown: 0 };
}

// Fit on early recoveries. Compare equal-sized shortlists against later, disjoint work.
export function evaluateStrategy(rows, split) {
  const training = rows.filter(r => r.occurred_at < split);
  const seen = new Set(training.map(r => r.work_id));
  const future = groups(rows.filter(r => r.occurred_at >= split && !seen.has(r.work_id)), 'trial_id');
  const rates = {};
  for (const [kind, observations] of groups(training, 'error_kind')) {
    const sample = cohort(observations);
    if (sample.independent_runs >= 10) rates[kind] = 1 - sample.failed / sample.eligible;
  }
  if (Object.keys(rates).length < 2) return fallback;
  const choices = [];
  for (const [id, history] of groups(training, 'trial_id')) {
    const kind = history[0].error_kind;
    if (rates[kind] == null) continue;
    const impact = history.length * (1 + Math.log2(history.length));
    choices.push({ id, impact, adjusted: impact * (0.5 + rates[kind]) });
  }
  const slots = Math.floor(choices.length / 2);
  if (!slots) return fallback;
  const pick = field => choices.slice().sort((a,b) => b[field] - a[field]).slice(0, slots).map(x => x.id);
  const original = pick('impact'), learned = pick('adjusted');
  const baseline = original.filter(id => !learned.includes(id));
  const candidate = learned.filter(id => !original.includes(id));
  const sample = ids => ids.flatMap(id => future.get(id) || []);
  const before = sample(baseline), after = sample(candidate);
  if (after.length < before.length || after.length < 20) return fallback;
  const result = scoreTrial(cohort(before), cohort(after), 20);
  const supported = result.verdict === 'supported';
  return { strategy: supported ? 'recovery_weighted' : 'impact', slots, split,
    verdict: result.verdict, baseline: result.baseline, candidate: result.candidate,
    ...(supported ? { rates } : {}) };
}

export async function reviewStrategy(service, userId, now) {
  const rows = await service.all(`WITH trials AS MATERIALIZED (
      SELECT DISTINCT trial_id FROM learning_events WHERE user_id=? AND trial_id IS NOT NULL
    )
    SELECT o.trial_id, o.work_id, o.occurred_at, e.error_kind,
      json_extract(o.payload_json,'$.recovered') AS recovered
    FROM trials CROSS JOIN learning_events o ON o.trial_id=trials.trial_id JOIN learning_events e ON e.user_id=o.user_id AND e.work_id=o.work_id
      AND e.trial_id=o.trial_id AND e.event_key='exposure:' || substr(o.event_key,6)
    WHERE o.user_id=? AND o.type='tool_outcome' AND o.trial_id IS NOT NULL
      AND o.occurred_at BETWEEN ? AND ? AND o.outcome IN ('succeeded','failed')
      AND e.type='policy_exposure' AND e.error_kind IN ('timeout','unavailable','rate_limit')
      AND json_extract(o.payload_json,'$.attempts')=2
    ORDER BY o.occurred_at DESC, o.id LIMIT 4000`, [userId, userId, now - 28 * DAY, now]);
  const independent = new Map(rows.map(row => [row.work_id, row]));
  return evaluateStrategy([...independent.values()], now - 7 * DAY);
}

export function rankRetries(opportunities, review) {
  if (review.strategy !== 'recovery_weighted') return opportunities;
  const weight = item => item.impactScore * (0.5 + (review.rates[item.errorKind] ?? 0.5));
  const retry = item => item.category === 'auto_policy' && item.candidate?.action?.type !== 'cache_read_only';
  const ranked = opportunities.filter(retry).sort((a,b) => weight(b) - weight(a));
  let index = 0;
  return opportunities.map(item => retry(item) ? ranked[index++] : item);
}
