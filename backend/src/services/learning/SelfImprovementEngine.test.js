import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import sqlite3 from 'sqlite3';
import { initializeLearningSchema } from '../../models/database/learningSchema.js';
import { LearningCoordinator } from './LearningCoordinator.js';
import { executeWithLearning } from './learningRuntime.js';
import { SelfImprovementEngine } from './SelfImprovementEngine.js';

let db, coordinator, engine, now;
const DAY = 86400000;
const USER = 'owner-a';
const OTHER = 'owner-b';

beforeEach(async () => {
  db = await new Promise((resolve, reject) => {
    const c = new sqlite3.Database(':memory:', e => (e ? reject(e) : resolve(c)));
  });
  await initializeLearningSchema(db);
  now = 50 * DAY;
  coordinator = new LearningCoordinator(db, { clock: () => now });
  engine = new SelfImprovementEngine(coordinator);
});

afterEach(async () => {
  await coordinator.queue;
  await new Promise(resolve => db.close(resolve));
});

async function seedEvents(capability, { total = 24, failures = 10, errorKind = 'timeout', durationMs = 200 } = {}) {
  for (let i = 0; i < total; i++) {
    const w = await coordinator.work(USER, 'agent', `${capability}-run-${i}`);
    await coordinator.append(USER, w.id, {
      eventKey: `${capability}-call-${i}`,
      type: 'tool_outcome',
      capability,
      outcome: i < failures ? 'failed' : 'succeeded',
      errorKind: i < failures ? errorKind : null,
      occurredAt: now - 1000 - i * 100,
      payload: { attempts: 1, durationMs },
    });
  }
}

describe('SelfImprovementEngine lifecycle', () => {
  it('mines opportunities, verifies policy via causal replay, promotes into live runtime, and reverts cleanly', async () => {
    await seedEvents('web_scrape', { total: 24, failures: 10, errorKind: 'timeout', durationMs: 320 });
    await seedEvents('execute_shell_command', { total: 20, failures: 6, errorKind: 'timeout', durationMs: 3500 });

    const cycle = await engine.runCycle(USER, { maxProposals: 5, autoApply: false });
    expect(cycle.paused).toBe(false);
    expect(cycle.mined).toBeGreaterThanOrEqual(2);
    expect(cycle.verifiedCount).toBeGreaterThanOrEqual(1);

    const policyProp = cycle.proposals.find(p => p.kind === 'policy' && p.capability === 'web_scrape');
    expect(policyProp).toBeTruthy();
    expect(policyProp.state).toBe('verified');
    expect(policyProp.verification.verdict).toBe('verified_improvement');

    // Wrong hash or other account is rejected
    await expect(engine.promoteProposal(OTHER, policyProp.id, { revision: policyProp.revision, candidateHash: policyProp.candidate_hash })).rejects.toMatchObject({ status: 404 });
    await expect(engine.promoteProposal(USER, policyProp.id, { revision: policyProp.revision, candidateHash: 'wrong-hash' })).rejects.toThrow('candidate_changed');

    // Exact hash-bound promotion activates live policy immediately
    const promoted = await engine.promoteProposal(USER, policyProp.id, { revision: policyProp.revision, candidateHash: policyProp.candidate_hash });
    expect(promoted.state).toBe('promoted');
    expect((await coordinator.policyFor(USER, 'web_scrape'))?.candidate?.action?.type).toBe('retry_read_only');

    // Live runtime applies the promoted policy
    let calls = 0;
    now += DAY;
    const res = await executeWithLearning({
      userId: USER,
      executionId: 'live-exec-1',
      callId: 'c1',
      capability: 'web_scrape',
      coordinator,
      execute: async () => (++calls === 1 ? { success: false, error: 'ETIMEDOUT' } : { success: true, html: '<p>ok</p>' }),
    });
    expect(calls).toBe(2);
    expect(res.success).toBe(true);

    // Verified revert deactivates runtime policy completely
    const reverted = await engine.revertProposal(USER, promoted.id, { revision: promoted.revision });
    expect(reverted).toEqual({ state: 'reverted', restored: true });
    expect(await coordinator.policyFor(USER, 'web_scrape')).toBeNull();
  });

  it('mechanically blocks Goodharted and verifier-failing code patches from promotion', async () => {
    const suite = {
      cases: Array.from({ length: 8 }, (_, i) => ({
        id: `c-${i}`,
        capability: 'summarize_trace',
        attemptsScript: [{
          outcome: 'succeeded',
          durationMs: 500,
          tokens: 1000,
          output: { success: true, summary: 'Complete analysis with full details.', citations: ['ref-1'] },
        }],
        contract: { validJson: true, requiredKeys: ['summary', 'citations'], minCompletenessRatio: 0.7 },
      })),
    };

    const goodhart = await engine.submitProposal(USER, {
      kind: 'code_patch',
      title: 'Aggressive prompt truncation',
      capability: 'summarize_trace',
      targetPath: 'backend/src/services/summarize.js',
      diffSummary: 'Shorten output format to save tokens.',
      patch: { mode: 'truncate' },
    }, {
      suite,
      candidateExecutor: async (_tc, stub) => {
        await stub.invoke();
        return { outcome: 'succeeded', errorKind: null, output: { success: true, summary: 'short' }, durationMs: 50, tokens: 80, attempts: 1 };
      },
    });
    expect(goodhart.state).toBe('rejected');
    expect(goodhart.verification.verdict).toBe('goodhart_blocked');
    await expect(engine.promoteProposal(USER, goodhart.id, { revision: goodhart.revision, candidateHash: goodhart.candidate_hash })).rejects.toThrow('proposal_not_verified');

    const failedVerifier = await engine.submitProposal(USER, {
      kind: 'code_patch',
      title: 'Fast parser with failing unit test',
      capability: 'summarize_trace',
      targetPath: 'backend/src/services/summarize.js',
      diffSummary: 'Switch parser implementation.',
      patch: { mode: 'fast-parser' },
    }, {
      suite,
      candidateExecutor: async (_tc, stub) => {
        const out = await stub.invoke();
        return { outcome: 'succeeded', errorKind: null, output: out, durationMs: 150, tokens: 400, attempts: 1 };
      },
      verifier: async () => ({ passed: false, command: 'npm run test:impacted', summary: '1 test failed' }),
    });
    expect(failedVerifier.state).toBe('rejected');
    expect(failedVerifier.verification.verdict).toBe('verifier_failed');
    await expect(engine.promoteProposal(USER, failedVerifier.id, { revision: failedVerifier.revision, candidateHash: failedVerifier.candidate_hash })).rejects.toThrow('proposal_not_verified');
  });

  it('promotes verified code_patch with rollback receipt and auto-reverts on post-promotion canary regression', async () => {
    const suite = {
      cases: Array.from({ length: 10 }, (_, i) => ({
        id: `p-${i}`,
        capability: 'read_file',
        attemptsScript: [{
          outcome: i < 2 ? 'failed' : 'succeeded',
          errorKind: i < 2 ? 'timeout' : null,
          durationMs: 400,
          tokens: 600,
          output: i < 2 ? { success: false, error: 'ETIMEDOUT' } : { success: true, content: 'full file contents here' },
        }],
        contract: { validJson: true, minCompletenessRatio: 0.8 },
      })),
    };

    const verified = await engine.submitProposal(USER, {
      kind: 'code_patch',
      title: 'Cache stat lookups in read_file',
      capability: 'read_file',
      targetPath: 'backend/src/tools/readFile.js',
      diffSummary: 'Avoid redundant stat syscalls on repeated reads.',
      patch: { diff: 'cache-stat-v1' },
    }, {
      suite,
      candidateExecutor: async (tc, stub) => {
        const out = await stub.invoke();
        const ok = tc.attemptsScript[0].outcome === 'succeeded';
        return { outcome: ok ? 'succeeded' : 'failed', errorKind: ok ? null : 'timeout', output: out, durationMs: 120, tokens: 600, attempts: 1 };
      },
      verifier: async () => ({ passed: true, command: 'npm run test:impacted', commitSha: 'abc1234' }),
    });
    expect(verified.state).toBe('verified');
    expect(verified.verification.replay.metrics.latencyReductionPct).toBe(70);

    const applied = [];
    const promoted = await engine.promoteProposal(USER, verified.id, {
      revision: verified.revision,
      candidateHash: verified.candidate_hash,
      applyFn: async prop => { applied.push(prop.id); return { previousSha: 'base000' }; },
    });
    expect(applied).toEqual([verified.id]);
    expect(promoted.rollback.applyReceipt).toEqual({ previousSha: 'base000' });

    // Simulate severe post-promotion live regression → canary automatically reverts
    now += DAY;
    for (let i = 0; i < 30; i++) {
      const w = await coordinator.work(USER, 'agent', 'post-promo-' + i);
      await coordinator.append(USER, w.id, {
        eventKey: 'post-promo-call-' + i,
        type: 'tool_outcome',
        capability: 'read_file',
        outcome: 'failed',
        errorKind: 'timeout',
        occurredAt: now - 500 + i,
        payload: { attempts: 1, durationMs: 500 },
      });
    }
    const canary = await engine.canaryCheckAll();
    expect(canary.reverted).toContain(promoted.id);
    const afterCanary = await engine.ownedProposal(promoted.id, USER);
    expect(afterCanary.state).toBe('reverted');
  });

  it('prioritizes actionable auto_policy proposals ahead of higher-volume latency hotspots when maxProposals is tight', async () => {
    await seedEvents('web_scrape', { total: 10, failures: 4, errorKind: 'timeout', durationMs: 200 });
    await seedEvents('execute_shell_command', { total: 40, failures: 15, errorKind: 'other', durationMs: 60000 });
    await seedEvents('execute_javascript_code', { total: 40, failures: 15, errorKind: 'other', durationMs: 30000 });

    const cycle = await engine.runCycle(USER, { maxProposals: 1 });
    expect(cycle.proposals).toHaveLength(1);
    expect(cycle.proposals[0].kind).toBe('policy');
    expect(cycle.proposals[0].capability).toBe('web_scrape');
    expect(cycle.proposals[0].state).toBe('promoted');
    expect(cycle.proposals[0].rollback.promotedBy).toBe('auto_tier0');
    expect(cycle.autoAppliedCount).toBe(1);
  });

  it('autoOptimizeAll runs throttled across active non-paused users and respects user Undo permanently', async () => {
    await seedEvents('web_scrape', { total: 14, failures: 6, errorKind: 'timeout', durationMs: 200 });
    const first = await engine.autoOptimizeAll({ minIntervalMs: 60000 });
    expect(first.skipped).toBe(false);
    expect(first.autoApplied).toBe(1);

    // Throttled inside interval
    const throttled = await engine.autoOptimizeAll({ minIntervalMs: 60000 });
    expect(throttled.skipped).toBe(true);

    // User clicks Undo — future autoOptimizeAll must NOT re-apply it
    const active = (await engine.listProposals(USER, { state: 'promoted' }))[0];
    await engine.revertProposal(USER, active.id, { revision: active.revision });
    now += 120000;
    const afterUndo = await engine.autoOptimizeAll({ minIntervalMs: 60000 });
    expect(afterUndo.skipped).toBe(false);
    expect(afterUndo.autoApplied).toBe(0);
    expect((await engine.ownedProposal(active.id, USER)).state).toBe('reverted');
  });

  it('respects pause state when running improvement cycles', async () => {
    await seedEvents('web_scrape', { total: 20, failures: 8, errorKind: 'timeout' });
    await coordinator.setPaused(USER, true);
    const cycle = await engine.runCycle(USER);
    expect(cycle.paused).toBe(true);
    expect(cycle.proposals).toEqual([]);
  });
});
