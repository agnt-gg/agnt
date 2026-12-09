import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReflexService } from '../services/localModels/reflex/ReflexService.js';

vi.mock('./Middleware.js', () => ({
  authenticateToken: (req, _res, next) => {
    req.user = { id: 'route-test-user' };
    next();
  },
}));

const { createReflexRoutes } = await import('./ReflexRoutes.js');

const HOUR = 3_600_000;
const T0 = Date.now() - 30 * HOUR;
const cleanups = [];

async function startTestApp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnt-reflex-routes-'));
  const service = new ReflexService({ dataDir: dir, exePath: null });
  const app = express();
  app.use(express.json());
  app.use('/api/reflex', createReflexRoutes(() => service));
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  cleanups.push(async () => {
    await service.stop();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}/api/reflex`;
  const call = async (method, route, body) => {
    const response = await fetch(base + route, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  return { service, dir, call };
}

function teach(service, prompt, answer) {
  for (const offset of [0, 10 * HOUR, 21 * HOUR]) {
    service.recordChatTurn({ userId: 'route-test-user', prompt, answer, standalone: true, now: T0 + offset });
  }
}

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

describe('ReflexRoutes', () => {
  it('reports status and saves settings that outlive the service', async () => {
    const { dir, call } = await startTestApp();

    const status = await call('GET', '/status');
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({ ok: true, config: { enabled: true, minSightings: 3 }, engram: { skills: 0 } });

    const saved = await call('POST', '/config', { enabled: false, minSightings: 5 });
    expect(saved.body).toMatchObject({ ok: true, config: { enabled: false, minSightings: 5 } });
    expect(new ReflexService({ dataDir: dir, exePath: null }).config).toMatchObject({ enabled: false, minSightings: 5 });
  });

  it('lists remembered messages and forgets them by text or by id', async () => {
    const { service, call } = await startTestApp();
    teach(service, 'What is the uptime target?', '99.9 percent.');
    teach(service, 'What is the refund window?', '30 days.');

    const listed = await call('GET', '/skills');
    expect(listed.body.skills.map((skill) => [skill.sample, skill.servable])).toEqual([
      ['What is the uptime target?', true],
      ['What is the refund window?', true],
    ]);

    expect((await call('POST', '/skills/forget', { prompt: 'What is the uptime target?' })).body).toEqual({ ok: true, forgotten: true });
    expect((await call('POST', '/skills/forget', {})).status).toBe(400);

    const remainingId = listed.body.skills[1].id;
    expect((await call('DELETE', `/skills/${encodeURIComponent(remainingId)}`)).body).toEqual({ ok: true, forgotten: true });
    expect((await call('DELETE', `/skills/${encodeURIComponent(remainingId)}`)).status).toBe(404);
    expect((await call('GET', '/skills')).body.skills).toEqual([]);
  });

  it('saves, lists and loads snapshots', async () => {
    const { service, call } = await startTestApp();
    teach(service, 'What is the uptime target?', '99.9 percent.');

    expect((await call('POST', '/cartridges/save', { name: 'ops' })).body).toMatchObject({ ok: true, name: 'ops', skills: 1 });
    expect((await call('GET', '/cartridges')).body.cartridges).toEqual([expect.objectContaining({ name: 'ops', skills: 1 })]);

    service.forgetChatSkill('route-test-user', 'What is the uptime target?');
    expect((await call('POST', '/cartridges/load', { name: 'ops' })).body).toMatchObject({ ok: true, skills: 1 });
    expect((await call('POST', '/cartridges/load', {})).status).toBe(400);
    expect((await call('POST', '/cartridges/load', { name: 'missing' })).status).toBe(404);
  });

  it('answers engine calls cleanly when the native engine is absent', async () => {
    const { call } = await startTestApp();
    expect((await call('POST', '/bench', {})).body).toEqual({ ok: false, error: 'native_binary_unavailable' });
    expect((await call('POST', '/canary', {})).body).toEqual({ ok: false, error: 'native_binary_unavailable' });
  });

  it('has no route for history import or folder indexing', async () => {
    const { call } = await startTestApp();
    expect((await call('POST', '/bootstrap', {})).status).toBe(404);
    expect((await call('POST', '/engram/index', { path: '.' })).status).toBe(404);
    expect((await call('GET', '/engram/search?q=test')).status).toBe(404);
  });
});
