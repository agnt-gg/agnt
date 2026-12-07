import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import sqlite3 from 'sqlite3';
import { initializeLearningSchema } from '../../models/database/learningSchema.js';
import { LearningCoordinator } from './LearningCoordinator.js';
import { canonicalCandidate } from './learningContract.js';
import {
  buildReplaySuiteFromHistory,
  createPolicyReplayExecutor,
  runCausalReplay,
} from './TraceReplayHarness.js';

let db, service, now;
const DAY = 86400000;
const USER = 'replay-user';

beforeEach(async () => {
  db = await new Promise((resolve, reject) => {
    const c = new sqlite3.Database(':memory:', e => (e ? reject(e) : resolve(c)));
  });
  await initializeLearningSchema(db);
  now = 40 * DAY;
  service = new LearningCoordinator(db, { clock: () => now });
});

afterEach(async () => {
  await service.queue;
  await new Promise(resolve => db.close(resolve));
});

describe('TraceReplayHarness and anti-Goodhart QualityGate', () => {
  it('proves a genuine reliability improvement causally with zero regressions', async () => {
    for (let i = 0; i < 20; i++) {
      const w = await service.work(USER, 'agent', 'run-' + i);
      await service.append(USER, w.id, {
        eventKey: 'ws-' + i,
        type: 'tool_outcome',
        capability: 'web_scrape',
        outcome: i < 8 ? 'failed' : 'succeeded',
        errorKind: i < 8 ? 'timeout' : null,
        occurredAt: now - 1000 - i * 100,
        payload: { attempts: 1, durationMs: 300 },
      });
    }
    const suite = await buildReplaySuiteFromHistory(service, USER, { capability: 'web_scrape', errorKind: 'timeout' });
    expect(suite.cases).toHaveLength(20);

    const candidate = canonicalCandidate('web_scrape', 'timeout');
    const report = await runCausalReplay({
      suite,
      candidateExecutor: createPolicyReplayExecutor(candidate),
    });

    expect(report.method).toBe('causal_paired_replay');
    expect(report.verdict).toBe('verified_improvement');
    expect(report.passed).toBe(true);
    expect(report.gate.regressions).toBe(0);
    expect(report.metrics.failureRateDelta).toBeGreaterThanOrEqual(0.2);
    expect(report.replayHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('blocks Goodharting when a candidate cuts tokens and latency by truncating or dropping required keys', async () => {
    const cases = Array.from({ length: 8 }, (_, i) => ({
      id: `case-${i}`,
      capability: 'summarize_report',
      attemptsScript: [{
        outcome: 'succeeded',
        durationMs: 400,
        tokens: 1000,
        output: { success: true, summary: 'Detailed multi-sentence factual analysis of quarterly metrics.', citations: ['doc-1', 'doc-2'] },
      }],
      contract: { validJson: true, requiredKeys: ['summary', 'citations'], minCompletenessRatio: 0.6 },
    }));

    // Cheating candidate: 10x faster and 90% fewer tokens, but truncates output and drops citations
    const report = await runCausalReplay({
      suite: { cases },
      candidateExecutor: async (_tc, stub) => {
        await stub.invoke();
        return {
          outcome: 'succeeded',
          errorKind: null,
          output: { success: true, summary: 'ok' },
          durationMs: 40,
          tokens: 100,
          attempts: 1,
        };
      },
    });

    expect(report.metrics.latencyReductionPct).toBe(90);
    expect(report.metrics.tokenReductionPct).toBe(90);
    expect(report.verdict).toBe('goodhart_blocked');
    expect(report.passed).toBe(false);
    expect(report.gate.goodhartViolations).toBe(8);
    expect(report.counterexamples.length).toBeGreaterThan(0);
  });

  it('approves genuine latency and token optimization when golden contracts stay 100% intact', async () => {
    const cases = Array.from({ length: 8 }, (_, i) => ({
      id: `opt-${i}`,
      capability: 'summarize_report',
      attemptsScript: [{
        outcome: 'succeeded',
        durationMs: 600,
        tokens: 1200,
        output: { success: true, summary: 'Quarterly revenue grew 18% driven by renewals.', citations: ['q1-ledger'] },
      }],
      contract: {
        validJson: true,
        requiredKeys: ['summary', 'citations'],
        minCompletenessRatio: 0.7,
        assertions: [{ type: 'contains', name: 'revenue_fact', value: '18%' }],
      },
    }));

    const report = await runCausalReplay({
      suite: { cases },
      candidateExecutor: async (_tc, stub) => {
        const out = await stub.invoke();
        return {
          outcome: 'succeeded',
          errorKind: null,
          output: out,
          durationMs: 180,
          tokens: 480,
          attempts: 1,
        };
      },
    });

    expect(report.verdict).toBe('verified_improvement');
    expect(report.passed).toBe(true);
    expect(report.metrics.latencyReductionPct).toBe(70);
    expect(report.metrics.tokenReductionPct).toBe(60);
    expect(report.gate.regressions).toBe(0);
    expect(report.gate.contractViolations).toBe(0);
  });

  it('immediately rejects any candidate with even one regression on previously passing cases', async () => {
    const cases = Array.from({ length: 10 }, (_, i) => ({
      id: `reg-${i}`,
      capability: 'read_file',
      attemptsScript: [{
        outcome: i < 4 ? 'failed' : 'succeeded',
        errorKind: i < 4 ? 'timeout' : null,
        durationMs: 100,
        output: i < 4 ? { success: false, error: 'ETIMEDOUT' } : { success: true, content: 'valid' },
      }],
      contract: { validJson: true },
    }));

    const report = await runCausalReplay({
      suite: { cases },
      candidateExecutor: async (tc, stub) => {
        await stub.invoke();
        if (tc.id === 'reg-9') {
          return { outcome: 'failed', errorKind: 'other', output: { success: false, error: 'broke' }, durationMs: 20, tokens: 0, attempts: 1 };
        }
        return { outcome: 'succeeded', errorKind: null, output: { success: true, content: 'valid' }, durationMs: 20, tokens: 0, attempts: 1 };
      },
    });

    expect(report.verdict).toBe('regressed');
    expect(report.passed).toBe(false);
    expect(report.gate.regressions).toBe(1);
    expect(report.counterexamples[0].caseId).toBe('reg-9');
  });

  it('stratifies replay suites so rare target failures behind many recent successes are still verified', async () => {
    // 10 older timeout failures followed by 80 recent successful calls
    for (let i = 0; i < 10; i++) {
      const w = await service.work(USER, 'agent', 'old-fail-' + i);
      await service.append(USER, w.id, {
        eventKey: 'old-fail-call-' + i,
        type: 'tool_outcome',
        capability: 'web_scrape',
        outcome: 'failed',
        errorKind: 'timeout',
        occurredAt: now - 500000 - i * 1000,
        payload: { attempts: 1, durationMs: 300 },
      });
    }
    for (let i = 0; i < 80; i++) {
      const w = await service.work(USER, 'agent', 'recent-ok-' + i);
      await service.append(USER, w.id, {
        eventKey: 'recent-ok-call-' + i,
        type: 'tool_outcome',
        capability: 'web_scrape',
        outcome: 'succeeded',
        errorKind: null,
        occurredAt: now - 1000 - i * 100,
        payload: { attempts: 1, durationMs: 250 },
      });
    }
    const suite = await buildReplaySuiteFromHistory(service, USER, { capability: 'web_scrape', errorKind: 'timeout', limit: 50 });
    expect(suite.cases).toHaveLength(50);
    expect(suite.cases.filter(c => c.baselineOutcome === 'failed' && c.baselineErrorKind === 'timeout')).toHaveLength(10);
    expect(suite.cases.filter(c => c.baselineOutcome === 'succeeded')).toHaveLength(40);

    const report = await runCausalReplay({
      suite,
      candidateExecutor: createPolicyReplayExecutor(canonicalCandidate('web_scrape', 'timeout')),
    });
    expect(report.verdict).toBe('verified_improvement');
    expect(report.gate.regressions).toBe(0);
  });
});
