import { describe, it, expect } from 'vitest';
import { getModelMetadata, getModelCost, getCacheEconomics, isCachedRateKnown, isSubscriptionProvider } from './providerConfigs.js';

// Rates: aistudio.google.com/docs/pricing and
// platform.claude.com/docs/en/about-claude/pricing, read 2026-11-29.
const perM = (tokens, rate) => (tokens * rate) / 1e6;

describe('antigravity models carry the vendor metered rate', () => {
  it.each([
    ['gemini-4-neon', 3.0, 15.0],
    ['gemini-4-carbon', 4.0, 20.0],
    ['gemini-4-argon', 4.0, 20.0],
    ['gemini-4-hydrogen', 1.5, 7.5],
    ['gemini-3.8-flash', 0.75, 3.75],
    ['claude-opus-5-5', 4.0, 20.0],
    ['claude-sonnet-5-5', 2.0, 10.0],
  ])('%s is $%s in / $%s out', (model, input, output) => {
    const meta = getModelMetadata('antigravity', model);
    expect(meta.inputCostPer1M).toBe(input);
    expect(meta.outputCostPer1M).toBe(output);
  });

  it('prices an Orchestrator turn at its planner rate', () => {
    expect(getModelMetadata('antigravity', 'gemini-pro-orchestrator').inputCostPer1M).toBe(3.0);
    expect(getModelMetadata('antigravity', 'gemini-pro-orchestrator-neon').inputCostPer1M).toBe(3.0);
    expect(getModelMetadata('antigravity', 'gemini-pro-orchestrator-argon').inputCostPer1M).toBe(4.0);
  });

  it('prices the open-weight model at a published hosted rate, never unknown or free', () => {
    const cost = getModelCost('antigravity', 'gpt-oss-120b-medium', 1e6, 1e6);
    expect(cost).toBeTruthy();
    expect(cost.totalCost).toBeCloseTo(0.15 + 0.6, 12);
  });

  it('keeps the plan-specific context window rather than the API one', () => {
    expect(getModelMetadata('antigravity', 'gemini-4-neon').contextWindow).toBe(524288);
    expect(getModelMetadata('antigravity', 'claude-opus-5-5').contextWindow).toBe(200000);
  });

  it('stays notional: the plan is not billed per token', () => {
    expect(isSubscriptionProvider('antigravity')).toBe(true);
  });
});

describe('antigravity cache economics follow the model vendor', () => {
  it('bills Gemini cache reads at the published cached rate', () => {
    const cost = getModelCost('antigravity', 'gemini-4-neon', 100000, 500, { cacheReadTokens: 90000 });
    expect(cost.totalCost).toBeCloseTo(perM(10000, 3.0) + perM(90000, 0.15) + perM(500, 15.0), 12);
  });

  it('bills Claude cache writes at the published write rate', () => {
    const cost = getModelCost('antigravity', 'claude-opus-5-5', 10000, 0, { cacheCreation5mTokens: 4000 });
    expect(cost.totalCost).toBeCloseTo(perM(6000, 4.0) + perM(4000, 5.0), 12);
  });

  it('maps vendors by model prefix and marks the rate known', () => {
    expect(getCacheEconomics('antigravity', 'gemini-4-carbon')).toMatchObject({ readMult: 0.1, known: true });
    expect(getCacheEconomics('antigravity', 'claude-sonnet-5-5')).toMatchObject({ readMult: 0.1, write5mMult: 1.25, known: true });
    expect(isCachedRateKnown('antigravity', 'gemini-4-hydrogen')).toBe(true);
  });

  it('ANTI-VACUITY: a model of neither vendor gets no borrowed economics', () => {
    expect(getCacheEconomics('antigravity', 'gpt-oss-120b-medium').known).toBe(false);
  });
});

describe('the Claude 5.5 pair is priced for claude-code too', () => {
  it('uses the 5.5 rate, not the older Opus 5 fallback', () => {
    expect(getModelMetadata('claude-code', 'claude-opus-5-5').inputCostPer1M).toBe(4.0);
    expect(getModelMetadata('claude-code', 'claude-sonnet-5-5').inputCostPer1M).toBe(2.0);
  });

  it('uses the published 0.05x cache read, not the family 0.1x', () => {
    const cost = getModelCost('claude-code', 'claude-sonnet-5-5', 100000, 0, { cacheReadTokens: 100000 });
    expect(cost.totalCost).toBeCloseTo(perM(100000, 0.1), 12);
  });
});
