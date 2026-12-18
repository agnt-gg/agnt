import { describe, it, expect, vi } from 'vitest';
import { AnthropicAdapter } from './kernel/transports/anthropicMessages.js';
import { buildAnthropicStreamRequestParams } from './kernel/transports/anthropicMessagesStream.js';
import { complete } from './ModelRouter.js';
import { formatTaskOutputForReview, taskReviewPrompt } from '../goal/taskReview.js';
import { scoreCandidates } from './kernel/DynamicChain.js';
import { classifyIntent } from '../../utils/shared/routingIntent.js';
import { getModelMetadata, getModelCost } from '../../utils/shared/providers/pricing.js';
import { getProviderConfig } from '../../utils/shared/providers/catalog.js';

describe('Anthropic cacheMode: none for one-shot calls', () => {
  const sampleMessages = [
    { role: 'system', content: 'You are a concise assistant.' },
    { role: 'user', content: 'Return 3 follow-up chips.' },
  ];

  it('omits all cache_control markers when adapter.options.cacheMode is none', () => {
    const adapter = new AnthropicAdapter({}, 'claude-opus-5-5', 'anthropic', { cacheMode: 'none' });
    const { requestParams } = buildAnthropicStreamRequestParams(adapter, sampleMessages, [], {}, { nonStream: true });
    expect(JSON.stringify(requestParams)).not.toContain('cache_control');
  });

  it('omits all cache_control markers on claude-code when context.cacheMode is none', () => {
    const adapter = new AnthropicAdapter({}, 'claude-opus-5-5', 'claude-code', {});
    const { requestParams } = buildAnthropicStreamRequestParams(adapter, sampleMessages, [], { cacheMode: 'none' }, { nonStream: true });
    expect(JSON.stringify(requestParams)).not.toContain('cache_control');
  });

  it('keeps 1h cache_control markers by default for multi-turn conversations', () => {
    const adapter = new AnthropicAdapter({}, 'claude-opus-5-5', 'anthropic', {});
    const { requestParams } = buildAnthropicStreamRequestParams(adapter, sampleMessages, [], {}, { nonStream: true });
    expect(JSON.stringify(requestParams)).toContain('"ttl":"1h"');
  });
});

describe('ModelRouter one-shot cacheMode default', () => {
  const makeDeps = (seenOpts) => ({
    loadUserSettings: async () => ({ selectedProvider: 'anthropic', selectedModel: 'claude-opus-5-5', routingMode: 'static' }),
    loadCustomProviders: async () => [],
    buildRoutedChain: async () => ({ chain: [], decision: null }),
    health: { forUser: () => ({ isAvailable: () => true, recordSuccess: () => {}, recordFailure: () => {} }) },
    createClient: async () => ({}),
    createAdapter: async (_p, _c, _m, opts) => {
      seenOpts.push(opts);
      return { call: async () => ({ responseMessage: { role: 'assistant', content: 'ok' }, usage: { input_tokens: 10, output_tokens: 5 } }) };
    },
    recordCall: async () => null,
    getReflex: async () => null,
  });

  it('sets cacheMode none for toolless conversationless one-shot calls', async () => {
    const seenOpts = [];
    await complete({
      userId: 'u1',
      origin: 'suggestion',
      messages: [{ role: 'user', content: 'chips please' }],
    }, makeDeps(seenOpts));
    expect(seenOpts[0]).toMatchObject({ cacheMode: 'none' });
  });

  it('preserves default caching when conversationId is present', async () => {
    const seenOpts = [];
    await complete({
      userId: 'u1',
      origin: 'chat',
      conversationId: 'conv-123',
      messages: [{ role: 'user', content: 'hello' }],
    }, makeDeps(seenOpts));
    expect(seenOpts[0].cacheMode).toBeUndefined();
  });
});

describe('taskReviewPrompt bounded output formatting', () => {
  it('leaves small task outputs verbatim', () => {
    const small = { content: 'All checks passed.', toolExecutions: [{ name: 'run', response: 'ok' }] };
    expect(formatTaskOutputForReview(small)).toBe(JSON.stringify(small, null, 2));
  });

  it('bounds oversized 400KB+ toolExecutions while keeping first and final calls', () => {
    const calls = Array.from({ length: 60 }, (_, i) => ({
      name: `tool_${i}`,
      arguments: { cmd: `step ${i} ` + 'x'.repeat(2000) },
      response: `OUT_${i}_START ` + 'y'.repeat(8000) + ` OUT_${i}_END`,
    }));
    const huge = { content: 'HEAD_SUMMARY ' + 'z'.repeat(40_000) + ' TAIL_SUMMARY', toolExecutions: calls };
    const formatted = formatTaskOutputForReview(huge);
    expect(formatted.length).toBeLessThan(62_000);
    expect(formatted).toContain('HEAD_SUMMARY');
    expect(formatted).toContain('TAIL_SUMMARY');
    expect(formatted).toContain('tool_0');
    expect(formatted).toContain('tool_59');
    expect(formatted).toContain('OUT_59_END');
    expect(taskReviewPrompt({ title: 'T', description: 'D' }, huge, {})).toContain('tool_59');
  });
});

describe('Catalog pricing & low-stake mechanical routing efficiency', () => {
  it('prices gpt-6.3-astra accurately on openai and openai-codex and prefers it over gpt-6-astra', () => {
    const codexMeta = getModelMetadata('openai-codex', 'gpt-6.3-astra');
    const apiMeta = getModelMetadata('openai', 'gpt-6.3-astra');
    expect(codexMeta).toMatchObject({ contextWindow: 1050000, inputCostPer1M: 8.0, outputCostPer1M: 40.0, inputCacheReadCostPer1M: 0.4 });
    expect(apiMeta).toMatchObject({ contextWindow: 272000, inputCostPer1M: 8.0, outputCostPer1M: 40.0, inputCacheReadCostPer1M: 0.4 });

    const cost = getModelCost('openai-codex', 'gpt-6.3-astra', 1_000_000, 10_000, { cacheReadTokens: 950_000 });
    // 50k uncached @ $8/M = $0.40, 950k cached @ $0.40/M = $0.38, 10k out @ $40/M = $0.40 => $1.18
    expect(cost.totalCost).toBeCloseTo(1.18, 4);

    const codexCfg = getProviderConfig('openai-codex');
    expect(codexCfg.fallbackModels.indexOf('gpt-6.3-astra')).toBeLessThan(codexCfg.fallbackModels.indexOf('gpt-6-astra'));

    const fableMeta = getModelMetadata('claude-code', 'claude-fable-5-2');
    expect(fableMeta).toMatchObject({ contextWindow: 1000000, inputCostPer1M: 10.0, outputCostPer1M: 50.0 });
  });

  it('routes low-stake mechanical suggestions to cheap models ahead of heavy frontier seats under balanced policy', () => {
    const intent = classifyIntent({ origin: 'suggestion', outputTokens: 200 });
    const cheapMetered = {
      provider: 'groq', model: 'openai/gpt-oss-20b', credentialed: true, healthy: true, subscription: false,
      inputCostPer1M: 0.075, outputCostPer1M: 0.30, contextWindow: 128000, supportsTools: true, reasoning: false,
    };
    const heavySeat = {
      provider: 'openai-codex', model: 'gpt-6-astra', credentialed: true, healthy: true, subscription: true,
      notionalCostPer1M: 0.50, inputCostPer1M: 10.0, outputCostPer1M: 50.0, contextWindow: 1050000, supportsTools: true, reasoning: true,
    };
    const ranked = scoreCandidates([heavySeat, cheapMetered], { intent, lambda: 0.5 });
    expect(ranked[0].provider).toBe('groq');
  });
});
