// betweenRounds: a caller's chance to add text to the conversation after each
// tool round, placed where the serving provider's model will read it.
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./LlmService.js', () => ({ createLlmClient: vi.fn(async () => ({})) }));
vi.mock('./kernel/llmAdapters.js', () => ({ createLlmAdapter: vi.fn() }));
vi.mock('./kernel/contextManager.js', () => ({
  manageContext: vi.fn((messages) => ({ messages, managedTokens: 1 })),
  estimateToolTokens: vi.fn(() => 1),
}));
vi.mock('../execution/LedgerRecorder.js', () => ({ recordLlmCall: vi.fn(async () => {}) }));

import service from './LlmExecutionService.js';
import { createLlmAdapter } from './kernel/llmAdapters.js';
import { registerPort } from '../../utils/runtimePorts.js';

const executeTool = vi.fn(async () => JSON.stringify({ success: true }));
registerPort('orchestrator.tools', { executeTool: (...args) => executeTool(...args), getAvailableToolSchemas: async () => [] });

const NOTICE = '[BOARD] The API moved to /v2.';
const schema = (name) => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } });
const call = (name, id = name) => ({ id, type: 'function', function: { name, arguments: '{}' } });
const reply = (...toolCalls) => ({ responseMessage: { role: 'assistant', content: toolCalls.length ? null : 'Done', ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, toolCalls });

/** An assistant turn as the Anthropic adapter returns it: tool_use blocks, matched by the tool_result blocks that follow. */
const anthropicReply = (...toolCalls) => ({
  responseMessage: { role: 'assistant', content: toolCalls.map((toolCall) => ({ type: 'tool_use', id: toolCall.id, name: toolCall.function.name, input: {} })) },
  toolCalls,
});

const SHAPES = {
  openai: (results) => results,
  anthropic: (results) => [{ role: 'user', content: results.map((result) => ({ type: 'tool_result', tool_use_id: result.tool_call_id, content: result.content })) }],
  gemini: (results) => [{ role: 'user', parts: results.map((result) => ({ functionResponse: { name: result.name, response: { content: result.content } } })) }],
};

function adapterFor(responses, formatToolResults = SHAPES.openai) {
  const requests = [];
  const run = vi.fn(async (messages) => {
    requests.push(structuredClone(messages));
    return responses.shift() || reply();
  });
  createLlmAdapter.mockResolvedValue({ call: run, callStream: run, formatToolResults });
  return requests;
}

const execute = (overrides = {}) => service.executeWithTools({
  provider: 'openai', model: 'test', userId: 'u', messages: [{ role: 'user', content: 'Work.' }],
  toolSchemas: [schema('step')], maxToolRounds: 5, ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  service.cacheEnabled = false;
  service.cache.clear();
});

describe('betweenRounds', () => {
  it('is called once per tool round, with the round and the calls just made', async () => {
    adapterFor([reply(call('step', 'c1')), reply(call('step', 'c2'), call('step', 'c3')), reply()]);
    const betweenRounds = vi.fn(() => null);
    await execute({ betweenRounds });
    expect(betweenRounds.mock.calls.map(([arg]) => [arg.round, arg.toolCalls.map((toolCall) => toolCall.id)])).toEqual([[1, ['c1']], [2, ['c2', 'c3']]]);
  });

  it('adds what it returns after the tool results, for the next model call to read', async () => {
    const requests = adapterFor([reply(call('step')), reply()]);
    const result = await execute({ betweenRounds: () => NOTICE });
    const second = requests[1];
    expect(second.at(-2)).toMatchObject({ role: 'tool' });
    expect(second.at(-1)).toEqual({ role: 'user', content: NOTICE });
    expect(requests[0].some((message) => message.content === NOTICE)).toBe(false);
    expect(result.content).toBe('Done');
  });

  it('leaves every earlier message exactly as it was', async () => {
    const requests = adapterFor([reply(call('step', 'c1')), reply(call('step', 'c2')), reply()]);
    let round = 0;
    await execute({ betweenRounds: () => `${NOTICE} #${++round}` });
    const [, second, third] = requests;
    expect(third.slice(0, second.length)).toEqual(second);
    expect(third.filter((message) => typeof message.content === 'string' && message.content.startsWith(NOTICE))).toHaveLength(2);
  });

  it.each([null, undefined, '', '   ', 42])('adds nothing when it returns %j', async (value) => {
    const requests = adapterFor([reply(call('step')), reply()]);
    await execute({ betweenRounds: () => value });
    expect(requests[1].at(-1)).toMatchObject({ role: 'tool' });
  });

  it('waits for an asynchronous notice', async () => {
    const requests = adapterFor([reply(call('step')), reply()]);
    await execute({ betweenRounds: async () => { await new Promise((resolve) => setTimeout(resolve, 5)); return NOTICE; } });
    expect(requests[1].at(-1).content).toBe(NOTICE);
  });

  it('is not called when the model answers without tools, and is optional', async () => {
    adapterFor([reply()]);
    const betweenRounds = vi.fn();
    await execute({ betweenRounds });
    expect(betweenRounds).not.toHaveBeenCalled();
    adapterFor([reply(call('step')), reply()]);
    await expect(execute()).resolves.toMatchObject({ content: 'Done' });
  });

  it('folds the notice into the last tool result on an Anthropic-shaped history', async () => {
    const requests = adapterFor([anthropicReply(call('step', 'c1'), call('step', 'c2')), reply()], SHAPES.anthropic);
    await execute({ betweenRounds: () => NOTICE });
    const tail = requests[1].at(-1);
    expect(tail.role).toBe('user');
    expect(tail.content.map((block) => block.type)).toEqual(['tool_result', 'tool_result']);
    expect(JSON.stringify(tail.content[1].content)).toContain(NOTICE);
    expect(JSON.stringify(tail.content[0].content)).not.toContain(NOTICE);
  });

  it('adds the notice as a text part on a Gemini-shaped history', async () => {
    const requests = adapterFor([reply(call('step')), reply()], SHAPES.gemini);
    await execute({ betweenRounds: () => NOTICE });
    const tail = requests[1].at(-1);
    expect(tail.parts.at(-1)).toEqual({ text: NOTICE });
    expect(tail.parts[0].functionResponse).toBeTruthy();
  });
});
