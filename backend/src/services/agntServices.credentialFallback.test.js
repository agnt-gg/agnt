import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * ONE REFUSAL, NOT EVERY POLL.
 *
 * The receivers call a service on a timer, with nobody signed in. When the
 * credential this install remembered stops being accepted, the poll is refused —
 * and, with nothing done about it, so is every poll after it, because the same
 * credential goes back out each time. A hosted instance has its own key for
 * precisely this case.
 *
 * So a refusal costs one call: the credential is dropped and the request is
 * made again with whatever this install has instead. These tests use the REAL
 * cache, because the part worth proving is that the two agree about what to
 * present next.
 */
vi.mock('./auth/planEntitlements.js', () => ({ hasFeature: async () => true, isEnforcing: () => false }));
vi.mock('./auth/planDenial.js', () => ({ planDenialMessageFor: () => 'upgrade' }));

const KEY = 'agnt_ik_' + 'd'.repeat(64);
const ENV = ['AGNT_TENANT_SLUG', 'AGNT_TENANT_OWNER', 'AGNT_INSTANCE_KEY'];

const jwtFor = (id, secondsFromNow = 3600) =>
  ['x', Buffer.from(JSON.stringify({ id, exp: Math.floor(Date.now() / 1000) + secondsFromNow })).toString('base64url'), 'y'].join('.');

const ok = () => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => '{}' });
const refused = () => ({ ok: false, status: 401, headers: { get: () => null }, text: async () => JSON.stringify({ error: 'authentication_required' }) });

const hosted = { AGNT_TENANT_SLUG: 'charlie', AGNT_TENANT_OWNER: 'owner-1', AGNT_INSTANCE_KEY: KEY };

/**
 * A fetch that records the credential presented AT THE MOMENT of each call.
 *
 * callService builds one header object and replaces the credential in it, so
 * reading `mock.calls` afterwards reports the LAST credential for every call:
 * they all alias the same object. Capturing here is what makes the order of
 * credentials observable at all.
 */
function recordingFetch(...responses) {
  const presented = [];
  const fetchMock = vi.fn(async (_url, init) => {
    presented.push(init.headers.Authorization);
    return responses[Math.min(presented.length - 1, responses.length - 1)]();
  });
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, presented };
}

/** Load the service layer and the real cache it reads, against `env`. */
async function load(env) {
  vi.resetModules();
  for (const name of ENV) delete process.env[name];
  Object.assign(process.env, env);
  const cache = await import('./auth/sessionTokenCache.js');
  cache.__resetSessionTokenCacheForTests();
  const { callService } = await import('./agntServices.js');
  return { cache, callService };
}

describe('callService meets a credential the service will not accept', () => {
  const saved = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const name of ENV) (saved[name] === undefined ? delete process.env[name] : (process.env[name] = saved[name]));
  });

  it('THE REGRESSION: the refused credential is dropped and the call goes out again with the instance key', async () => {
    const { cache, callService } = await load(hosted);
    const stale = jwtFor('owner-1');
    cache.rememberSessionToken(stale, 'owner-1');

    const { presented } = recordingFetch(refused, ok);

    await expect(callService('mobile', '/messages', { retries: 0 })).resolves.toEqual({});

    expect(presented).toEqual([`Bearer ${stale}`, `Bearer ${KEY}`]);
    // And the next poll starts where this call ended, rather than repeating it.
    expect(cache.getSessionToken()).toBe(KEY);
  });

  it('spends none of the backoff attempts doing it', async () => {
    const { cache, callService } = await load(hosted);
    cache.rememberSessionToken(jwtFor('owner-1'), 'owner-1');

    // retries: 0 forbids trying the SAME request again. Presenting a different
    // credential is a different request, and must not be governed by it.
    const fetchMock = vi.fn().mockResolvedValueOnce(refused()).mockResolvedValueOnce(ok());
    vi.stubGlobal('fetch', fetchMock);

    await expect(callService('mobile', '/messages', { retries: 0 })).resolves.toEqual({});
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('tries the replacement once, then reports the refusal', async () => {
    const { cache, callService } = await load(hosted);
    cache.rememberSessionToken(jwtFor('owner-1'), 'owner-1');

    const fetchMock = vi.fn(async () => refused());
    vi.stubGlobal('fetch', fetchMock);

    await expect(callService('mobile', '/messages', { retries: 0 }))
      .rejects.toMatchObject({ status: 401, code: 'authentication_required' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('a desktop has nothing else to present, so one refusal is the whole story', async () => {
    const { cache, callService } = await load({});
    cache.rememberSessionToken(jwtFor('user-1'), 'user-1');

    const fetchMock = vi.fn(async () => refused());
    vi.stubGlobal('fetch', fetchMock);

    await expect(callService('mobile', '/messages', { retries: 0 })).rejects.toMatchObject({ status: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a member's refused call is never retried as the owner", async () => {
    const { cache, callService } = await load(hosted);
    const ownerToken = jwtFor('owner-1');
    cache.rememberSessionToken(ownerToken, 'owner-1');

    const { presented } = recordingFetch(refused);

    await expect(callService('mail', '/inboxes', { actor: 'member-2', retries: 0 })).rejects.toMatchObject({ status: 401 });

    // One call, signed with the key as it was, and the owner's own credential
    // untouched: it is not the one that was refused.
    expect(presented).toEqual([`Bearer ${KEY}`]);
    expect(cache.getSessionToken('owner-1')).toBe(ownerToken);
  });

  it('leaves every other refusal exactly as it was', async () => {
    const { cache, callService } = await load(hosted);
    const token = jwtFor('owner-1');
    cache.rememberSessionToken(token, 'owner-1');

    const fetchMock = vi.fn(async () => ({
      ok: false, status: 402, headers: { get: () => null }, text: async () => JSON.stringify({ error: 'pro_required' }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(callService('mobile', '/messages', { retries: 0 })).rejects.toMatchObject({ status: 402, code: 'pro_required' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(cache.getSessionToken()).toBe(token);
  });
});
