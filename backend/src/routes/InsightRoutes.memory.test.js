// The memory screen lists, adds, edits and deletes agent memories through
// these routes. Each one is called here the way the frontend store calls it.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import http from 'http';

const memory = vi.hoisted(() => ({
  findByUserId: vi.fn(), findByAgentId: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn(),
}));
vi.mock('./Middleware.js', () => ({
  authenticateToken: (req, res, next) => {
    const user = req.headers['x-test-user'];
    if (!user) return res.status(401).json({ error: 'auth' });
    req.user = { userId: user };
    next();
  },
}));
vi.mock('../models/AgentMemoryModel.js', () => ({ default: memory }));
vi.mock('../models/InsightModel.js', () => ({ default: {} }));
vi.mock('../models/EvolutionSettingsModel.js', () => ({ default: {} }));
vi.mock('../models/AgentModel.js', () => ({ default: { findAllByUserId: vi.fn(async () => [{ id: 'kept-agent' }]) } }));

const { default: InsightRoutes } = await import('./InsightRoutes.js');

let server, base;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/insights', InsightRoutes);
  await new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}/api/insights`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));
beforeEach(() => Object.values(memory).forEach((fn) => fn.mockReset()));

const call = async (method, path, body, user = 'alice') => {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(user ? { 'x-test-user': user } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};

describe('agent memory routes', () => {
  it('lists every memory of the signed-in user', async () => {
    memory.findByUserId.mockResolvedValue([{ id: 'm1' }, { id: 'm2' }]);
    expect(await call('GET', '/memory')).toEqual({ status: 200, body: { success: true, memories: [{ id: 'm1' }, { id: 'm2' }], count: 2 } });
    expect(memory.findByUserId).toHaveBeenCalledWith('alice', { limit: 5000, sort: 'recent' });
  });

  it('lists one agent\'s memories for the signed-in user', async () => {
    memory.findByAgentId.mockResolvedValue([{ id: 'm1' }]);
    expect((await call('GET', '/memory/agent-1?memoryType=fact')).body).toEqual({ success: true, memories: [{ id: 'm1' }] });
    expect(memory.findByAgentId).toHaveBeenCalledWith('agent-1', { memoryType: 'fact', userId: 'alice' });
  });

  it('adds a memory, and refuses one with no content', async () => {
    memory.create.mockResolvedValue('new-id');
    expect((await call('POST', '/memory/agent-1', {})).status).toBe(400);
    expect(memory.create).not.toHaveBeenCalled();
    expect((await call('POST', '/memory/agent-1', { content: 'Prefers short replies' })).body).toEqual({ success: true, id: 'new-id' });
    expect(memory.create).toHaveBeenCalledWith({ agentId: 'agent-1', userId: 'alice', memoryType: 'fact', content: 'Prefers short replies' });
  });

  it('edits a memory and reports whether a row changed', async () => {
    memory.update.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    expect((await call('PUT', '/memory/entry/m1', { content: 'Edited' })).body).toEqual({ success: true, updated: true });
    expect((await call('PUT', '/memory/entry/m1', { content: 'Edited' })).body).toEqual({ success: true, updated: false });
    expect(memory.update).toHaveBeenCalledWith('m1', 'alice', { content: 'Edited', relevanceScore: undefined, memoryType: undefined });
  });

  it('deletes a memory and reports whether a row changed', async () => {
    memory.delete.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    expect((await call('DELETE', '/memory/entry/m1')).body).toEqual({ success: true, deleted: true });
    expect((await call('DELETE', '/memory/entry/m1')).body).toEqual({ success: true, deleted: false });
    expect(memory.delete).toHaveBeenCalledWith('m1', 'alice');
  });

  it('clears memories of agents that no longer exist, and no others', async () => {
    memory.findByUserId.mockResolvedValue([
      { id: 'a', agent_id: 'kept-agent' }, { id: 'b', agent_id: 'gone-agent' }, { id: 'c', agent_id: 'orchestrator' },
    ]);
    memory.delete.mockResolvedValue(1);
    expect((await call('DELETE', '/memory/orphaned')).body).toEqual({ success: true, deleted: 1 });
    expect(memory.delete.mock.calls).toEqual([['b', 'alice']]);
  });

  it('answers 401 without a session', async () => {
    for (const [method, path] of [['GET', '/memory'], ['POST', '/memory/agent-1'], ['PUT', '/memory/entry/m1'], ['DELETE', '/memory/entry/m1'], ['DELETE', '/memory/orphaned']]) {
      expect((await call(method, path, method === 'GET' || method === 'DELETE' ? undefined : { content: 'x' }, null)).status).toBe(401);
    }
    expect(memory.create).not.toHaveBeenCalled();
  });
});
