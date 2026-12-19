import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * A CREDENTIAL THE ISSUER REFUSES IS DROPPED, AND SOMETHING ELSE IS PRESENTED.
 *
 * The cache holds a credential until its own `exp`, which is the right rule for
 * the only clock it can read. It is not the only way a credential stops being
 * usable: the issuer can decline one that has not expired, and nothing tells
 * this process that happened except a call coming back refused.
 *
 * Until that signal is acted on, a hosted instance that remembered a sign-in
 * credential keeps presenting it instead of the key it was given for exactly
 * this situation — a key sitting unused one function call away. These tests pin
 * the contract that stops it:
 *
 *   - a refused credential is dropped, and the replacement is reported;
 *   - it is matched BY TOKEN, so a concurrent sign-in survives and a credential
 *     held for several accounts goes from all of them;
 *   - the holder cannot put it straight back;
 *   - the instance's own key is never dropped, so it cannot lock itself out;
 *   - with nothing to fall back on, the answer is "no credential", not a dead one.
 */
import {
  getSessionToken,
  rememberSessionToken,
  rejectSessionToken,
  REJECTED_COOLDOWN_MS,
  __resetSessionTokenCacheForTests,
} from './sessionTokenCache.js';

const KEY = 'agnt_ik_' + 'b'.repeat(64);
const ENV = ['AGNT_INSTANCE_KEY', 'AGNT_TENANT_OWNER', 'AGNT_TENANT_SLUG'];

/** A credential shaped like the ones this cache is handed: readable `exp`, nothing else needed. */
const jwtFor = (id, secondsFromNow = 3600) =>
  ['x', Buffer.from(JSON.stringify({ id, exp: Math.floor(Date.now() / 1000) + secondsFromNow })).toString('base64url'), 'y'].join('.');

describe('a credential the issuer refuses', () => {
  const saved = {};
  beforeEach(() => {
    for (const k of ENV) saved[k] = process.env[k];
    __resetSessionTokenCacheForTests();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    for (const k of ENV) (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]));
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const hosted = () => Object.assign(process.env, { AGNT_INSTANCE_KEY: KEY, AGNT_TENANT_OWNER: 'owner-1', AGNT_TENANT_SLUG: 'charlie' });

  it('THE REGRESSION: a refused sign-in credential gives way to the instance key', () => {
    hosted();
    const stale = jwtFor('owner-1');
    rememberSessionToken(stale, 'owner-1');
    expect(getSessionToken()).toBe(stale);

    // The caller is told what to present, so it can try again without asking
    // the cache a second question.
    expect(rejectSessionToken(stale)).toBe(KEY);
    expect(getSessionToken()).toBe(KEY);
    expect(getSessionToken('owner-1')).toBe(KEY);
  });

  it('drops it for every account holding it, and for nobody else', () => {
    hosted();
    const shared = jwtFor('owner-1');
    const member = jwtFor('member-2');
    rememberSessionToken(shared, 'owner-1');
    rememberSessionToken(shared, 'member-2');
    rememberSessionToken(member, 'member-3');

    rejectSessionToken(shared, 'owner-1');

    expect(getSessionToken('owner-1')).toBe(KEY); // the owner falls back to the key
    expect(getSessionToken('member-2')).toBeNull(); // a member has no fallback
    expect(getSessionToken('member-3')).toBe(member); // untouched: a different credential
  });

  it('leaves a sign-in that landed while the call was in flight alone', () => {
    hosted();
    const stale = jwtFor('owner-1', 3600);
    const fresh = jwtFor('owner-1', 7200);
    rememberSessionToken(stale, 'owner-1');
    rememberSessionToken(fresh, 'owner-1'); // signs in again mid-call

    expect(rejectSessionToken(stale, 'owner-1')).toBe(fresh);
    expect(getSessionToken('owner-1')).toBe(fresh);
  });

  it('is not taken back by a client that keeps presenting it', () => {
    hosted();
    const stale = jwtFor('owner-1');
    rememberSessionToken(stale, 'owner-1');
    rejectSessionToken(stale, 'owner-1');

    rememberSessionToken(stale, 'owner-1');

    expect(getSessionToken()).toBe(KEY);
    expect(getSessionToken('owner-1')).toBe(KEY);
  });

  it('is offered again once the cooldown has passed, so a refusal nobody meant costs one window', () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-11-01T12:00:00Z'));
    hosted();
    const token = jwtFor('owner-1', 24 * 3600);
    rememberSessionToken(token, 'owner-1');
    rejectSessionToken(token, 'owner-1');
    expect(getSessionToken('owner-1')).toBe(KEY);

    vi.setSystemTime(Date.now() + REJECTED_COOLDOWN_MS + 1000);
    rememberSessionToken(token, 'owner-1');

    expect(getSessionToken('owner-1')).toBe(token);
  });

  it('a credential issued after the refusal is adopted immediately', () => {
    hosted();
    const stale = jwtFor('owner-1');
    rememberSessionToken(stale, 'owner-1');
    rejectSessionToken(stale, 'owner-1');

    const fresh = jwtFor('owner-1', 7200);
    rememberSessionToken(fresh, 'owner-1');

    expect(getSessionToken('owner-1')).toBe(fresh);
  });

  it('never drops the instance key, so an instance cannot lock itself out', () => {
    hosted();
    expect(rejectSessionToken(KEY)).toBe(KEY);
    expect(getSessionToken()).toBe(KEY);

    // Nor is it refused on the way back in afterwards.
    rememberSessionToken(KEY, 'owner-1');
    expect(getSessionToken('owner-1')).toBe(KEY);
  });

  it('with nothing to fall back on, reports no credential rather than keeping a dead one', () => {
    for (const k of ENV) delete process.env[k]; // a desktop install
    const stale = jwtFor('user-1');
    rememberSessionToken(stale, 'user-1');

    expect(rejectSessionToken(stale, 'user-1')).toBeNull();
    expect(getSessionToken('user-1')).toBeNull();
    expect(getSessionToken()).toBeNull();
  });

  it('ignores anything that is not a credential, and never throws', () => {
    hosted();
    for (const value of [null, undefined, '', 42, {}, []]) {
      expect(() => rejectSessionToken(value)).not.toThrow();
      expect(rejectSessionToken(value)).toBeNull();
    }
    expect(getSessionToken()).toBe(KEY);
  });
});
