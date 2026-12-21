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
    expect((await call('/learning/opportunities', 'other')).status).toBe(410);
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

  it('retires synthetic in-process proposal/opportunity endpoints with 410 and serves proof-chain receipts', async () => {
    expect((await call('/learning/opportunities', 'owner')).status).toBe(410);
    expect((await call('/learning/impact', 'owner')).status).toBe(410);
    expect((await call('/learning/proposals/run', 'owner', { maxProposals: 4 })).status).toBe(410);
    expect((await call('/learning/proposals', 'owner', { kind: 'prompt_patch' })).status).toBe(410);

    const chain = await call('/learning/proof-chain', 'owner');
    expect(chain.status).toBe(200);
    expect(Array.isArray(chain.body.chain)).toBe(true);
  });

  it('limits RSI endpoints to the instance owner when configured', async () => {
    const prevSlug = process.env.AGNT_TENANT_SLUG;
    const prevOwner = process.env.AGNT_TENANT_OWNER;
    process.env.AGNT_TENANT_SLUG = 'test-tenant';
    process.env.AGNT_TENANT_OWNER = 'owner';
    try {
      for (const [path, body] of [
        ['/learning/proof-chain', undefined],
        ['/learning/rsi-overview', undefined],
        ['/learning/rsi/config', { paused: true }],
        ['/learning/rsi/run', {}],
        ['/learning/rsi/branches/sample-slug/merge', {}],
        ['/learning/rsi/branches/sample-slug/reject', {}],
      ]) {
        const res = await call(path, 'other', body);
        expect(res.status, path).toBe(403);
        expect(res.body.error, path).toBe('owner_required');
      }
      const ownerChain = await call('/learning/proof-chain', 'owner');
      expect(ownerChain.status).toBe(200);
    } finally {
      if (prevSlug === undefined) delete process.env.AGNT_TENANT_SLUG;
      else process.env.AGNT_TENANT_SLUG = prevSlug;
      if (prevOwner === undefined) delete process.env.AGNT_TENANT_OWNER;
      else process.env.AGNT_TENANT_OWNER = prevOwner;
    }
  });
});
