import { describe, it, expect } from 'vitest';
import { manageContext, estimateMessagesTokens } from './contextManager.js';
import { OMITTED_ROUNDS_NOTE } from './omittedRoundsNote.js';

const hash = (message) => JSON.stringify(message);

/**
 * The message the user typed for this turn is always sent.
 *
 * A turn that reads a lot (dozens of tool rounds) can outgrow the budget on
 * its own. Context management drops the oldest history first; it must stop at
 * the user's request, and make room inside the turn instead.
 */

const MODEL = 'claude-opus-5-5';
const PROVIDER = 'anthropic';
const WINDOW = { contextWindow: 200_000 };
const SYSTEM = { role: 'system', content: 'Operating instructions. '.repeat(4_000) };
const REQUEST_TEXT = 'Fix all this pls in a new version: build v2 from the plan above.';

let seq = 0;
const unique = (label, size) => `[${label} ${++seq}] ` + 'word '.repeat(size);

/** An earlier exchange, so there is history before this turn. */
const exchange = () => [
  { role: 'user', content: unique('earlier question', 600) },
  { role: 'assistant', content: unique('earlier answer', 1_200) },
];

/** One tool round in the Anthropic shape: a call and the result it got back. */
function toolRound(resultWords) {
  const id = `toolu_${++seq}`;
  return [
    { role: 'assistant', content: [{ type: 'text', text: 'reading' }, { type: 'tool_use', id, name: 'read_file', input: { path: `f${seq}` } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: unique('file contents', resultWords) }] },
  ];
}

const sentNonSystem = (result) => result.messages.filter((m) => m.role !== 'system');
const carriesRequest = (messages) => messages.some((m) => m.role === 'user' && JSON.stringify(m.content).includes(REQUEST_TEXT));

/** Every tool_result travels with the assistant message whose tool_use it answers. */
function expectToolPairsIntact(messages) {
  messages.forEach((m, i) => {
    if (m.role !== 'user' || !Array.isArray(m.content)) return;
    for (const block of m.content.filter((b) => b?.type === 'tool_result')) {
      const prev = messages[i - 1];
      expect(prev?.role).toBe('assistant');
      expect(prev.content.some((b) => b?.type === 'tool_use' && b.id === block.tool_use_id)).toBe(true);
    }
  });
}

/** The orchestrator's tool loop: manage, send, append the next round, carrying the watermark. */
function driveToolLoop({ earlier, rounds, resultWords }) {
  const messages = [SYSTEM];
  for (let i = 0; i < earlier; i++) messages.push(...exchange());
  messages.push({ role: 'user', content: REQUEST_TEXT });
  let watermark = 0;
  const sent = [];
  for (let round = 0; round < rounds; round++) {
    messages.push(...toolRound(resultWords));
    const result = manageContext(messages, MODEL, [], PROVIDER, { ...WINDOW, evictedUnits: watermark });
    watermark = result.evictedUnits;
    sent.push(result);
  }
  return { messages, sent };
}

describe('contextManager keeps the turn request', () => {
  it('sends the request on every round of a tool loop that outgrows the budget', () => {
    const { messages, sent } = driveToolLoop({ earlier: 20, rounds: 90, resultWords: 2_500 });
    // The scenario really does outgrow the budget, and cuts more than once.
    expect(estimateMessagesTokens(messages)).toBeGreaterThan(sent[0].tokenLimit * 2);
    expect(new Set(sent.map((r) => r.evictedUnits)).size).toBeGreaterThan(1);
    sent.forEach((result) => {
      const view = sentNonSystem(result);
      expect(carriesRequest(view)).toBe(true);
      expect(view[0].role).toBe('user');
      expect(estimateMessagesTokens(result.messages)).toBeLessThanOrEqual(result.tokenLimit);
      expectToolPairsIntact(view);
    });
  });

  it('keeps the request byte-stable between cuts, so the cached prefix only changes at a cut', () => {
    const { sent } = driveToolLoop({ earlier: 20, rounds: 90, resultWords: 2_500 });
    let breaks = 0;
    let cuts = 0;
    for (let i = 1; i < sent.length; i++) {
      const before = sent[i - 1].messages.map(hash);
      const after = sent[i].messages.map(hash);
      if (!before.every((item, k) => item === after[k])) breaks += 1;
      if (sent[i].evictedUnits !== sent[i - 1].evictedUnits) cuts += 1;
    }
    expect(cuts).toBeGreaterThan(1);
    expect(breaks).toBe(cuts);
  });

  it('keeps the newest rounds and says when older rounds of the turn were left out', () => {
    const { sent } = driveToolLoop({ earlier: 2, rounds: 80, resultWords: 2_500 });
    const last = sent[sent.length - 1];
    expect(estimateMessagesTokens(last.messages)).toBeLessThanOrEqual(last.tokenLimit);
    const view = sentNonSystem(last);
    const request = view[0];
    expect(JSON.stringify(request.content)).toContain(REQUEST_TEXT);
    expect(request.content.endsWith(OMITTED_ROUNDS_NOTE)).toBe(true);
    expect(request.content.split(OMITTED_ROUNDS_NOTE)).toHaveLength(2);
    // The round that was just appended is the one the model must answer.
    expect(view[view.length - 1].content[0].type).toBe('tool_result');
    expectToolPairsIntact(view);
  });

  it('keeps the request in front when a stored watermark points past it', () => {
    const messages = [SYSTEM];
    for (let i = 0; i < 20; i++) messages.push(...exchange());
    messages.push({ role: 'user', content: REQUEST_TEXT });
    for (let i = 0; i < 40; i++) messages.push(...toolRound(2_500));
    // 40 earlier units + the request: a watermark of 50 sits inside the tool loop.
    const result = manageContext(messages, MODEL, [], PROVIDER, { ...WINDOW, evictedUnits: 50 });
    const view = sentNonSystem(result);
    expect(result.evictedUnits).toBeGreaterThanOrEqual(50);
    expect(view[0].content.startsWith(REQUEST_TEXT)).toBe(true);
    expectToolPairsIntact(view);
  });

  it('does not shorten a long request to make room', () => {
    const longRequest = `${REQUEST_TEXT}\n\n${unique('pasted plan', 6_000)}`;
    const messages = [SYSTEM, { role: 'user', content: longRequest }];
    for (let i = 0; i < 70; i++) messages.push(...toolRound(2_500));
    const result = manageContext(messages, MODEL, [], PROVIDER, WINDOW);
    const request = sentNonSystem(result).find((m) => m.role === 'user' && JSON.stringify(m.content).includes(REQUEST_TEXT));
    expect(typeof request.content).toBe('string');
    expect(request.content.startsWith(longRequest)).toBe(true);
  });

  it('protects the human request, not a later message from another speaker', () => {
    const messages = [SYSTEM, { role: 'user', content: REQUEST_TEXT, speaker: { type: 'human' } }];
    for (let i = 0; i < 30; i++) messages.push(...toolRound(2_500));
    messages.push({ role: 'user', content: 'agent chatter', speaker: { type: 'agent', name: 'Helper' } });
    for (let i = 0; i < 40; i++) messages.push(...toolRound(2_500));
    const result = manageContext(messages, MODEL, [], PROVIDER, WINDOW);
    expect(carriesRequest(sentNonSystem(result))).toBe(true);
  });
});
