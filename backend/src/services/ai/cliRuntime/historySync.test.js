import { describe, it, expect } from 'vitest';
import { splitSystem, skeletonOf, planSync, freshSessionContent, buildFreshSession, heldAfterStep, turnContent, toolResultsOf } from './historySync.js';
import { sessionEnvironment } from './claudeSession.js';

const user = (content) => ({ role: 'user', content });
const assistantCalls = (...ids) => ({ role: 'assistant', content: [{ type: 'text', text: 'checking' }, ...ids.map((id) => ({ type: 'tool_use', id, name: 'read_file', input: { path: 'a' } }))] });
const results = (...ids) => user(ids.map((id) => ({ type: 'tool_result', tool_use_id: id, content: `result ${id}` })));
const stateOf = (conversation, outstanding = []) => ({ skeletons: conversation.map(skeletonOf), outstanding });

describe('splitSystem', () => {
  it('joins system messages, including block content', () => {
    expect(splitSystem([{ role: 'system', content: [{ type: 'text', text: 'A', cache_control: { type: 'ephemeral' } }] }, { role: 'system', content: 'B' }, user('hi')]))
      .toEqual({ system: 'A\n\nB', conversation: [user('hi')] });
  });
});

describe('skeletonOf', () => {
  it('ignores cache markers and shortened tool results', () => {
    expect(skeletonOf(user([{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }]))).toBe(skeletonOf(user('hi')));
    expect(skeletonOf(user([{ type: 'tool_result', tool_use_id: 't1', content: '[summarised]' }]))).toBe(skeletonOf(results('t1')));
  });

  it('knows tool calls by id in both shapes', () => {
    const openAi = { role: 'assistant', content: '', tool_calls: [{ id: 't1', function: { name: 'x', arguments: '{}' } }] };
    expect(skeletonOf(openAi)).toBe(skeletonOf(assistantCalls('t1')));
    expect(skeletonOf({ role: 'tool', tool_call_id: 't1', content: 'x' })).toBe('R:t1');
  });
});

describe('planSync', () => {
  const opening = [user('do it'), assistantCalls('t1', 't2')];

  it('starts fresh with no session', () => {
    expect(planSync(null, [user('hi')])).toEqual({ mode: 'fresh' });
  });

  it('delivers results for the outstanding calls, with any note the loop added', () => {
    const plan = planSync(stateOf(opening, ['t1', 't2']), [...opening, user([
      { type: 'tool_result', tool_use_id: 't1', content: 'one' },
      { type: 'tool_result', tool_use_id: 't2', content: 'two', is_error: true },
      { type: 'text', text: 'the user says hurry' },
    ])]);
    expect(plan).toEqual({ mode: 'results', note: 'the user says hurry', results: [
      { id: 't1', content: 'one', isError: false }, { id: 't2', content: 'two', isError: true },
    ] });
  });

  it('starts fresh when a result is missing', () => {
    expect(planSync(stateOf(opening, ['t1', 't2']), [...opening, results('t1')])).toEqual({ mode: 'fresh' });
  });

  it('takes a new user turn after a final answer', () => {
    const done = [user('hi'), { role: 'assistant', content: [{ type: 'text', text: 'hello' }] }];
    expect(planSync(stateOf(done), [...done, user('next')])).toEqual({ mode: 'turn', messages: [user('next')] });
  });

  it('matches a text-only history by the user turns alone', () => {
    const session = [user('hi'), assistantCalls('t1'), results('t1'), { role: 'assistant', content: [{ type: 'text', text: 'done' }] }];
    const textOnly = [user('hi'), { role: 'assistant', content: 'done, all of it' }, user('and now?')];
    expect(planSync(stateOf(session), textOnly)).toEqual({ mode: 'turn', messages: [user('and now?')] });
  });

  it('keeps the session when oldest turns were trimmed from a text-only history', () => {
    const session = [
      user('first'), { role: 'assistant', content: 'one' },
      user('second'), assistantCalls('t1'), results('t1'), { role: 'assistant', content: 'two' },
      user('third'), { role: 'assistant', content: 'three' },
    ];
    const trimmedTextOnly = [
      user('second'), { role: 'assistant', content: 'two (summary)' },
      user('third'), { role: 'assistant', content: 'three' },
      user('fourth'),
    ];
    expect(planSync(stateOf(session), trimmedTextOnly)).toEqual({ mode: 'turn', messages: [user('fourth')] });
  });

  it('starts fresh when an earlier user turn differs, or history was cut', () => {
    const session = [user('hi'), { role: 'assistant', content: 'hello' }, user('second'), { role: 'assistant', content: 'ok' }];
    expect(planSync(stateOf(session), [user('hi'), { role: 'assistant', content: 'hello' }, user('edited'), { role: 'assistant', content: 'ok' }, user('third')])).toEqual({ mode: 'fresh' });
    expect(planSync(stateOf(session), [user('hi'), { role: 'assistant', content: 'hello' }, user('instead')])).toEqual({ mode: 'fresh' });
  });

  it('keeps the session when the oldest turns were cut from the front of the history', () => {
    const session = [user('first'), { role: 'assistant', content: 'one' }, user('do it'), assistantCalls('t1'), results('t1'), assistantCalls('t2')];
    const trimmed = session.slice(2);
    expect(planSync(stateOf(session, ['t2']), [...trimmed, results('t2')]))
      .toEqual({ mode: 'results', note: '', results: [{ id: 't2', content: 'result t2', isError: false }] });
    const done = [...session.slice(0, 5), { role: 'assistant', content: 'done' }];
    expect(planSync(stateOf(done), [...done.slice(2), user('next')])).toEqual({ mode: 'turn', messages: [user('next')] });
  });

  it('keeps the session when older tool rounds behind the request were left out', () => {
    const session = [user('first'), { role: 'assistant', content: 'one' }, user('do it'), assistantCalls('t1'), results('t1'), assistantCalls('t2'), results('t2'), assistantCalls('t3')];
    const noted = user('do it\n\n[Earlier tool rounds from this request were left out to fit the context window. Their results are no longer visible; run a tool again if you need its output.]');
    expect(planSync(stateOf(session, ['t3']), [noted, assistantCalls('t2'), results('t2'), assistantCalls('t3'), results('t3')]))
      .toEqual({ mode: 'results', note: '', results: [{ id: 't3', content: 'result t3', isError: false }] });
  });

  it('starts fresh when the kept part of a front-trimmed history differs', () => {
    const session = [user('first'), { role: 'assistant', content: 'one' }, user('do it'), assistantCalls('t1'), results('t1'), assistantCalls('t2')];
    expect(planSync(stateOf(session, ['t2']), [user('do it differently'), assistantCalls('t1'), results('t1'), assistantCalls('t2'), results('t2')])).toEqual({ mode: 'fresh' });
    expect(planSync(stateOf(session, ['t2']), [results('t1'), assistantCalls('t9'), results('t9')])).toEqual({ mode: 'fresh' });
  });

  it('starts fresh on a repeated request, or one that adds an assistant turn', () => {
    const done = [user('hi'), { role: 'assistant', content: 'hello' }];
    expect(planSync(stateOf(done), done)).toEqual({ mode: 'fresh' });
    expect(planSync(stateOf(done), [...done, { role: 'assistant', content: 'more' }, user('x')])).toEqual({ mode: 'fresh' });
  });
});

describe('freshSessionContent', () => {
  it('sends a lone message as itself, with its images', () => {
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'x' } };
    expect(freshSessionContent([user([image, { type: 'text', text: 'what is this' }])])).toEqual([image, { type: 'text', text: 'what is this' }]);
  });

  it('writes earlier turns, tool calls and results as text, then the new message', () => {
    const [history, last] = freshSessionContent([user('find a'), assistantCalls('t1'), results('t1'), { role: 'assistant', content: 'found' }, user('now b')]);
    expect(history.text).toContain('User: find a');
    expect(history.text).toContain('Assistant called read_file with {"path":"a"}');
    expect(history.text).toContain('Result of read_file: result t1');
    expect(history.text).toContain('Assistant: found');
    expect(last).toEqual({ type: 'text', text: 'now b' });
  });

  it('asks to continue when the history ends on tool results', () => {
    const blocks = freshSessionContent([user('go'), assistantCalls('t1'), results('t1')]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].text.endsWith('Continue from where this left off.')).toBe(true);
  });

  it('keeps long histories within the limit, newest first', () => {
    const many = Array.from({ length: 50 }, (_, i) => user(`message ${i} ${'x'.repeat(100)}`));
    const [history] = freshSessionContent([...many, user('last')], { maxChars: 1_000 });
    expect(history.text).toContain('[earlier conversation omitted]');
    expect(history.text).toContain('message 49');
    expect(history.text).not.toContain('message 0 ');
  });
});

describe('buildFreshSession', () => {
  const long = Array.from({ length: 50 }, (_, i) => user(`m${i}# ${'x'.repeat(100)}`));

  it('builds the content freshSessionContent returns', () => {
    const conversation = [user('find a'), assistantCalls('t1'), results('t1'), user('now b')];
    expect(buildFreshSession(conversation).blocks).toEqual(freshSessionContent(conversation));
  });

  it('carries the whole conversation when nothing is cut', () => {
    expect(buildFreshSession([user('find a'), assistantCalls('t1'), results('t1'), user('now b')]).heldFrom).toBe(0);
  });

  it('reports the first message its text carries whole', () => {
    const { blocks, heldFrom } = buildFreshSession([...long, user('last')], { maxChars: 1_000 });
    expect(heldFrom).toBeGreaterThan(0);
    expect(blocks[0].text).toContain(`m${heldFrom}#`);
    expect(blocks[0].text).not.toContain(`m${heldFrom - 1}#`);
  });

  it('keeps a shortened tool result held, since a replay shortens it the same way', () => {
    const conversation = [
      user('go'), assistantCalls('t1'),
      user([{ type: 'tool_result', tool_use_id: 't1', content: 'y'.repeat(9_000) }]),
      { role: 'assistant', content: 'done' }, user('next'),
    ];
    const { blocks, heldFrom } = buildFreshSession(conversation, { maxToolChars: 100 });
    expect(blocks[0].text).toContain('[8900 more characters]');
    expect(heldFrom).toBe(0);
  });
});

describe('heldAfterStep', () => {
  const reply = { role: 'assistant', content: 'ok' };

  it('records the conversation and the reply when the session received it all', () => {
    const conversation = [user('hi'), reply, user('next')];
    expect(heldAfterStep({ conversation, responseMessage: reply, toolCalls: [{ id: 't1' }] }))
      .toEqual({ skeletons: [...conversation, reply].map(skeletonOf), outstanding: ['t1'] });
  });

  it('leaves out the turns a cut replay never sent', () => {
    const conversation = [user('one'), reply, user('two'), reply, user('three')];
    expect(heldAfterStep({ conversation, responseMessage: reply, heldFrom: 3 }))
      .toEqual({ skeletons: [...conversation.slice(3), reply].map(skeletonOf), outstanding: [] });
  });

  it('replays instead of sending one message to a session missing the start', () => {
    const conversation = [...Array.from({ length: 50 }, (_, i) => user(`m${i}# ${'x'.repeat(100)}`)), user('last')];
    const { heldFrom } = buildFreshSession(conversation, { maxChars: 1_000 });
    const held = heldAfterStep({ conversation, responseMessage: reply, heldFrom });
    expect(planSync(held, [...conversation, reply, user('after')])).toEqual({ mode: 'fresh' });
  });

  it('still takes the fast path when the session received the whole history', () => {
    const conversation = [user('hi')];
    const held = heldAfterStep({ conversation, responseMessage: reply, heldFrom: buildFreshSession(conversation).heldFrom });
    expect(planSync(held, [...conversation, reply, user('after')])).toEqual({ mode: 'turn', messages: [user('after')] });
  });
});

describe('turnContent and toolResultsOf', () => {
  it('combines the new user messages', () => {
    expect(turnContent([user('a'), user('b')])).toEqual([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]);
  });
  it('reads results from block content', () => {
    expect(toolResultsOf(user([{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'text', text: 'x' }] }]))).toEqual([{ id: 't', content: 'x', isError: false }]);
  });
});

describe('sessionEnvironment', () => {
  it('builds the app environment', () => {
    const base = { PATH: '/bin', HOME: '/h', AGNT_AUTH_TOKEN: 'x', ANTHROPIC_API_KEY: 'stale', OPENAI_API_KEY: 'y' };
    const oauth = sessionEnvironment({ token: 'sk-ant-oat-1', configDir: '/c', base });
    expect(oauth).toMatchObject({ PATH: '/bin', HOME: '/h', CLAUDE_CONFIG_DIR: '/c', CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-1' });
    expect(oauth).not.toHaveProperty('AGNT_AUTH_TOKEN');
    expect(oauth).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(oauth).not.toHaveProperty('OPENAI_API_KEY');
    expect(sessionEnvironment({ token: 'sk-ant-api03-k', configDir: '/c', base })).toMatchObject({ ANTHROPIC_API_KEY: 'sk-ant-api03-k' });
  });
});
