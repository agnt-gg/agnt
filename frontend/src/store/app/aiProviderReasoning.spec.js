import { describe, it, expect } from 'vitest';
import { inferReasoningControl } from './aiProviderReasoning.js';

const values = (control) => control && control.options.map((option) => option.value);

describe('inferReasoningControl', () => {
  it.each([
    ['openai', 'gpt-5', ['default', 'minimal', 'low', 'medium', 'high']],
    ['gemini', 'gemini-2.5-pro', ['default', 'low', 'medium', 'high']],
    ['gemini', 'gemini-2.5-flash', ['default', 'off', 'low', 'medium', 'high']],
    ['deepseek', 'deepseek-reasoner', ['default', 'off', 'high', 'max']],
  ])('%s / %s offers %j', (provider, model, expected) => {
    const control = inferReasoningControl(provider, model);
    expect(control.kind).toBe('effort');
    expect(values(control)).toEqual(expected);
  });

  it.each([
    ['anthropic', 'claude-sonnet-4-5'],
    ['chutes', 'zai-org/GLM-4.6'],
    ['openai', 'gpt-4o'],
    ['', 'gpt-5'],
    ['gemini', ''],
  ])('%s / %s offers no control', (provider, model) => {
    expect(inferReasoningControl(provider, model)).toBeNull();
  });
});
