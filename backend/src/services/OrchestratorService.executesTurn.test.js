/**
 * A chat turn, executed.
 *
 * The other suites around this module read its source text. None of them runs a
 * turn, so a turn that could not run at all satisfied every one of them. These
 * drive executeChatSegment the way the HTTP handler does — same argument shape —
 * with only the model replaced.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';

vi.mock('./ai/LlmService.js', async (importOriginal) => ({ ...(await importOriginal()), createLlmClient: vi.fn(async () => ({})) }));
vi.mock('./ai/kernel/llmAdapters.js', async (importOriginal) => ({ ...(await importOriginal()), createLlmAdapter: vi.fn() }));

import db, { dbReady } from '../models/database/index.js';
import { createLlmAdapter } from './ai/kernel/llmAdapters.js';
import { executeChatSegment } from './OrchestratorService.js';

const run = (sql, params = []) => new Promise((resolve, reject) => db.run(sql, params, (error) => (error ? reject(error) : resolve())));

/** One scripted model: each step is a reply, a set of tool calls, or both. */
function scriptedAdapter(steps) {
  let step = 0;
  return {
    deferredToolStyle: () => null,
    formatToolResults: (results) => results,
    callStream: vi.fn(async (messages, tools, onChunk) => {
      const { content = null, toolCalls = [] } = steps[Math.min(step++, steps.length - 1)];
      if (content) onChunk({ type: 'content', delta: content, accumulated: content });
      return {
        responseMessage: { role: 'assistant', content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
        toolCalls,
        usage: { input_tokens: 10, output_tokens: 3 },
      };
    }),
  };
}

function recordingTransport() {
  const events = [];
  return {
    events,
    onClose: () => () => {},
    start: vi.fn(),
    finish: vi.fn(),
    reject: vi.fn((status, error) => ({ rejected: status, error })),
    send: (name, payload) => events.push([name, payload]),
  };
}

const names = (transport) => transport.events.map(([name]) => name);
const PIN = { provider: 'openai', model: 'gpt-4o-mini' };

let userId;
beforeAll(async () => {
  await dbReady;
  userId = randomUUID();
  await run('INSERT INTO users(id,email,name) VALUES(?,?,?)', [userId, `${userId}@test.local`, 'turn fixture']);
});
beforeEach(() => vi.clearAllMocks());

describe('executeChatSegment runs a turn', () => {
  it('takes the request from `body` and returns the model\'s reply', async () => {
    const adapter = scriptedAdapter([{ content: 'Mocked reply.' }]);
    createLlmAdapter.mockResolvedValue(adapter);
    const transport = recordingTransport();

    const result = await executeChatSegment(
      { userId, authToken: 'Bearer test', body: { message: 'hello there', ...PIN }, chatType: 'orchestrator', transport },
      {},
    );

    expect(transport.reject).not.toHaveBeenCalled();
    expect(adapter.callStream).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(adapter.callStream.mock.calls[0][0])).toContain('hello there');
    expect(result.error).toBeFalsy();
    expect(result.finalContent).toBe('Mocked reply.');
    expect(result.conversationId).toEqual(expect.any(String));
    expect(names(transport)).toContain('content_delta');
    expect(transport.finish).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('runs the tool the model asked for and hands its result back to the model', async () => {
    const call = { id: 'call_1', type: 'function', function: { name: 'web_search', arguments: JSON.stringify({ query: 'agnt' }) } };
    const adapter = scriptedAdapter([{ toolCalls: [call] }, { content: 'Done.' }]);
    createLlmAdapter.mockResolvedValue(adapter);
    const transport = recordingTransport();
    const dispatchTool = vi.fn(async () => JSON.stringify({ success: true, results: ['fixture'] }));

    const result = await executeChatSegment(
      { userId, authToken: 'Bearer test', body: { message: 'search for agnt', ...PIN }, chatType: 'orchestrator', transport, dispatchTool },
      {},
    );

    expect(transport.reject).not.toHaveBeenCalled();
    expect(dispatchTool).toHaveBeenCalledTimes(1);
    expect(dispatchTool.mock.calls[0][0]).toMatchObject({ toolCallId: 'call_1', name: 'web_search' });
    expect(adapter.callStream).toHaveBeenCalledTimes(2);
    const secondRequest = adapter.callStream.mock.calls[1][0];
    expect(secondRequest.some((message) => message.role === 'tool' && message.tool_call_id === 'call_1')).toBe(true);
    expect(result.error).toBeFalsy();
    expect(result.finalContent).toBe('Done.');
  }, 60_000);

  it('refuses a request that carries no message, before any model call', async () => {
    const adapter = scriptedAdapter([{ content: 'never sent' }]);
    createLlmAdapter.mockResolvedValue(adapter);
    const transport = recordingTransport();

    await executeChatSegment({ userId, authToken: 'Bearer test', body: { ...PIN }, chatType: 'orchestrator', transport }, {});

    expect(transport.reject).toHaveBeenCalledTimes(1);
    expect(transport.reject.mock.calls[0][0]).toBe(400);
    expect(adapter.callStream).not.toHaveBeenCalled();
  }, 60_000);
});
