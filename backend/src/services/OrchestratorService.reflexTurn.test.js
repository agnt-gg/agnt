/**
 * Reflex memory, exercised through executed chat turns.
 *
 * These drive executeChatSegment with a scripted model
 * (orchestrator/turn/turnScenarios.testkit.js) and a reflex memory in a
 * temporary folder, and assert on whether the model was asked.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const held = vi.hoisted(() => ({ service: null }));

vi.mock('./ai/LlmService.js', async (importOriginal) => ({ ...(await importOriginal()), createLlmClient: vi.fn(async () => ({})) }));
vi.mock('./ai/kernel/llmAdapters.js', async (importOriginal) => ({ ...(await importOriginal()), createLlmAdapter: vi.fn() }));
vi.mock('./localModels/reflex/ReflexService.js', async (importOriginal) => ({ ...(await importOriginal()), getReflexService: () => held.service }));

import { createLlmAdapter } from './ai/kernel/llmAdapters.js';
import * as orchestrator from './OrchestratorService.js';
import { ReflexService } from './localModels/reflex/ReflexService.js';
import { PIN, createTurnHarness, eventNames, eventsNamed, toolCall } from './orchestrator/turn/turnScenarios.testkit.js';

const TIMEOUT = 90_000;
const QUESTION = 'What is the uptime target for the staging cluster?';
const ANSWER = 'The uptime target is 99.9 percent.';
const tempDirs = [];

/** A harness whose user has a default model and whose memory repeats after two sightings. */
async function start(key) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnt-reflex-turn-'));
  tempDirs.push(dir);
  held.service = new ReflexService({ dataDir: dir, exePath: null, minSightings: 2, minSpanHours: 0 });
  createLlmAdapter.mockReset();
  const h = await createTurnHarness({ impl: orchestrator, createLlmAdapter, key: `reflex-${key}` });
  await h.settings({ selectedProvider: PIN.provider, selectedModel: PIN.model });
  return h;
}

const remembered = (h) => held.service.listSkills(h.userId).filter((skill) => skill.origin === 'chat');
const servedFromMemory = (turn) => eventNames(turn).includes('reflex_hit');

afterEach(() => {
  held.service = null;
  while (tempDirs.length) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
});

describe('reflex memory in an executed turn', () => {
  it('asks the model until the same opening message has been answered the same way twice, then repeats the answer', async () => {
    const h = await start('repeat');
    h.script('openai', [{ content: ANSWER }]);

    const first = await h.turn({ body: { message: QUESTION } });
    const second = await h.turn({ body: { message: QUESTION } });
    const third = await h.turn({ body: { message: QUESTION } });

    expect([first.threw, second.threw, third.threw]).toEqual([null, null, null]);
    expect([first, second, third].map((turn) => turn.modelCalls.length)).toEqual([1, 1, 0]);
    expect([first, second, third].map(servedFromMemory)).toEqual([false, false, true]);
    expect(first.result).toMatchObject({ status: 'response_ended', finalContent: ANSWER });
    expect(third.result).toMatchObject({ status: 'response_ended', finalContent: ANSWER, error: null });
    expect(eventsNamed(third, 'final_content')).toEqual([expect.objectContaining({ content: ANSWER, reflex: expect.objectContaining({ local: true, sightings: 2 }) })]);
    const replyId = eventsNamed(third, 'assistant_message')[0].assistantMessageId;
    expect(eventsNamed(third, 'reflex_hit')).toEqual([expect.objectContaining({ assistantMessageId: replyId, local: true })]);
    expect(eventsNamed(third, 'content_delta')).toEqual([expect.objectContaining({ assistantMessageId: replyId, delta: ANSWER })]);
    expect(eventNames(third).at(-1)).toBe('done');
    expect(third.transport.at(-1)[0]).toBe('finish');
    expect(third.result.conversationId).not.toBe(first.result.conversationId);
    expect(remembered(h)).toEqual([expect.objectContaining({ sample: QUESTION, sightings: 2, servable: true })]);
  }, TIMEOUT);

  it('asks the model when the same words arrive inside a conversation, and learns nothing from that turn', async () => {
    const h = await start('follow-up');
    h.script('openai', [{ content: ANSWER }]);
    await h.turn({ body: { message: QUESTION } });
    await h.turn({ body: { message: QUESTION } });

    const history = [{ role: 'user', content: 'Which cluster are we discussing?' }, { role: 'assistant', content: 'The production cluster.' }];
    const followUp = await h.turn({ body: { message: QUESTION, history } });

    expect(followUp.threw).toBeNull();
    expect(followUp.modelCalls).toHaveLength(1);
    expect(servedFromMemory(followUp)).toBe(false);
    expect(JSON.stringify(followUp.modelCalls[0].messages)).toContain('The production cluster.');
    expect(remembered(h)).toEqual([expect.objectContaining({ sightings: 2 })]);
  }, TIMEOUT);

  it('learns nothing from a conversation’s later messages', async () => {
    const h = await start('later-messages');
    h.script('openai', [{ content: 'Deleted the 14 archived workflows.' }]);
    const history = [{ role: 'user', content: 'Clean up the archive?' }, { role: 'assistant', content: 'Shall I delete 14 workflows?' }];
    await h.turn({ body: { message: 'yes do it', history } });
    await h.turn({ body: { message: 'yes do it', history } });
    expect(remembered(h)).toEqual([]);

    const opening = await h.turn({ body: { message: 'yes do it' } });
    expect(opening.modelCalls).toHaveLength(1);
    expect(servedFromMemory(opening)).toBe(false);
  }, TIMEOUT);

  it('keeps asking the model for an opening message whose turns use a tool', async () => {
    const h = await start('tool');
    h.script('openai', [({ callIndex }) => (callIndex % 2 === 0
      ? { toolCalls: [toolCall(`c${callIndex}`, 'web_search', { query: 'overdue invoices' })] }
      : { content: 'Three invoices are overdue.' })]);

    const turns = [];
    for (let i = 0; i < 3; i++) turns.push(await h.turn({ body: { message: "What's overdue this week?" } }));

    expect(turns.map((turn) => turn.threw)).toEqual([null, null, null]);
    expect(turns.map((turn) => turn.modelCalls.length)).toEqual([2, 2, 2]);
    expect(turns.map((turn) => turn.toolDispatches.length)).toEqual([1, 1, 1]);
    expect(turns.map(servedFromMemory)).toEqual([false, false, false]);
    expect(remembered(h)).toEqual([]);
  }, TIMEOUT);

  it('asks the model when the answer changed, and starts counting again', async () => {
    const h = await start('changed');
    h.script('openai', [{ content: 'Three invoices are overdue.' }, { content: 'Nothing is overdue.' }]);
    const question = 'How many invoices are overdue right now?';

    const turns = [];
    for (let i = 0; i < 4; i++) turns.push(await h.turn({ body: { message: question } }));

    expect(turns.map((turn) => turn.modelCalls.length)).toEqual([1, 1, 1, 0]);
    expect(turns[3].result).toMatchObject({ finalContent: 'Nothing is overdue.' });
    expect(remembered(h)).toEqual([expect.objectContaining({ sightings: 2, answerPreview: 'Nothing is overdue.' })]);
  }, TIMEOUT);

  it('asks the model on a turn that pins a provider and model', async () => {
    const h = await start('pinned');
    h.script('openai', [{ content: ANSWER }]);
    await h.turn({ body: { message: QUESTION } });
    await h.turn({ body: { message: QUESTION } });

    const pinned = await h.turn({ body: { message: QUESTION, ...PIN } });
    expect(pinned.modelCalls).toHaveLength(1);
    expect(servedFromMemory(pinned)).toBe(false);
  }, TIMEOUT);

  it('asks the model and drops the remembered answer when the request says to skip it', async () => {
    const h = await start('skip');
    h.script('openai', [{ content: ANSWER }]);
    await h.turn({ body: { message: QUESTION } });
    await h.turn({ body: { message: QUESTION } });

    const skipped = await h.turn({ body: { message: QUESTION, skipLocalAnswer: true } });
    expect(skipped.modelCalls).toHaveLength(1);
    expect(servedFromMemory(skipped)).toBe(false);
    expect(remembered(h)).toEqual([expect.objectContaining({ sightings: 1, servable: false })]);
  }, TIMEOUT);

  it('does nothing while switched off', async () => {
    const h = await start('off');
    held.service.updateConfig({ enabled: false });
    h.script('openai', [{ content: ANSWER }]);
    const turns = [];
    for (let i = 0; i < 3; i++) turns.push(await h.turn({ body: { message: QUESTION } }));
    expect(turns.map((turn) => turn.modelCalls.length)).toEqual([1, 1, 1]);
    expect(remembered(h)).toEqual([]);
  }, TIMEOUT);
});
