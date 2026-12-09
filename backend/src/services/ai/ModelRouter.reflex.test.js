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
  return new ReflexService({
    dataDir: dir,
    exePath: null,
    enabled: true,
    lowStakeThreshold: 0.45,
    shadowTrainSteps: 0,
  });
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

afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
});

describe('ModelRouter reflex low-stake integration', () => {
  it('escalates on miss, shadow-learns, and serves subsequent low-stake turn locally', async () => {
    const reflex = makeService();
    const { deps, cloudCalls, recorded } = makeDeps(reflex, 'Repo Git Status');

    const first = await complete({
      userId: 'u1',
      origin: 'title',
      messages: [{ role: 'user', content: 'Check git status across agnt-server' }],
    }, deps);
    expect(first.provider).toBe('openai');
    expect(cloudCalls.length).toBe(1);

    const second = await complete({
      userId: 'u1',
      origin: 'title',
      messages: [{ role: 'user', content: 'Check git status across agnt-server' }],
    }, deps);
    expect(second.provider).toBe('local-reflex');
    expect(second.text).toBe('Repo Git Status');
    expect(cloudCalls.length).toBe(1);
    await new Promise((r) => setTimeout(r, 10));
    expect(recorded.some((r) => r.provider === 'local-reflex')).toBe(true);
  });

  it('falls through to cloud when caller validator rejects local candidate', async () => {
    const reflex = makeService();
    reflex.enqueueShadowReceipt({
      userId: 'u1',
      origin: 'suggestion',
      prompt: 'Generate follow ups',
      answer: 'not-json',
    });
    const { deps, cloudCalls } = makeDeps(reflex, '["Valid suggestion"]');
    const res = await complete({
      userId: 'u1',
      origin: 'suggestion',
      messages: [{ role: 'user', content: 'Generate follow ups' }],
      validate: (txt) => txt.startsWith('[') || 'must be json array',
    }, deps);
    expect(res.provider).toBe('openai');
    expect(cloudCalls.length).toBe(1);
  });

  it('never uses reflex pre-model for high-stake origins or pinned providers', async () => {
    const reflex = makeService();
    const spy = vi.spyOn(reflex, 'tryLowStake');
    const { deps } = makeDeps(reflex, 'High stake eval');

    await complete({
      userId: 'u1',
      origin: 'goal_eval',
      messages: [{ role: 'user', content: 'Evaluate goal completion' }],
    }, deps);
    await complete({
      userId: 'u1',
      origin: 'title',
      requested: { provider: 'openai', model: 'gpt-4o-mini' },
      messages: [{ role: 'user', content: 'Pinned title' }],
    }, deps);

    expect(spy).not.toHaveBeenCalled();
  });
});
