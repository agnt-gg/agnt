import { describe, it, expect } from 'vitest';
import { resolveDefaultImageRoute, selectImageModel } from './tools/mediaTools.js';

describe('resolveDefaultImageRoute', () => {
  it('uses antigravity directly when it is the account provider and signed in', async () => {
    const route = await resolveDefaultImageRoute('u1', {
      resolveAccountImageProvider: async () => 'antigravity',
      antigravitySubscriptionSignedIn: async () => true,
      chatGptSubscriptionSignedIn: async () => true,
    });
    expect(route).toEqual({ provider: 'antigravity', fallbackProvider: null });
  });

  it('uses Codex first and falls back to antigravity when account has no image provider', async () => {
    const route = await resolveDefaultImageRoute('u1', {
      resolveAccountImageProvider: async () => null,
      antigravitySubscriptionSignedIn: async () => true,
      chatGptSubscriptionSignedIn: async () => true,
    });
    expect(route).toEqual({ provider: 'openai', fallbackProvider: 'antigravity' });
  });

  it('uses Codex first and keeps the user account image provider as fallback', async () => {
    const route = await resolveDefaultImageRoute('u1', {
      resolveAccountImageProvider: async () => 'gemini',
      antigravitySubscriptionSignedIn: async () => true,
      chatGptSubscriptionSignedIn: async () => true,
    });
    expect(route).toEqual({ provider: 'openai', fallbackProvider: 'gemini' });
  });

  it('uses antigravity when Codex is not signed in and account provider cannot make images', async () => {
    const route = await resolveDefaultImageRoute('u1', {
      resolveAccountImageProvider: async () => null,
      antigravitySubscriptionSignedIn: async () => true,
      chatGptSubscriptionSignedIn: async () => false,
    });
    expect(route).toEqual({ provider: 'antigravity', fallbackProvider: null });
  });

  it('uses the account API provider when no subscriptions are signed in', async () => {
    const route = await resolveDefaultImageRoute('u1', {
      resolveAccountImageProvider: async () => 'gemini',
      antigravitySubscriptionSignedIn: async () => false,
      chatGptSubscriptionSignedIn: async () => false,
    });
    expect(route).toEqual({ provider: 'gemini', fallbackProvider: null });
  });

  it('returns null when nothing is configured or signed in', async () => {
    const route = await resolveDefaultImageRoute('u1', {
      resolveAccountImageProvider: async () => null,
      antigravitySubscriptionSignedIn: async () => false,
      chatGptSubscriptionSignedIn: async () => false,
    });
    expect(route).toEqual({ provider: null, fallbackProvider: null });
  });
});

describe('selectImageModel', () => {
  const caps = { defaultModel: 'gpt-image-1', models: ['gpt-image-1.5', 'gpt-image-1', 'gpt-image-2'] };

  it('picks the default when live', () => {
    expect(selectImageModel(undefined, ['gpt-image-1', 'gpt-image-2'], caps)).toEqual({ ok: true, model: 'gpt-image-1' });
  });

  it('falls back to a live model when omitted and the static default was retired', () => {
    expect(selectImageModel(undefined, ['gpt-image-2'], caps)).toEqual({ ok: true, model: 'gpt-image-2' });
    expect(selectImageModel(undefined, ['grok-imagine-image', 'grok-imagine-image-2.0'], {
      defaultModel: 'grok-imagine-image-pro',
      models: ['grok-imagine-image-pro', 'grok-imagine-image'],
    })).toEqual({ ok: true, model: 'grok-imagine-image' });
  });

  it('still rejects an explicit model not in the live list', () => {
    expect(selectImageModel('retired-model', ['gpt-image-2'], caps)).toEqual({ ok: false, model: 'retired-model' });
  });
});
