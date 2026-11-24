/**
 * An account setting changed here is kept until the server accepts it.
 * The bug: a setter changed the setting locally and only logged a failed save, so the next
 * start loaded the server's older value over it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'vuex';
import aiProvider from './aiProvider.js';
import { invalidateAllFreshness } from '../_utils/withFreshness.js';
import { saveUserSettings, flushUserSettings, waitingSettings } from '@/services/settingsOutbox.js';

let server; // what the server holds
let failWrites; // true: every PUT fails as if offline
let puts;

function stubServer() {
  puts = [];
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    const method = options.method || 'GET';
    if (url.endsWith('/users/settings') && method === 'GET') return { ok: true, json: async () => ({ ...server }) };
    if (url.endsWith('/users/settings') && method === 'PUT') {
      const body = JSON.parse(options.body);
      puts.push(body);
      if (failWrites) throw new Error('network down');
      if ('toolOutputCap' in body && body.toolOutputCap === -1) return { ok: false, status: 400, text: async () => 'bad cap' };
      Object.assign(server, body);
      return { ok: true, status: 200, json: async () => ({}) };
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
    expect(puts.at(-1)).toEqual({ routingMode: 'dynamic', maxToolRounds: 50 });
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

  it('keeps each account\u2019s waiting settings apart', async () => {
    failWrites = true;
    await saveUserSettings({ routingMode: 'dynamic' }, 'token-of-alice');
    expect(waitingSettings('token-of-alice')).toEqual(new Set(['routingMode']));
    expect(waitingSettings('token-of-bob')).toEqual(new Set());
  });
});
