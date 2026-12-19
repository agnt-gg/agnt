import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import axios from 'axios';

/**
 * THE KEY STORE IS ASKED AGAIN, WITH SOMETHING IT WILL ACCEPT.
 *
 * Workflow nodes, plugins and the orchestrator all resolve a provider
 * credential through here, with no request in scope. When the credential this
 * install remembered is declined, every one of them was told "not connected" —
 * for as long as the process ran, and however many credentials it actually had.
 *
 * A declined credential is now dropped and the question asked once more with
 * the replacement, so a hosted instance answers from its own key.
 *
 * The database and session discovery are mocked because importing them runs the
 * whole schema boot as an import side effect. The CACHE IS REAL: what these
 * tests are about is the two modules agreeing on what to present.
 */
vi.mock('axios');
vi.mock('../../models/UserModel.js', () => ({ default: { getPreferences: async () => ({ global: {} }) } }));
vi.mock('../../models/database/index.js', () => ({ default: { all: (_sql, _params, cb) => cb(null, []) } }));
vi.mock('../ai/sessionDiscovery.js', () => ({ discoverSessions: () => ({ sessions: [], connected: [], adoptable: [] }) }));
vi.mock('../../routes/Middleware.js', () => ({ getUserTokenFromSession: () => null }));

const KEY = 'agnt_ik_' + 'e'.repeat(64);
const ENV = ['AGNT_TENANT_SLUG', 'AGNT_TENANT_OWNER', 'AGNT_INSTANCE_KEY'];

const jwtFor = (id, secondsFromNow = 3600) =>
  ['x', Buffer.from(JSON.stringify({ id, exp: Math.floor(Date.now() / 1000) + secondsFromNow })).toString('base64url'), 'y'].join('.');

const refusal = () => ({ response: { status: 401 } });
const authorizations = () => axios.get.mock.calls.map(([, config]) => config.headers.Authorization);

const hosted = { AGNT_TENANT_SLUG: 'charlie', AGNT_TENANT_OWNER: 'owner-1', AGNT_INSTANCE_KEY: KEY };

/** Load AuthManager and the real cache it reads, against `env`. */
async function load(env) {
  vi.resetModules();
  vi.clearAllMocks();
  for (const name of ENV) delete process.env[name];
  Object.assign(process.env, env);
  const cache = await import('./sessionTokenCache.js');
  cache.__resetSessionTokenCacheForTests();
  const { default: AuthManager } = await import('./AuthManager.js');
  AuthManager.remoteUrl = 'https://api.example.test';
  return { cache, AuthManager };
}

describe('the remote key store declines the credential it was asked with', () => {
  const saved = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const name of ENV) (saved[name] === undefined ? delete process.env[name] : (process.env[name] = saved[name]));
  });

  it('THE REGRESSION: a provider credential is found on the second ask, with the instance key', async () => {
    const { cache, AuthManager } = await load(hosted);
    const stale = jwtFor('owner-1');
    cache.rememberSessionToken(stale, 'owner-1');

    axios.get.mockRejectedValueOnce(refusal()).mockResolvedValueOnce({ data: { access_token: 'provider-token' } });

    await expect(AuthManager._remoteAccessToken('owner-1', 'google')).resolves.toBe('provider-token');
    expect(authorizations()).toEqual([`Bearer ${stale}`, `Bearer ${KEY}`]);
    expect(cache.getSessionToken('owner-1')).toBe(KEY);
  });

  it('the connected list is asked again the same way', async () => {
    const { cache, AuthManager } = await load(hosted);
    const stale = jwtFor('owner-1');
    cache.rememberSessionToken(stale, 'owner-1');

    axios.get.mockRejectedValueOnce(refusal()).mockResolvedValueOnce({ data: [{ providerId: 'github' }] });

    await expect(AuthManager._remoteConnected(stale, 'owner-1')).resolves.toEqual(['github']);
    expect(authorizations()).toEqual([`Bearer ${stale}`, `Bearer ${KEY}`]);
  });

  it('asks twice at most, however many times it is declined', async () => {
    const { cache, AuthManager } = await load(hosted);
    cache.rememberSessionToken(jwtFor('owner-1'), 'owner-1');

    axios.get.mockRejectedValue(refusal());

    await expect(AuthManager._remoteAccessToken('owner-1', 'google')).resolves.toBeNull();
    expect(axios.get).toHaveBeenCalledTimes(2);
  });

  it('a desktop has nothing else to present, so it asks once', async () => {
    const { cache, AuthManager } = await load({});
    cache.rememberSessionToken(jwtFor('user-1'), 'user-1');

    axios.get.mockRejectedValue(refusal());

    await expect(AuthManager._remoteAccessToken('user-1', 'google')).resolves.toBeNull();
    expect(axios.get).toHaveBeenCalledTimes(1);
  });

  it('"never connected this provider" still costs one ask and keeps the credential', async () => {
    const { cache, AuthManager } = await load(hosted);
    const token = jwtFor('owner-1');
    cache.rememberSessionToken(token, 'owner-1');

    axios.get.mockRejectedValue({ response: { status: 404 } });

    await expect(AuthManager._remoteAccessToken('owner-1', 'notion')).resolves.toBeNull();
    expect(axios.get).toHaveBeenCalledTimes(1);
    expect(cache.getSessionToken('owner-1')).toBe(token);
  });

  it("a member's declined credential is never replaced with the owner's key", async () => {
    const { cache, AuthManager } = await load(hosted);
    const memberToken = jwtFor('member-2');
    cache.rememberSessionToken(memberToken, 'member-2');

    axios.get.mockRejectedValue(refusal());

    await expect(AuthManager._remoteAccessToken('member-2', 'google')).resolves.toBeNull();
    expect(authorizations()).toEqual([`Bearer ${memberToken}`]);
  });
});
