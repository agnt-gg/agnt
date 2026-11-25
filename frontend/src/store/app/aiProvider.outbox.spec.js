/**
 * An account setting changed here is kept until the server accepts it.
 * The bug: a setter changed the setting locally and only logged a failed save, so the next
 * start loaded the server's older value over it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'vuex';
import aiProvider from './aiProvider.js';
import { invalidateAllFreshness } from '../_utils/withFreshness.js';
import { saveUserSettings, flushUserSettings, waitingSettings, settleWaitingSettings } from '@/services/settingsOutbox.js';

let server; // what the server holds
let times; // when the server says each setting was chosen (the default AI as `defaultAi`)
let failWrites; // true: every PUT fails as if offline
let puts;

const timeKey = (key) => (key === 'selectedProvider' || key === 'selectedModel' ? 'defaultAi' : key);

/** The server's rule (UserModel.keepNewerSettings): a setting the account chose strictly later stays. */
function stubServer() {
  puts = [];
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    const method = options.method || 'GET';
    if (url.endsWith('/users/settings') && method === 'GET') return { ok: true, json: async () => ({ ...server, changedAt: { ...times } }) };
    if (url.endsWith('/users/settings') && method === 'PUT') {
      const body = JSON.parse(options.body);
      puts.push(body);
      if (failWrites) throw new Error('network down');
      if ('toolOutputCap' in body && body.toolOutputCap === -1) return { ok: false, status: 400, text: async () => 'bad cap' };
      const { changedAt = {}, changeSource, ...fields } = body;
      const ignored = [];
      for (const [key, value] of Object.entries(fields)) {
        const at = Number.isFinite(changedAt[key]) ? changedAt[key] : Date.now();
        const tk = timeKey(key);
        if (times[tk] > at) {
          if (!ignored.some((i) => i.key === tk)) ignored.push({ key: tk, changedAt: times[tk] });
          continue;
        }
        server[key] = value;
        times[tk] = Math.max(times[tk] ?? 0, at);
      }
      return { ok: true, status: 200, json: async () => ({ ignored }) };
    }
    if (url.endsWith('/metadata')) return { ok: true, json: async () => ({ success: true, metadata: {} }) };
    return { ok: true, json: async () => ({ models: [] }) };
  }));
}

const makeStore = () =>
  createStore({
    modules: {
      aiProvider: {
        ...aiProvider,
        state: () => ({ ...aiProvider.state, providers: [...aiProvider.state.providers], customProviders: [], allModels: {}, loadingModels: {}, modelMetadata: {} }),
      },
    },
  });

beforeEach(() => {
  invalidateAllFreshness();
  localStorage.clear();
  localStorage.setItem('token', 'synthetic-test-token');
  server = { selectedProvider: 'Anthropic', selectedModel: 'm', customInstructions: 'old', routingMode: 'static' };
  times = {};
  failWrites = false;
  stubServer();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('a setting whose save failed', () => {
  it('★ is not overwritten at the next start, and is sent then', async () => {
    failWrites = true;
    const store = makeStore();
    await store.dispatch('aiProvider/setCustomInstructions', 'be brief');
    expect(waitingSettings()).toEqual(new Set(['customInstructions']));

    // Restart, back online: the server still has the old text.
    failWrites = false;
    const restarted = makeStore();
    restarted.commit('aiProvider/SET_CUSTOM_INSTRUCTIONS', 'be brief'); // what this device shows
    await restarted.dispatch('aiProvider/loadUserSettings');

    expect(restarted.state.aiProvider.customInstructions).toBe('be brief');
    expect(server.customInstructions).toBe('be brief');
    expect(waitingSettings()).toEqual(new Set());
  });

  it('a saved setting still loads from the server as before', async () => {
    const store = makeStore();
    await store.dispatch('aiProvider/setRoutingMode', 'dynamic');
    expect(waitingSettings()).toEqual(new Set());
    server.routingMode = 'static'; // changed elsewhere later
    const restarted = makeStore();
    await restarted.dispatch('aiProvider/loadUserSettings');
    expect(restarted.state.aiProvider.routingMode).toBe('static');
  });
});

describe('the outbox', () => {
  it('sends everything waiting with the next save, and clears what the server accepted', async () => {
    failWrites = true;
    await saveUserSettings({ routingMode: 'dynamic' });
    await saveUserSettings({ maxToolRounds: 50 });
    failWrites = false;
    await flushUserSettings();
    const { changedAt, ...sent } = puts.at(-1);
    expect(sent).toEqual({ routingMode: 'dynamic', maxToolRounds: 50 });
    expect(Object.keys(changedAt).sort()).toEqual(['maxToolRounds', 'routingMode']);
    expect(waitingSettings()).toEqual(new Set());
  });

  it('a value the server refuses is dropped on its own; the others still save', async () => {
    failWrites = true;
    await saveUserSettings({ routingMode: 'dynamic' });
    await saveUserSettings({ toolOutputCap: -1 });
    failWrites = false;
    await flushUserSettings();
    expect(server.routingMode).toBe('dynamic');
    expect(waitingSettings()).toEqual(new Set());
  });

  it('every save carries the time each setting was changed, not its change source', async () => {
    const before = Date.now();
    await saveUserSettings({ selectedProvider: 'Anthropic', selectedModel: 'x', changeSource: 'settings-picker' });
    const { changedAt } = puts.at(-1);
    expect(Object.keys(changedAt).sort()).toEqual(['selectedModel', 'selectedProvider']);
    expect(changedAt.selectedModel).toBeGreaterThanOrEqual(before);
  });

  it('keeps each account\u2019s waiting settings apart', async () => {
    failWrites = true;
    await saveUserSettings({ routingMode: 'dynamic' }, 'token-of-alice');
    expect(waitingSettings('token-of-alice')).toEqual(new Set(['routingMode']));
    expect(waitingSettings('token-of-bob')).toEqual(new Set());
  });
});

describe('a change that waited never overwrites a newer one from another device', () => {
  // The bug: a save that failed here waited, then won at every start and was sent with no time,
  // replacing what the account had chosen since on another device.
  it('\u2605 at the next start the account\u2019s later choice applies, and the waiting one is dropped unsent', async () => {
    failWrites = true;
    const store = makeStore();
    await store.dispatch('aiProvider/setCustomInstructions', 'stale, from this device');
    // Another device chose after this one did, and before this one starts again.
    await new Promise((resolve) => setTimeout(resolve, 5));
    server.customInstructions = 'newer, from another device';
    times.customInstructions = puts.at(-1).changedAt.customInstructions + 1;

    failWrites = false;
    const restarted = makeStore();
    restarted.commit('aiProvider/SET_CUSTOM_INSTRUCTIONS', 'stale, from this device'); // what this device shows
    await restarted.dispatch('aiProvider/loadUserSettings');

    expect(restarted.state.aiProvider.customInstructions).toBe('newer, from another device');
    expect(server.customInstructions).toBe('newer, from another device');
    expect(waitingSettings()).toEqual(new Set());
    expect(puts.filter((p) => p.customInstructions === 'stale, from this device')).toHaveLength(1); // only the failed try
  });

  it('\u2605 sent before any start, the older change is refused by the server and cleared here', async () => {
    failWrites = true;
    await saveUserSettings({ customInstructions: 'stale' });
    // Another device chose after this one did: a save sent without its time would be dated now
    // and win, which is the bug.
    await new Promise((resolve) => setTimeout(resolve, 5));
    server.customInstructions = 'newer';
    times.customInstructions = puts.at(-1).changedAt.customInstructions + 1;
    failWrites = false;
    await flushUserSettings();
    expect(server.customInstructions).toBe('newer');
    expect(waitingSettings()).toEqual(new Set());
  });

  it('a waiting change newer than the account\u2019s is still kept and sent', async () => {
    failWrites = true;
    await saveUserSettings({ routingMode: 'dynamic' });
    times.routingMode = 1; // the account chose it long before
    expect(settleWaitingSettings({ ...times })).toEqual(new Set(['routingMode']));
    failWrites = false;
    await flushUserSettings();
    expect(server.routingMode).toBe('dynamic');
  });

  it('the default AI settles as one choice: a later account choice drops both halves and the source', async () => {
    failWrites = true;
    await saveUserSettings({ selectedProvider: 'Anthropic', selectedModel: 'x', changeSource: 'settings-picker' });
    expect(settleWaitingSettings({ defaultAi: 1 })).toEqual(new Set(['selectedProvider', 'selectedModel']));
    expect(settleWaitingSettings({ defaultAi: Date.now() + 1000 })).toEqual(new Set());
    failWrites = false;
    puts.length = 0;
    await flushUserSettings();
    expect(puts).toHaveLength(0); // nothing left to send, not even the change source
  });

  it('a server that sends no times keeps the waiting change, as before', async () => {
    failWrites = true;
    await saveUserSettings({ routingMode: 'dynamic' });
    expect(settleWaitingSettings(undefined)).toEqual(new Set(['routingMode']));
  });
});
