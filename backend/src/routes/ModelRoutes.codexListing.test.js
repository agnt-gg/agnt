/**
 * The Codex model list is requested for one client version, and a list
 * requested for another version is not served in its place.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const version = { current: '0.150.0' };

vi.mock('../services/ai/cliRuntime/codexVersion.js', () => ({
  codexModelListVersion: async () => version.current,
}));
vi.mock('../services/ai/lastModelsCache.js', async (importOriginal) => ({
  ...(await importOriginal()),
  persistLastModels: vi.fn(),
  getLastSuccessfulEntry: () => null,
}));
vi.mock('../services/auth/AuthManager.js', () => ({
  default: {
    getValidAccessToken: async () => null,
    getConnectedApps: async () => [],
  },
}));

const TOKEN = `h.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-test' } })).toString('base64url')}.s`;
const listRequests = [];
let fetchCodexModels;

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.stubGlobal('fetch', async (url) => {
    const target = new URL(String(url));
    if (!target.pathname.endsWith('/codex/models')) throw new Error('network disabled in this test');
    const requestedFor = target.searchParams.get('client_version');
    listRequests.push(requestedFor);
    return new Response(JSON.stringify({ models: [{ slug: `model-for-${requestedFor}`, display_name: 'Model', visibility: 'list' }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  ({ fetchCodexModels } = await import('./ModelRoutes.js'));
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const ids = (models) => models.map((model) => model.id);

describe('Codex model list and client version', () => {
  it('requests the list for the resolved client version', async () => {
    expect(ids(await fetchCodexModels(TOKEN, { force: true }))).toEqual(['model-for-0.150.0']);
    expect(listRequests).toEqual(['0.150.0']);
  });

  it('serves the cached list while the version is unchanged', async () => {
    expect(ids(await fetchCodexModels(TOKEN))).toEqual(['model-for-0.150.0']);
    expect(listRequests).toEqual(['0.150.0']);
  });

  it('requests a new list when the version changes', async () => {
    version.current = '0.160.0';
    expect(ids(await fetchCodexModels(TOKEN))).toEqual(['model-for-0.160.0']);
    expect(listRequests).toEqual(['0.150.0', '0.160.0']);
  });

  it('escapes the version in the request', async () => {
    version.current = '0.161.0-alpha.1+build';
    await fetchCodexModels(TOKEN);
    expect(listRequests.at(-1)).toBe('0.161.0-alpha.1+build');
  });
});
