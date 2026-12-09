import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { complete } from './ModelRouter.js';
import { ReflexService } from '../localModels/reflex/ReflexService.js';

const tempDirs = [];

function makeService() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnt-mr-reflex-'));
  tempDirs.push(dir);
  return new ReflexService({ dataDir: dir, exePath: null });
}

function makeDeps(reflex, cloudText = 'Git Status Summary') {
  const cloudCalls = [];
  const recorded = [];
  return {
    cloudCalls,
    recorded,
    deps: {
      loadUserSettings: async () => ({ selectedProvider: 'openai', selectedModel: 'gpt-4o-mini', fallbackEnabled: false }),
      loadCustomProviders: async () => [],
      buildRoutedChain: async () => ({ chain: [], decision: null }),
      createClient: async () => ({}),
      createAdapter: async (provider, _client, model) => ({
        call: async () => {
          cloudCalls.push({ provider, model });
          return { responseMessage: { role: 'assistant', content: cloudText }, usage: { totalTokens: 20 } };
        },
      }),
      recordCall: async (row) => recorded.push(row),
      health: { forUser: () => ({ isAvailable: () => true, recordSuccess: () => {}, recordFailure: () => {} }) },
      accountModel: () => ({ provider: 'openai', model: 'gpt-4o-mini' }),
      getReflex: async () => reflex,
    },
  };
}

const titleCall = (userMessage, assistantReply = 'Here is the status.') => ({
  userId: 'u1',
  origin: 'title',
  messages: [
    { role: 'system', content: 'You name conversations for a sidebar list.' },
    { role: 'user', content: JSON.stringify({ userMessage, assistantReply }) },
  ],
});

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
});

describe('ModelRouter reflex memory for side calls', () => {
  it('asks a model the first time and repeats its answer for the identical call', async () => {
    const reflex = makeService();
    const { deps, cloudCalls, recorded } = makeDeps(reflex, 'Repo Git Status');

    const first = await complete(titleCall('Check git status across agnt-server'), deps);
    expect(first.provider).toBe('openai');
    expect(cloudCalls).toHaveLength(1);

    const second = await complete(titleCall('Check git status across agnt-server'), deps);
    expect(second).toMatchObject({ provider: 'local-reflex', model: 'reflex-memory', text: 'Repo Git Status', usage: null });
    expect(cloudCalls).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(recorded.some((row) => row.provider === 'local-reflex' && row.model === 'reflex-memory')).toBe(true);
  });

  it('asks a model again for a call that differs in any message', async () => {
    const reflex = makeService();
    const { deps, cloudCalls } = makeDeps(reflex, 'Repo Git Status');
    const sharedOpening = 'use your AGNT ads skill to make a cool ad about the following update, keep it under thirty seconds and use the brand colours: ';

    await complete(titleCall(`${sharedOpening}the new Calendly plugin`), deps);
    const differentEnding = await complete(titleCall(`${sharedOpening}the Stripe billing dashboard redesign`), deps);
    const differentReply = await complete(titleCall(`${sharedOpening}the new Calendly plugin`, 'A different reply.'), deps);

    expect(differentEnding.provider).toBe('openai');
    expect(differentReply.provider).toBe('openai');
    expect(cloudCalls).toHaveLength(3);
  });

  it('asks a model when the caller’s check rejects the remembered answer', async () => {
    const reflex = makeService();
    const call = { userId: 'u1', origin: 'suggestion', messages: [{ role: 'user', content: 'Generate follow ups' }] };
    reflex.recordLowStake({ ...call, answer: 'not-json' });

    const { deps, cloudCalls } = makeDeps(reflex, '["Valid suggestion"]');
    const served = await complete({ ...call, validate: (text) => text.startsWith('[') || 'must be a json array' }, deps);
    expect(served.provider).toBe('openai');
    expect(cloudCalls).toHaveLength(1);
  });

  it('is not consulted for high-stake origins or pinned providers', async () => {
    const reflex = makeService();
    const lookup = vi.spyOn(reflex, 'tryLowStake');
    const record = vi.spyOn(reflex, 'recordLowStake');
    const { deps } = makeDeps(reflex, 'High stake eval');

    await complete({ userId: 'u1', origin: 'goal_eval', messages: [{ role: 'user', content: 'Evaluate goal completion' }] }, deps);
    await complete({ ...titleCall('Pinned title'), requested: { provider: 'openai', model: 'gpt-4o-mini' } }, deps);

    expect(lookup).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it('still answers from a model, with a warning, when the memory throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const broken = { tryLowStake: () => { throw new Error('store offline'); }, recordLowStake: () => { throw new Error('store offline'); } };
    const { deps, cloudCalls } = makeDeps(broken, 'Repo Git Status');

    const served = await complete(titleCall('Check git status across agnt-server'), deps);
    expect(served).toMatchObject({ provider: 'openai', text: 'Repo Git Status' });
    expect(cloudCalls).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
