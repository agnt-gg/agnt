import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import sqlite3 from 'sqlite3';
import { initializeLearningSchema } from '../../models/database/learningSchema.js';
import { LearningCoordinator } from './LearningCoordinator.js';
import { executeWithLearning } from './learningRuntime.js';
import { canonicalCandidate, toolOutcome, READ_ONLY_CAPABILITIES } from './learningContract.js';
import { OpportunityMiner } from './OpportunityMiner.js';

let db, service, miner, now;
const DAY = 86400000;
const USER = 'account-a';

beforeEach(async () => {
  db = await new Promise((resolve, reject) => {
    const c = new sqlite3.Database(':memory:', e => (e ? reject(e) : resolve(c)));
  });
  await initializeLearningSchema(db);
  now = 30 * DAY;
  service = new LearningCoordinator(db, { clock: () => now });
  miner = new OpportunityMiner(service);
});

afterEach(async () => {
  await service.queue;
  await new Promise(resolve => db.close(resolve));
});

describe('expanded read-only policies, outcome normalization, and OpportunityMiner', () => {
  it('supports expanded read-only tools and rate_limit backoff while still rejecting mutating tools', () => {
    expect(READ_ONLY_CAPABILITIES).toContain('web_scrape');
    expect(READ_ONLY_CAPABILITIES).toContain('web_search');
    expect(READ_ONLY_CAPABILITIES).toContain('analyze_image');
    expect(canonicalCandidate('web_scrape', 'timeout').action.type).toBe('retry_read_only');
    const backoff = canonicalCandidate('web_search', 'rate_limit');
    expect(backoff.action).toEqual({ type: 'retry_read_only_backoff', max_retries: 1, backoff_ms: 500 });
    expect(() => canonicalCandidate('execute_shell_command', 'timeout')).toThrow('unsupported_candidate');
    expect(() => canonicalCandidate('send_email', 'rate_limit')).toThrow('unsupported_candidate');
  });

  it('normalizes completed non-wrapped outputs using statusHint without misclassifying errors', () => {
    expect(toolOutcome('plain text output', null, 'completed')).toEqual({ outcome: 'succeeded', errorKind: null });
    expect(toolOutcome(JSON.stringify({ items: [1, 2] }), null, 'completed')).toEqual({ outcome: 'succeeded', errorKind: null });
    expect(toolOutcome(JSON.stringify({ success: false, error: 'ETIMEDOUT' }), null, 'completed')).toEqual({ outcome: 'failed', errorKind: 'timeout' });
    expect(toolOutcome(null, null, 'failed')).toEqual({ outcome: 'failed', errorKind: 'other' });
    expect(toolOutcome(null, null, null)).toEqual({ outcome: 'unknown', errorKind: null });
  });

  it('executes bounded backoff retry for approved rate_limit policies on read-only capabilities', async () => {
    for (let i = 0; i < 20; i++) {
      const w = await service.work(USER, 'agent', 'rl-' + i);
      await service.append(USER, w.id, {
        eventKey: 'rl-call-' + i,
        type: 'tool_outcome',
        capability: 'web_search',
        outcome: i < 5 ? 'failed' : 'succeeded',
        errorKind: i < 5 ? 'rate_limit' : null,
        occurredAt: now - 1000,
        payload: { attempts: 1, durationMs: 120 },
      });
    }
    const finding = (await service.summary(USER)).findings.find(f => f.capability === 'web_search');
    expect(finding.candidate.action.type).toBe('retry_read_only_backoff');
    const trial = await service.approve(USER, finding.id, { revision: finding.revision, candidateHash: finding.candidate_hash });
    expect(trial.state).toBe('watching');

    let calls = 0;
    const sleeps = [];
    now += DAY;
    const res = await executeWithLearning({
      userId: USER,
      executionId: 'rl-exec',
      callId: 'c1',
      capability: 'web_search',
      coordinator: service,
      sleep: async ms => { sleeps.push(ms); },
      execute: async () => (++calls === 1 ? { success: false, error: '429 rate limit' } : { success: true, results: [] }),
    });
    expect(calls).toBe(2);
    expect(sleeps).toEqual([500]);
    expect(res.success).toBe(true);
  });

  it('mines and ranks reliability, auto_policy, latency, cost, and baseline hygiene opportunities', async () => {
    for (let i = 0; i < 22; i++) {
      const w = await service.work(USER, 'agent', 'run-' + i);
      // 1. Auto-policy opportunity: web_scrape timeout
      await service.append(USER, w.id, {
        eventKey: 'ws-' + i,
        type: 'tool_outcome',
        capability: 'web_scrape',
        outcome: i < 6 ? 'failed' : 'succeeded',
        errorKind: i < 6 ? 'timeout' : null,
        occurredAt: now - 2000,
        payload: { attempts: 1, durationMs: 250 },
      });
      // 2. Reliability + latency hotspot: execute_shell_command timeout + slow
      await service.append(USER, w.id, {
        eventKey: 'sh-' + i,
        type: 'tool_outcome',
        capability: 'execute_shell_command',
        outcome: i < 8 ? 'failed' : 'succeeded',
        errorKind: i < 8 ? 'timeout' : null,
        occurredAt: now - 1500,
        payload: { attempts: 1, durationMs: 4200, tokens: 1200, costMicros: 3500 },
      });
      // 3. Baseline hygiene: node:pollTimer unknown outcomes
      if (i < 6) {
        await service.append(USER, w.id, {
          eventKey: 'pt-' + i,
          type: 'tool_outcome',
          capability: 'node:pollTimer',
          outcome: 'unknown',
          errorKind: null,
          occurredAt: now - 1000,
          payload: { attempts: 1, durationMs: 20 },
        });
      }
    }

    const report = await miner.mine(USER);
    expect(report.totalFound).toBeGreaterThanOrEqual(4);
    expect(report.opportunities.some(o => o.category === 'auto_policy' && o.capability === 'web_scrape' && o.recommendedAction === 'start_trial')).toBe(true);
    expect(report.opportunities.some(o => o.category === 'reliability_hotspot' && o.capability === 'execute_shell_command')).toBe(true);
    expect(report.opportunities.some(o => o.category === 'latency_hotspot' && o.capability === 'execute_shell_command' && o.evidence.p95DurationMs === 4200)).toBe(true);
    expect(report.opportunities.some(o => o.category === 'cost_hotspot' && o.capability === 'execute_shell_command' && o.evidence.totalTokens === 26400)).toBe(true);
    expect(report.opportunities.some(o => o.category === 'baseline_hygiene' && o.capability === 'node:pollTimer')).toBe(true);
    // Actionable auto_policy opportunities rank ahead of non-policy hotspots, and each tier is descending by impactScore
    expect(report.opportunities[0].category).toBe('auto_policy');
    expect(report.opportunities[0].capability).toBe('web_scrape');
    const firstNonPolicy = report.opportunities.findIndex(o => o.category !== 'auto_policy');
    expect(firstNonPolicy).toBeGreaterThan(0);
    for (let i = 1; i < firstNonPolicy; i++) {
      expect(report.opportunities[i - 1].impactScore).toBeGreaterThanOrEqual(report.opportunities[i].impactScore);
    }
    for (let i = firstNonPolicy + 1; i < report.opportunities.length; i++) {
      expect(report.opportunities[i].category).not.toBe('auto_policy');
      expect(report.opportunities[i - 1].impactScore).toBeGreaterThanOrEqual(report.opportunities[i].impactScore);
    }
  });

  it('uses covering index for findings lookup and coverage queries', async () => {
    const planFindings = await service.all(
      `EXPLAIN QUERY PLAN SELECT COUNT(*) FROM learning_events e WHERE e.user_id=? AND e.capability=? AND e.error_kind=? AND e.type IN ('tool_attempt','tool_outcome') AND e.outcome IN ('failed','blocked')`,
      [USER, 'read_file', 'timeout']
    );
    const planWork = await service.all(
      `EXPLAIN QUERY PLAN SELECT COUNT(DISTINCT work_id) FROM learning_events WHERE user_id=?`,
      [USER]
    );
    expect(JSON.stringify(planFindings)).toContain('COVERING INDEX learning_events_finding_lookup');
    expect(JSON.stringify(planWork)).toContain('COVERING INDEX learning_events_work_lookup');
  });
});
