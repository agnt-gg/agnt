import { describe, it, expect, vi } from 'vitest';
import { validateBrokerTarget, brokerFetch } from './credentialBroker.js';

const publicLookup = async () => [{ address: '140.82.121.6', family: 4 }];
const privateLookup = async () => [{ address: '169.254.169.254', family: 4 }];

describe('credentialBroker', () => {
  it('allows matching HTTPS provider hosts resolving to public IPs', async () => {
    const url = await validateBrokerTarget('github', 'https://api.github.com/user', { lookupImpl: publicLookup });
    expect(url).toBe('https://api.github.com/user');
  });

  it('rejects non-HTTPS, unlisted hosts, and private DNS targets', async () => {
    await expect(validateBrokerTarget('github', 'http://api.github.com/user', { lookupImpl: publicLookup })).rejects.toThrow(/HTTPS/);
    await expect(validateBrokerTarget('github', 'https://evil.example/steal', { lookupImpl: publicLookup })).rejects.toThrow(/not allowed/);
    await expect(validateBrokerTarget('github', 'https://api.github.com/user', { lookupImpl: privateLookup })).rejects.toThrow(/not allowed/);
    await expect(validateBrokerTarget('unknown', 'https://api.github.com/user', { lookupImpl: publicLookup })).rejects.toThrow(/allowlist/);
  });

  it('injects credential server-side, disables redirects, and overrides caller auth headers', async () => {
    const fetchMock = vi.fn(async (_url, opts) => ({
      status: 200,
      ok: true,
      headers: new Map([['content-type', 'application/json']]),
      text: async () => JSON.stringify({ seenAuth: opts.headers.Authorization, redirect: opts.redirect }),
    }));

    const res = await brokerFetch({
      providerId: 'openai',
      url: 'https://api.openai.com/v1/models',
      headers: { Authorization: 'Bearer caller-spoof', 'X-Trace': '1' },
      resolveCredential: async () => 'sk-real-secret',
      lookupImpl: publicLookup,
      fetchImpl: fetchMock,
    });

    expect(res.ok).toBe(true);
    const parsed = JSON.parse(res.body);
    expect(parsed.seenAuth).toBe('Bearer sk-real-secret');
    expect(parsed.redirect).toBe('manual');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
