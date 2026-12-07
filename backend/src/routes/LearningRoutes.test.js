import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express from 'express';
import http from 'node:http';
import sqlite3 from 'sqlite3';
import { initializeLearningSchema } from '../models/database/learningSchema.js';
import { LearningCoordinator } from '../services/learning/LearningCoordinator.js';

vi.mock('./Middleware.js', () => ({
  authenticateToken: (req, res, next) => {
    if (!req.headers['x-test-user']) return res.status(401).json({ error: 'account_required' });
    req.user = { userId: req.headers['x-test-user'] };
    next();
  },
}));

let db, service, server, base, finding;

beforeAll(async () => {
  db = await new Promise((resolve, reject) => {
    const c = new sqlite3.Database(':memory:', e => (e ? reject(e) : resolve(c)));
  });
  await initializeLearningSchema(db);
  service = new LearningCoordinator(db);
  for (let i = 0; i < 25; i++) {
    const w = await service.work('owner', 'agent', 'run-' + i);
    await service.append('owner', w.id, {
      eventKey: 'e-' + i,
      type: 'tool_outcome',
      capability: 'read_file',
      outcome: i < 5 ? 'failed' : 'succeeded',
      errorKind: i < 5 ? 'timeout' : null,
      occurredAt: Date.now() - 1000,
      payload: { attempts: 1, durationMs: 180 },
    });
    await service.append('owner', w.id, {
      eventKey: 'ws-' + i,
      type: 'tool_outcome',
      capability: 'web_scrape',
      outcome: i < 8 ? 'failed' : 'succeeded',
      errorKind: i < 8 ? 'timeout' : null,
      occurredAt: Date.now() - 900,
      payload: { attempts: 1, durationMs: 750 },
    });
  }
  finding = (await service.summary('owner')).findings.find(f => f.capability === 'read_file');
  const { createLearningRoutes } = await import('./LearningRoutes.js');
  const app = express();
  app.use(express.json());
  app.use('/learning', createLearningRoutes(async () => service));
  server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise(r => server.close(r));
  await new Promise(r => db.close(r));
});

const call = async (path, user, body) => {
  const r = await fetch(base + path, {
    method: body !== undefined ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...(user ? { 'x-test-user': user } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, body: await r.json() };
};

describe('real account-scoped learning API', () => {
  it('requires an authenticated account and never returns another account evidence', async () => {
    expect((await call('/learning')).status).toBe(401);
    expect((await call('/learning', 'other')).body.findings).toEqual([]);
    expect((await call('/learning/events', 'other')).body.events).toEqual([]);
    expect((await call('/learning/opportunities', 'other')).body.opportunities).toEqual([]);
    expect((await call('/learning/proposals', 'other')).body.proposals).toEqual([]);
  });

  it('blocks cross-account actions before exposing object details', async () => {
    const r = await call('/learning/findings/' + finding.id + '/approve', 'other', { revision: finding.revision, candidateHash: finding.candidate_hash });
    expect(r.status).toBe(404);
    expect(r.body.error).toBe('not_found');
  });

  it('runs owner approval with hash binding and rejects arbitrary payloads', async () => {
    expect((await call('/learning/findings/' + finding.id + '/approve', 'owner', { revision: finding.revision, candidateHash: finding.candidate_hash, action: 'send_email' })).status).toBe(400);
    const r = await call('/learning/findings/' + finding.id + '/approve', 'owner', { revision: finding.revision, candidateHash: finding.candidate_hash });
    expect(r.status).toBe(200);
    expect(r.body.trial.state).toBe('watching');
    expect((await call('/learning/trials/' + r.body.trial.id + '/undo', 'other', { revision: 1 })).status).toBe(404);
    expect((await call('/learning/trials/' + r.body.trial.id + '/undo', 'owner', { revision: 1 })).body.restored).toBe(true);
  });

  it('mines opportunities, runs verified proposals, promotes with hash binding, and reverts over HTTP', async () => {
    const opps = await call('/learning/opportunities', 'owner');
    expect(opps.status).toBe(200);
    expect(opps.body.opportunities.some(o => o.capability === 'web_scrape')).toBe(true);

    const dryRun = await call('/learning/proposals/run', 'owner', { maxProposals: 4, autoApply: false });
    expect(dryRun.status).toBe(200);
    const verified = dryRun.body.proposals.find(p => p.capability === 'web_scrape' && p.state === 'verified');
    expect(verified).toBeTruthy();

    expect((await call('/learning/proposals/' + verified.id + '/promote', 'other', { revision: verified.revision, candidateHash: verified.candidate_hash })).status).toBe(404);
    expect((await call('/learning/proposals/' + verified.id + '/promote', 'owner', { revision: verified.revision, candidateHash: 'bad-hash' })).status).toBe(409);

    // Default autoApply=true auto-promotes Tier 0 safe read-only policies immediately
    const autoRun = await call('/learning/proposals/run', 'owner', { maxProposals: 4 });
    expect(autoRun.status).toBe(200);
    const autoPromoted = autoRun.body.proposals.find(p => p.capability === 'web_scrape' && p.state === 'promoted');
    expect(autoPromoted).toBeTruthy();
    expect(autoPromoted.rollback.autoApplied).toBe(true);

    // User Undo reverts cleanly and is respected on subsequent cycles
    const reverted = await call('/learning/proposals/' + autoPromoted.id + '/revert', 'owner', { revision: autoPromoted.revision });
    expect(reverted.status).toBe(200);
    expect(reverted.body.restored).toBe(true);
    const rerunAfterUndo = await call('/learning/proposals/run', 'owner', { maxProposals: 4 });
    expect(rerunAfterUndo.body.proposals.find(p => p.id === autoPromoted.id)?.state).toBe('reverted');
  });

  it('submits custom prompt_patch proposals and serves account-scoped impact metrics over HTTP', async () => {
    const submit = await call('/learning/proposals', 'owner', {
      kind: 'prompt_patch',
      title: 'Trim verbose tool loop context',
      capability: 'llm:orchestrator',
      targetPath: 'agent_memory:orchestrator:trim',
      diffSummary: 'Keep prompt prefix stable and request concise slices.',
      patch: { targetType: 'prompt_guidance', guidanceText: 'Batch read-only calls and request targeted line slices.', targetReductionPct: 30 },
    });
    expect(submit.status).toBe(200);
    expect(submit.body.proposal.state).toBe('verified');
    expect(submit.body.proposal.autonomyTier).toBe('tier1_canary');
    expect(submit.body.proposal.verification.verdict).toBe('canary_ready');
    expect(submit.body.proposal.verification.replay).toBeNull();

    const impactA = await call('/learning/impact?windowDays=90', 'owner');
    expect(impactA.status).toBe(200);
    expect(impactA.body.proposals.byKind.prompt_patch).toBeGreaterThanOrEqual(1);
    // Honest impact reporting: unmeasured live canaries do NOT inflate verified token savings
    expect(impactA.body.verifiedGains.avgTokenReductionPct).toBe(0);
    expect(impactA.body.verifiedGains.totalReplayRegressions).toBe(0);

    const impactB = await call('/learning/impact?windowDays=90', 'other');
    expect(impactB.status).toBe(200);
    expect(impactB.body.proposals.total).toBe(0);
  });
});
