import { describe, expect, it } from 'vitest';
import { appendTextAfterToolResults } from './turnContinuity.js';

const TEXT = '[NOTE] read me after the tool results';

describe('appendTextAfterToolResults', () => {
  it('adds a user turn after OpenAI-style tool results', () => {
    const messages = [{ role: 'assistant', content: null, tool_calls: [{ id: 'c1' }] }, { role: 'tool', tool_call_id: 'c1', content: 'ok' }];
    expect(appendTextAfterToolResults(messages, TEXT)).toBe('user-turn');
    expect(messages).toHaveLength(3);
    expect(messages[2]).toEqual({ role: 'user', content: TEXT });
    expect(messages[1]).toEqual({ role: 'tool', tool_call_id: 'c1', content: 'ok' });
  });

  it('folds into the last tool_result of an Anthropic-style carrier, without a second user message', () => {
    const carrier = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'first' }, { type: 'tool_result', tool_use_id: 'b', content: 'second' }] };
    const messages = [{ role: 'assistant', content: [] }, carrier];
    expect(appendTextAfterToolResults(messages, TEXT)).toBe('anthropic-tool-result');
    expect(messages).toHaveLength(2);
    expect(messages[1]).not.toBe(carrier);
    expect(messages[1].content[0]).toEqual(carrier.content[0]);
    expect(messages[1].content[1].content).toEqual([{ type: 'text', text: 'second' }, { type: 'text', text: TEXT }]);
    expect(carrier.content[1].content).toBe('second');
  });

  it('appends a text part to a Gemini-style turn', () => {
    const messages = [{ role: 'user', parts: [{ functionResponse: { name: 'x', response: {} } }] }];
    expect(appendTextAfterToolResults(messages, TEXT)).toBe('gemini-parts');
    expect(messages).toHaveLength(1);
    expect(messages[0].parts).toEqual([{ functionResponse: { name: 'x', response: {} } }, { text: TEXT }]);
  });

  it('adds a user turn when the history does not end in tool results', () => {
    const messages = [{ role: 'user', content: [{ type: 'text', text: 'plain' }] }];
    expect(appendTextAfterToolResults(messages, TEXT)).toBe('user-turn');
    expect(messages.at(-1)).toEqual({ role: 'user', content: TEXT });
    const empty = [];
    expect(appendTextAfterToolResults(empty, TEXT)).toBe('user-turn');
    expect(empty).toEqual([{ role: 'user', content: TEXT }]);
  });
});
