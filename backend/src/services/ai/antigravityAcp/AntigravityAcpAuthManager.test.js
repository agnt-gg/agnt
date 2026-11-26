import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE_AGY = path.join(here, '__fixtures__', 'fakeAgy.mjs');
const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agnt-acp-auth-'));
process.env.AGNT_AGY_GEMINI_HOME = tempHome;

const { AcpConnection } = await import('./acpConnection.js');
const { AntigravityAcpAuthManager } = await import('./AntigravityAcpAuthManager.js');

const connections = [];
function managerWith(env = {}) {
  const connection = new AcpConnection({ command: process.execPath, args: [FAKE_AGY], env: { ...process.env, ...env } });
  connections.push(connection);
  return new AntigravityAcpAuthManager({ connection });
}

afterAll(async () => {
  await Promise.all(connections.map((connection) => connection.stop()));
  fs.rmSync(tempHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('AntigravityAcpAuthManager', () => {
  it('reports a signed-in account with its tier and offered models', async () => {
    const manager = managerWith();
    const status = await manager.checkApiUsable();
    expect(status).toMatchObject({ available: true, apiUsable: true, source: 'antigravity-cli', tier: 'Google AI Pro', paidTier: 'Google AI Pro' });
    expect(status.models).toEqual(['gemini-4-neon', 'gemini-3.8-flash']);
    expect(await manager.getAccessToken()).toBe('antigravity-cli-session');
    expect(await manager.refreshAccessToken()).toEqual({ success: true });
  });

  it('caches the probe and refreshes it on request', async () => {
    const manager = managerWith();
    const first = await manager.probe();
    expect(await manager.probe()).toBe(first);
    expect(await manager.probe({ forceRefresh: true })).not.toBe(first);
  });

  it('reports a signed-out CLI as not connected, never with a token', async () => {
    const manager = managerWith({ FAKE_AGY_AUTH: 'missing' });
    const status = await manager.checkApiUsable();
    expect(status).toMatchObject({ available: false, apiUsable: false, installed: true });
    expect(status.hint).toMatch(/Sign in to Antigravity/);
    expect(await manager.getAccessToken()).toBeNull();
    expect(await manager.refreshAccessToken()).toMatchObject({ success: false, revoked: true });
  });

  it('reports a missing CLI as not installed', async () => {
    const manager = new AntigravityAcpAuthManager({ connection: new AcpConnection({ resolveBinary: () => null }) });
    expect(await manager.checkApiUsable()).toMatchObject({ available: false, installed: false });
  });

  it('completes sign-in at once when agy is already signed in', async () => {
    const manager = managerWith();
    const { sessionId, authUrl, alreadySignedIn } = await manager.startOAuth();
    expect(alreadySignedIn).toBe(true);
    expect(authUrl).toMatch(/^https:\/\//);
    expect(manager.getSessionStatus(sessionId)).toEqual({ status: 'success' });
    expect(manager.getSessionStatus('unknown')).toMatchObject({ status: 'error' });
  });

  it('keeps the legacy cooldown surface inert', () => {
    const manager = managerWith();
    expect(manager.isCoolingDown()).toBe(false);
    expect(manager.cooldownMsLeft()).toBe(0);
    expect(manager.isUsingApiKey()).toBe(false);
  });
});
