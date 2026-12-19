/**
 * Chat turns, executed.
 *
 * The other suites around this module read its source text. None of them runs a
 * turn, so a turn that could not run at all satisfied every one of them. These
 * drive executeChatSegment the way a route does, with only the model and the
 * tools replaced by scripts (orchestrator/turn/turnScenarios.testkit.js), and
 * assert on what the turn sent, asked the model, ran, returned and stored.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('./ai/LlmService.js', async (importOriginal) => ({ ...(await importOriginal()), createLlmClient: vi.fn(async () => ({})) }));
vi.mock('./ai/kernel/llmAdapters.js', async (importOriginal) => ({ ...(await importOriginal()), createLlmAdapter: vi.fn() }));

import { createLlmAdapter } from './ai/kernel/llmAdapters.js';
import * as orchestrator from './OrchestratorService.js';
import { TURN_SCENARIOS, TRIMMED_RESULT, createTurnHarness, eventNames, eventsNamed } from './orchestrator/turn/turnScenarios.testkit.js';

const scenarios = new Map(TURN_SCENARIOS.map((scenario) => [scenario.key, scenario]));
const FIXTURE_RESULT = JSON.stringify({ success: true, results: ['fixture'] });
const TIMEOUT = 60_000;
const played = new Set();

async function play(key) {
  played.add(key);
  createLlmAdapter.mockReset();
  const h = await createTurnHarness({ impl: orchestrator, createLlmAdapter, key });
  await scenarios.get(key).run(h);
  const trace = await h.finish();
  return { h, trace, turns: trace.turns, first: trace.turns[0], last: trace.turns.at(-1), executions: trace.footprint.agent_executions || [] };
}

const providersCalled = (turn) => turn.modelCalls.map((call) => call.provider);
const toolResultsSent = (call) => call.messages.filter((message) => message.role === 'tool').map((message) => message.content);
const finished = (turn) => turn.transport.at(-1)[0] === 'finish' && eventNames(turn).at(-1) === 'done';

describe('a plain turn', () => {
  it('takes the request from `body` and returns the reply the model gave', async () => {
    const { first, executions } = await play('text');
    expect(first.threw).toBeNull();
    expect(first.modelCalls).toHaveLength(1);
    expect(JSON.stringify(first.modelCalls[0].messages)).toContain('hello there');
    expect(first.result).toMatchObject({ status: 'response_ended', finalContent: 'Mocked reply.', error: null, runtimeSelection: { provider: 'openai', model: 'gpt-4o-mini' } });
    expect(first.result.conversationId).toEqual(expect.any(String));
    expect(eventNames(first)).toEqual(expect.arrayContaining(['conversation_started', 'content_delta', 'final_content']));
    expect(finished(first)).toBe(true);
    expect(executions).toHaveLength(1);
    expect(executions[0]).toMatchObject({ status: 'completed', final_response: 'Mocked reply.', tool_calls_count: 0 });
  }, TIMEOUT);

  it('runs the tool the model asked for and hands its result back to the model', async () => {
    const { first, executions } = await play('tool');
    expect(first.toolDispatches).toEqual([{ toolCallId: 'c1', name: 'web_search', args: { query: 'agnt' } }]);
    expect(first.modelCalls).toHaveLength(2);
    expect(toolResultsSent(first.modelCalls[1])).toEqual([FIXTURE_RESULT]);
    expect(eventNames(first)).toEqual(expect.arrayContaining(['tool_start', 'tool_end', 'tool_executions']));
    expect(first.result).toMatchObject({ status: 'response_ended', finalContent: 'Done.' });
    expect(executions[0]).toMatchObject({ status: 'completed', tool_calls_count: 1 });
  }, TIMEOUT);

  it('refuses a request that carries no message, before any model call', async () => {
    const { first, executions } = await play('no-message');
    expect(first.transport).toEqual([['reject', 400, expect.stringContaining('required')]]);
    expect(first.modelCalls).toHaveLength(0);
    expect(executions).toHaveLength(0);
  }, TIMEOUT);
});

describe('steering', () => {
  it('does not confirm a steer when the next request fails', async () => {
    const { providerFailure, toolCall } = await import('./orchestrator/turn/turnScenarios.testkit.js');
    createLlmAdapter.mockReset();
    const h = await createTurnHarness({ impl: orchestrator, createLlmAdapter, key: 'steer-failed-request' });
    h.script('openai', [
      { toolCalls: [toolCall('c1', 'web_search', { query: 'agnt' })] },
      { result: providerFailure('500 internal error') },
    ]);
    h.tool('web_search', async () => {
      h.stashSteer('change course');
      return FIXTURE_RESULT;
    });
    const turn = await h.turn({ body: { message: 'search for agnt', provider: 'openai', model: 'gpt-4o-mini' } });
    await h.finish();
    expect(JSON.stringify(turn.modelCalls[1].messages)).toContain('change course');
    expect(eventsNamed(turn, 'steering_applied')).toHaveLength(0);
    expect(eventsNamed(turn, 'assistant_message')).toHaveLength(1);
  }, TIMEOUT);

  it('folds a steer that arrives during a tool round into the next model request', async () => {
    const { first } = await play('steer-at-tool-seam');
    expect(eventsNamed(first, 'steering_applied')).toEqual([expect.objectContaining({ content: 'Summarise it in one line instead.', round: 1 })]);
    expect(JSON.stringify(first.modelCalls[1].messages)).toContain('Summarise it in one line instead.');
    expect(eventsNamed(first, 'assistant_message')).toHaveLength(2);
    expect(first.result.finalContent).toBe('One line, as redirected.');
  }, TIMEOUT);

  it('drops a steer that no tool round picked up, without sending it to the model', async () => {
    const { h, first } = await play('steer-left-over');
    expect(eventsNamed(first, 'steering_applied')).toHaveLength(0);
    expect(JSON.stringify(first.modelCalls)).not.toContain('Too late for this turn.');
    expect(first.result.finalContent).toBe('Plain answer.');
    expect(orchestrator.drainSteer(h.conversationId())).toBeFalsy();
  }, TIMEOUT);
});

describe('provider failover', () => {
  it('answers from the second tier when the first request fails', async () => {
    const { first, executions } = await play('failover-first-request');
    expect(providersCalled(first)).toEqual(['openai', 'anthropic']);
    expect(eventsNamed(first, 'provider_fallback')).toEqual([expect.objectContaining({ from: expect.objectContaining({ provider: 'openai' }), to: expect.objectContaining({ provider: 'anthropic' }), tier: 1 })]);
    expect(first.result).toMatchObject({ status: 'response_ended', finalContent: 'Answer from the second tier.', runtimeSelection: { provider: 'anthropic' } });
    expect(executions[0]).toMatchObject({ status: 'completed', provider: 'anthropic' });
  }, TIMEOUT);

  it('stays on the second tier for the rest of a turn that failed over after a tool round', async () => {
    const { first, executions } = await play('failover-mid-turn');
    expect(providersCalled(first)).toEqual(['openai', 'openai', 'anthropic']);
    expect(first.toolDispatches).toHaveLength(1);
    expect(toolResultsSent(first.modelCalls[2])).toEqual([FIXTURE_RESULT]);
    expect(first.result).toMatchObject({ finalContent: 'Finished on the second tier.', runtimeSelection: { provider: 'anthropic' } });
    expect(executions[0]).toMatchObject({ status: 'completed', provider: 'anthropic', tool_calls_count: 1 });
  }, TIMEOUT);
});

describe('a turn that is cut short', () => {
  it('ends as stopped when the caller stops it mid-reply', async () => {
    const { first, executions } = await play('stop-mid-stream');
    expect(first.result.status).toBe('cancelled');
    expect(eventNames(first)).not.toContain('error');
    expect(finished(first)).toBe(true);
    expect(executions[0]).toMatchObject({ status: 'stopped', error: null });
  }, TIMEOUT);

  it('ends as stopped when the caller stops it during a tool, and still closes that tool call', async () => {
    const { first, executions } = await play('stop-during-tool');
    expect(first.result.status).toBe('cancelled');
    expect(eventsNamed(first, 'tool_end')).toEqual([expect.objectContaining({ toolCall: expect.objectContaining({ id: 'c1' }) })]);
    expect(finished(first)).toBe(true);
    expect(executions[0].status).toBe('stopped');
  }, TIMEOUT);

  it('ends as stopped when a caller that asked for it disconnects', async () => {
    const { first, executions } = await play('agent-caller-disconnect');
    expect(first.result.status).toBe('cancelled');
    expect(executions[0].status).toBe('stopped');
  }, TIMEOUT);

  it('ends as failed when it reaches its time limit', async () => {
    const { first, executions } = await play('agent-time-limit');
    expect(first.result.status).toBe('cancelled');
    expect(finished(first)).toBe(true);
    expect(executions[0].status).toBe('failed');
  }, TIMEOUT);
});

describe('background tools', () => {
  it('queues a tool the model asked to run in the background and reports it as queued', async () => {
    const { first, trace } = await play('async-tool-queued');
    expect(eventsNamed(first, 'tool_end')[0].toolCall.result).toMatchObject({ success: true, status: 'queued' });
    expect(toolResultsSent(first.modelCalls[1])[0]).toContain('"status":"queued"');
    expect(first.toolDispatches).toEqual([{ toolCallId: 'c1', name: 'web_search', args: { query: 'slow lookup' } }]);
    expect(trace.notes['async.track']).toHaveLength(1);
    expect(trace.notes['async.onComplete']).toEqual([expect.objectContaining({ functionName: 'web_search', status: 'completed' })]);
    expect(first.result.finalContent).toBe('Started it in the background.');
  }, TIMEOUT);

  it('runs the tool in the turn when background tools are off', async () => {
    const { first, trace } = await play('async-requested-while-off');
    expect(eventsNamed(first, 'tool_end')[0].toolCall.result).toEqual({ success: true, results: ['fixture'] });
    expect(toolResultsSent(first.modelCalls[1])).toEqual([FIXTURE_RESULT]);
    expect(trace.notes['async.track']).toBeUndefined();
  }, TIMEOUT);
});

describe('the tool-round ceiling', () => {
  it('stops after the allowed number of rounds and says so', async () => {
    const { first } = await play('tool-round-ceiling');
    expect(first.toolDispatches).toHaveLength(2);
    expect(first.result.status).toBe('segment_budget');
    expect(eventsNamed(first, 'error')).toEqual([{ error: expect.stringContaining('Maximum tool call rounds (2) reached') }]);
    expect(finished(first)).toBe(true);
  }, TIMEOUT);
});

describe('failures', () => {
  it('records a provider failure on the execution and still finishes the turn', async () => {
    const { first, executions } = await play('provider-error');
    expect(first.result.finalContent).toBe('The provider returned an error.');
    expect(finished(first)).toBe(true);
    expect(executions[0]).toMatchObject({ status: 'failed', error: '500 internal error' });
  }, TIMEOUT);

  it('finishes the turn with a recovery message when the model call throws', async () => {
    const { first, executions } = await play('provider-throws');
    expect(first.result.status).toBe('error');
    expect(eventsNamed(first, 'error')).toEqual([expect.objectContaining({ continuing: true, recovery: true })]);
    expect(eventsNamed(first, 'final_content')).toEqual([expect.objectContaining({ recovered_from_error: true })]);
    expect(finished(first)).toBe(true);
    expect(executions[0].status).toBe('failed');
  }, TIMEOUT);

  it('finishes the turn with a recovery message when a step after the tools throws', async () => {
    const { first, executions } = await play('throw-outside-chain');
    expect(first.result).toMatchObject({ status: 'error', error: { message: 'format exploded' } });
    expect(eventsNamed(first, 'error')).toEqual([expect.objectContaining({ error: 'format exploded', continuing: true })]);
    expect(eventsNamed(first, 'final_content')).toEqual([expect.objectContaining({ recovered_from_error: true })]);
    expect(finished(first)).toBe(true);
    expect(executions[0]).toMatchObject({ status: 'failed', error: 'format exploded' });
  }, TIMEOUT);

  it('reports a 400 from that step as an invalid tool call', async () => {
    const { first } = await play('throw-outside-chain-400');
    expect(first.result.status).toBe('error');
    expect(eventsNamed(first, 'error')[0].error).toContain('invalid tool call');
    expect(first.result.finalContent).toContain('tool call error');
    expect(finished(first)).toBe(true);
  }, TIMEOUT);
});

describe('a follow-up turn', () => {
  it('restores the stored tool round the client sent back trimmed', async () => {
    const { turns, executions } = await play('follow-up-in-memory');
    expect(toolResultsSent(turns[1].modelCalls[0])).toEqual([FIXTURE_RESULT]);
    expect(turns[1].result.finalContent).toBe('Second answer.');
    expect(turns[1].result.conversationId).toBe(turns[0].result.conversationId);
    expect(executions).toHaveLength(2);
  }, TIMEOUT);

  it('restores it from storage when the conversation is no longer held in memory', async () => {
    const { turns } = await play('follow-up-reloaded');
    expect(toolResultsSent(turns[1].modelCalls[0])).toEqual([FIXTURE_RESULT]);
    expect(turns[1].result.finalContent).toBe('Second answer.');
  }, TIMEOUT);

  it('from a different requester sends only what that request carried', async () => {
    const { turns } = await play('follow-up-other-requester');
    expect(toolResultsSent(turns[1].modelCalls[0])).toEqual([TRIMMED_RESULT]);
  }, TIMEOUT);

  it('from a different requester sends only what that request carried, after a reload too', async () => {
    const { turns } = await play('follow-up-other-requester-reloaded');
    expect(toolResultsSent(turns[1].modelCalls[0])).toEqual([TRIMMED_RESULT]);
  }, TIMEOUT);

  it('continues from a prepared history and state', async () => {
    const { turns } = await play('prepared-history');
    const request = turns[1].modelCalls[0].messages;
    expect(toolResultsSent(turns[1].modelCalls[0])).toEqual([FIXTURE_RESULT]);
    expect(request.at(-1)).toMatchObject({ role: 'user', content: 'continue' });
    expect(turns[1].result).toMatchObject({ status: 'response_ended', finalContent: 'Second answer.' });
  }, TIMEOUT);
});

describe('uploads', () => {
  it('tells the model about an uploaded text file', async () => {
    const { first } = await play('upload-text');
    expect(eventsNamed(first, 'files_processed')).toEqual([{ fileCount: 1, hasImages: false, fileNames: ['notes.txt'] }]);
    expect(JSON.stringify(first.modelCalls[0].messages)).toContain('notes.txt');
    expect(first.result.finalContent).toBe('Read it.');
  }, TIMEOUT);

  it('recognises an uploaded image', async () => {
    const { first } = await play('upload-image');
    expect(eventsNamed(first, 'files_processed')).toEqual([{ fileCount: 1, hasImages: true, fileNames: ['dot.png'] }]);
    expect(first.result.finalContent).toBe('Saw it.');
  }, TIMEOUT);
});

describe('a saved-agent chat', () => {
  it('runs a tool round on the agent\'s own tool surface and records the agent', async () => {
    const { first, executions } = await play('agent-chat');
    expect(first.modelCalls[0].toolNames).toContain('web_search');
    expect(first.toolDispatches).toHaveLength(1);
    expect(first.result).toMatchObject({ status: 'response_ended', finalContent: 'Agent answer.' });
    expect(executions[0]).toMatchObject({ status: 'completed', agent_name: 'Fixture Agent', tool_calls_count: 1 });
  }, TIMEOUT);
});

it('has an executing test for every scripted scenario', () => {
  expect([...scenarios.keys()].filter((key) => !played.has(key))).toEqual([]);
});
