import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReflexService } from '../../localModels/reflex/ReflexService.js';
import { tryReflexFastPath, recordTurnForReflex } from './turnReflex.js';

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 0, 5, 9);
const tempDirs = [];

function makeReflex(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnt-turn-reflex-'));
  tempDirs.push(dir);
  return new ReflexService({ dataDir: dir, exePath: null, ...options });
}

/** A turn as it looks once its context is built, before any model is called. */
function makeTurn(message, { history = [], ...extra } = {}) {
  const events = [];
  return {
    userId: 'u1',
    chatType: 'orchestrator',
    latestUserMessage: message,
    messageInput: [...history, { role: 'user', content: message }],
    messages: [{ role: 'system', content: 'You are Annie.' }, ...history, { role: 'user', content: message }],
    allToolCallsForLogging: [],
    toolCallsCount: 0,
    sendEvent: (type, data) => events.push({ type, data }),
    events,
    ...extra,
  };
}

/** Runs one turn the way executeChatSegment orders it: lookup, model answer, record. */
async function runTurn(reflex, message, { answer = 'Stable answer.', toolCalls = [], options = {}, finish = () => {} } = {}) {
  const turn = makeTurn(message, options);
  const handled = await tryReflexFastPath(turn, reflex);
  if (!handled) {
    turn.finalContentForLogging = answer;
    turn.allToolCallsForLogging = toolCalls;
    turn.toolCallsCount = toolCalls.length;
    turn.messages.push({ role: 'assistant', content: answer });
    finish(turn);
  }
  const recorded = recordTurnForReflex(turn, reflex);
  return { turn, handled, recorded };
}

/** Three model-answered turns for the same opening message, spread over a day. */
async function teachOverADay(reflex, message, turnOptions = {}) {
  const results = [];
  for (const offset of [0, 10 * HOUR, 21 * HOUR]) {
    vi.setSystemTime(T0 + offset);
    results.push(await runTurn(reflex, message, turnOptions));
  }
  vi.setSystemTime(T0 + 22 * HOUR);
  return results;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (tempDirs.length) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
});

describe('turnReflex', () => {
  it('answers an opening message from memory once it got the same answer three times across a day', async () => {
    const reflex = makeReflex();
    const taught = await teachOverADay(reflex, 'What is the uptime target?', { answer: '99.9 percent.' });
    expect(taught.map((result) => [result.handled, result.recorded])).toEqual([[false, true], [false, true], [false, true]]);

    const { turn, handled, recorded } = await runTurn(reflex, 'What is the uptime target?');
    expect(handled).toBe(true);
    expect(recorded).toBe(false);
    expect(turn).toMatchObject({ handledByReflex: true, normalizedProvider: 'local-reflex', model: 'reflex-memory', finalContentForLogging: '99.9 percent.' });
    expect(turn.messages.at(-1)).toEqual({ role: 'assistant', content: '99.9 percent.' });
    expect(turn.events.map((event) => event.type)).toEqual(['reflex_hit', 'content_delta', 'final_content']);
    expect(turn.events[2].data).toMatchObject({ content: '99.9 percent.', reflex: { local: true, sightings: 3 } });
  });

  it('leaves the turn untouched when it has no answer', async () => {
    const reflex = makeReflex();
    const turn = makeTurn('What is the uptime target?');
    expect(await tryReflexFastPath(turn, reflex)).toBe(false);
    expect(turn.handledByReflex).toBeUndefined();
    expect(turn.events).toEqual([]);
    expect(turn.messages).toHaveLength(2);
  });

  it('does not answer a message inside a conversation, even one it knows as an opening message', async () => {
    const reflex = makeReflex();
    await teachOverADay(reflex, 'continue', { answer: 'Deployed build 418 to staging.' });
    const history = [{ role: 'user', content: 'Draft the release notes' }, { role: 'assistant', content: 'Here is a first draft.' }];
    const { handled } = await runTurn(reflex, 'continue', { options: { history } });
    expect(handled).toBe(false);
  });

  it('does not learn from messages inside a conversation', async () => {
    const reflex = makeReflex();
    const history = [{ role: 'user', content: 'Clean up the archive?' }, { role: 'assistant', content: 'Shall I delete 14 workflows?' }];
    const taught = await teachOverADay(reflex, 'yes do it', { answer: 'Deleted 14 workflows.', options: { history } });
    expect(taught.every((result) => result.recorded === false)).toBe(true);
    expect((await runTurn(reflex, 'yes do it')).handled).toBe(false);
  });

  it.each([
    ['used a tool', { toolCalls: [{ name: 'list_invoices', arguments: '{}' }] }],
    ['ended in an error', { finish: (turn) => { turn.streamErrorForLogging = 'provider error'; } }],
    ['went unanswered', { finish: (turn) => { turn.unansweredTurnError = 'refused'; } }],
    ['was stopped', { finish: (turn) => { turn.streamAbortController = { signal: { aborted: true } }; } }],
    ['was joined by another user message', { finish: (turn) => { turn.messages.push({ role: 'user', content: 'Actually, make it short.' }); } }],
  ])('does not learn from a turn that %s', async (_label, turnOptions) => {
    const reflex = makeReflex();
    const taught = await teachOverADay(reflex, "What's overdue this week?", turnOptions);
    expect(taught.every((result) => result.recorded === false)).toBe(true);
    expect((await runTurn(reflex, "What's overdue this week?")).handled).toBe(false);
  });

  it.each([
    ['a file attached', { files: [{ originalname: 'shot.png' }] }],
    ['an image attached', { imageData: [{ id: 'img-1' }] }],
    ['a pinned provider and model', { requestHasPin: true }],
    ['a spoken reply', { voiceMode: true }],
    ['a text-message reply', { textMode: true }],
    ['a bound skill', { skillId: 'skill-1' }],
    ['bound skill instructions', { skillInstructions: 'Follow the playbook.' }],
    ['a bound goal', { goalId: 'goal-1' }],
    ['a saved agent', { agentId: 'agent-7' }],
    ['another chat surface', { chatType: 'agent' }],
  ])('neither answers nor learns on a turn with %s', async (_label, extra) => {
    const reflex = makeReflex();
    await teachOverADay(reflex, 'What is the uptime target?', { answer: '99.9 percent.' });

    const { handled, recorded } = await runTurn(reflex, 'What is the uptime target?', { answer: 'Something else.', options: extra });
    expect(handled).toBe(false);
    expect(recorded).toBe(false);
    expect((await runTurn(reflex, 'What is the uptime target?')).handled).toBe(true);
  });

  it('skips and forgets the remembered answer when the user asks for a model', async () => {
    const reflex = makeReflex();
    await teachOverADay(reflex, 'What is the uptime target?', { answer: '99.9 percent.' });

    const skipped = await runTurn(reflex, 'What is the uptime target?', { answer: '99.95 percent.', options: { skipLocalAnswer: true } });
    expect(skipped.handled).toBe(false);
    expect(skipped.recorded).toBe(true);
    expect((await runTurn(reflex, 'What is the uptime target?')).handled).toBe(false);
  });

  it('falls back to the model, with a warning, when the lookup throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const broken = { tryChatFastPath: () => { throw new Error('store offline'); }, recordChatTurn: () => { throw new Error('store offline'); } };
    const turn = makeTurn('What is the uptime target?');
    expect(await tryReflexFastPath(turn, broken)).toBe(false);
    expect(recordTurnForReflex(turn, broken)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
