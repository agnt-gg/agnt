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

const cleanups = [];

async function startTestApp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnt-reflex-routes-'));
  const svc = new ReflexService({ dataDir: dir, exePath: null, enabled: true, shadowTrainSteps: 0 });
  const app = express();
  app.use(express.json());
  app.use('/api/reflex', createReflexRoutes(() => svc, async () => []));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  cleanups.push(async () => {
    await svc.stop();
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return `http://127.0.0.1:${server.address().port}`;
}

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

describe('ReflexRoutes', () => {
  it('exposes status, config update, cartridge save/list, and engram search', async () => {
    const base = await startTestApp();

    const st = await (await fetch(`${base}/api/reflex/status`)).json();
    expect(st.ok).toBe(true);
    expect(st.engram.vramBytes).toBe(0);

    const cfg = await (await fetch(`${base}/api/reflex/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confidenceThreshold: 0.7 }),
    })).json();
    expect(cfg.config.confidenceThreshold).toBe(0.7);

    const saved = await (await fetch(`${base}/api/reflex/cartridges/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ops' }),
    })).json();
    expect(saved.ok).toBe(true);

    const list = await (await fetch(`${base}/api/reflex/cartridges`)).json();
    expect(list.cartridges.some((c) => c.name === 'ops')).toBe(true);

    const srch = await (await fetch(`${base}/api/reflex/engram/search?q=test`)).json();
    expect(srch.ok).toBe(true);
  });
});
