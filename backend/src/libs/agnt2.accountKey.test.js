import { describe, it, expect, beforeEach } from 'vitest';
import AGNT, { accountApiKey } from './agnt2.js';
import { issueToolToken } from '../services/security/toolRunAuthority.js';
import { rememberSessionToken, __resetSessionTokenCacheForTests } from '../services/auth/sessionTokenCache.js';

// agnt_auth reaches the account API (api.agnt.gg); it must work in goals and
// routines exactly as it does in the chat.
const authHeaderOf = (agnt) => agnt.auth.client.defaults.headers.Authorization;

beforeEach(() => __resetSessionTokenCacheForTests());

describe('agnt2 account API key', () => {
  it('reaches the account API as the run\'s own account, and this backend as the run', () => {
    rememberSessionToken('signin-owner-1', 'owner-1');
    const runValue = issueToolToken('owner-1');
    const agnt = new AGNT(runValue);
    expect(authHeaderOf(agnt)).toBe('Bearer signin-owner-1');
    expect(agnt.client.defaults.headers.Authorization).toBe(`Bearer ${runValue}`);
  });

  it('never as another account', () => {
    rememberSessionToken('signin-other', 'other-user');
    const agnt = new AGNT(issueToolToken('owner-1'));
    expect(authHeaderOf(agnt)).toBeUndefined();
    expect(accountApiKey(issueToolToken('owner-1'))).toBeNull();
  });

  it('sends nothing it cannot attribute', () => {
    rememberSessionToken('signin-owner-1', 'owner-1');
    expect(accountApiKey('agnt-tool.not-a-real-value')).toBeNull();
  });

  it('leaves an ordinary key unchanged', () => {
    expect(accountApiKey('chat-turn-jwt')).toBe('chat-turn-jwt');
    expect(authHeaderOf(new AGNT('chat-turn-jwt'))).toBe('Bearer chat-turn-jwt');
  });
});
