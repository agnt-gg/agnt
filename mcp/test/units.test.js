import { describe, it, expect } from 'vitest';
import { createSseParser, readSseEvents } from '../src/sse.js';
import { tokenize, rank } from '../src/search.js';
import { parseAccessLevel, allows, accessRequiredFor } from '../src/access.js';
import { createConversationStore, textTurns } from '../src/conversations.js';
import { readConfig } from '../src/config.js';

const parseAll = (chunks) => {
  const events = [];
  const parser = createSseParser((event) => events.push(event));
  for (const chunk of chunks) parser.push(chunk);
  parser.end();
  return events;
};

describe('SSE parser', () => {
  it('reassembles frames split at any byte', () => {
    const wire = 'event: conversation_started\ndata: {"conversationId":"c1"}\n\nevent: final_content\ndata: {"content":"hi"}\n\n';
    const whole = parseAll([wire]);
    expect(whole).toEqual([
      { event: 'conversation_started', data: { conversationId: 'c1' } },
      { event: 'final_content', data: { content: 'hi' } },
    ]);
    for (let cut = 1; cut < wire.length; cut += 1) expect(parseAll([wire.slice(0, cut), wire.slice(cut)])).toEqual(whole);
  });

  it('handles CRLF, comments, multi-line data and plain text', () => {
    expect(parseAll([': keepalive\r\nevent: note\r\ndata: line one\r\ndata: line two\r\n\r\n'])).toEqual([
      { event: 'note', data: 'line one\nline two' },
    ]);
  });

  it('flushes a last frame that has no blank line', () => {
    expect(parseAll(['event: done\ndata: {}'])).toEqual([{ event: 'done', data: {} }]);
  });

  it('reads events from a streamed body', async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('event: a\ndata: 1\n'));
        controller.enqueue(encoder.encode('\nevent: b\ndata: "two"\n\n'));
        controller.close();
      },
    });
    const events = [];
    for await (const event of readSseEvents(body)) events.push(event);
    expect(events).toEqual([{ event: 'a', data: 1 }, { event: 'b', data: 'two' }]);
  });
});

describe('search ranking', () => {
  const tools = [
    { name: 'gmail_api', plugin: 'gmail-plugin', description: 'Send, reply and read emails in Gmail' },
    { name: 'send_email', plugin: '', description: 'Send an email from AGNT' },
    { name: 'web_search', plugin: '', description: 'Search the web' },
  ];
  const fields = { name: 3, plugin: 2, description: 1 };

  it('drops stopwords and plural endings', () => {
    expect(tokenize('Send the emails to my tools')).toEqual(['send', 'email']);
  });

  it('ranks name matches above description matches', () => {
    const { results } = rank(tools, 'send email', fields, 5);
    expect(results.map((tool) => tool.name)).toEqual(['send_email', 'gmail_api']);
  });

  it('puts an exact name first and accepts kebab case', () => {
    expect(rank(tools, 'web-search', fields, 5).results[0].name).toBe('web_search');
  });

  it('keeps the original order for an empty query and honours the limit', () => {
    expect(rank(tools, '', fields, 2)).toEqual({ total: 3, results: tools.slice(0, 2) });
  });

  it('returns nothing when no word matches', () => {
    expect(rank(tools, 'kubernetes', fields, 5)).toEqual({ total: 0, results: [] });
  });
});

describe('access levels', () => {
  it('defaults to run and rejects unknown levels', () => {
    expect(parseAccessLevel(undefined)).toBe('run');
    expect(parseAccessLevel(' FULL ')).toBe('full');
    expect(() => parseAccessLevel('admin')).toThrow(/read, run, full/);
  });

  it('orders read < run < full', () => {
    expect(allows('run', 'read')).toBe(true);
    expect(allows('run', 'full')).toBe(false);
    expect(allows('full', 'full')).toBe(true);
    expect(allows('read', 'run')).toBe(false);
  });

  it('needs full for shell, file, desktop and other-MCP tools, in either spelling', () => {
    expect(accessRequiredFor('execute_shell_command')).toBe('full');
    expect(accessRequiredFor('execute-shell-command')).toBe('full');
    expect(accessRequiredFor('write_file')).toBe('full');
    expect(accessRequiredFor('mcp__filesystem__read')).toBe('full');
    expect(accessRequiredFor('web_search')).toBe('run');
  });

  it('needs full for a plugin that runs programs or evaluates code', () => {
    expect(accessRequiredFor('cua_click', ['filesystem', 'spawn-process'])).toBe('full');
    expect(accessRequiredFor('sandbox_eval', ['dynamic-eval'])).toBe('full');
    expect(accessRequiredFor('gmail_api', [])).toBe('run');
    expect(accessRequiredFor('calendly_api', ['filesystem', 'network'])).toBe('run');
  });
});

describe('conversation store', () => {
  it('keeps exchanges in order and trims the oldest turns', () => {
    const store = createConversationStore({ maxMessages: 4 });
    store.commit('c', 'q1', 'a1');
    store.commit('c', 'q2', 'a2');
    store.commit('c', 'q3', 'a3');
    expect(store.history('c')).toEqual([
      { role: 'user', content: 'q2' }, { role: 'assistant', content: 'a2' },
      { role: 'user', content: 'q3' }, { role: 'assistant', content: 'a3' },
    ]);
  });

  it('drops the least recently used conversation', () => {
    const store = createConversationStore({ maxConversations: 2 });
    store.commit('a', 'q', 'r');
    store.commit('b', 'q', 'r');
    store.history('a');
    store.setPending('a', 'again');
    store.commit('c', 'q', 'r');
    expect([store.has('a'), store.has('b'), store.has('c')]).toEqual([true, false, true]);
  });

  it('returns copies, so callers cannot change stored history', () => {
    const store = createConversationStore();
    store.commit('c', 'q', 'a');
    store.history('c')[0].content = 'changed';
    expect(store.history('c')[0].content).toBe('q');
  });

  it('commits a pending message once its answer arrives', () => {
    const store = createConversationStore();
    store.setPending('c', 'long task');
    expect(store.pending('c')).toBe('long task');
    store.commit('c', store.pending('c'), 'done');
    expect(store.pending('c')).toBeNull();
    expect(store.history('c')).toHaveLength(2);
  });

  it('keeps only user and assistant text from a stored provider history', () => {
    expect(textTurns([
      { role: 'system', content: 'rules' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: [{ type: 'text', text: 'hi' }, { type: 'tool_use', id: 't' }] },
      { role: 'tool', content: '{"ok":true}' },
      { role: 'assistant', content: '' },
    ])).toEqual([{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi' }]);
    expect(textTurns(undefined)).toEqual([]);
  });
});

describe('configuration', () => {
  it('reads the environment with defaults', () => {
    expect(readConfig({})).toEqual({ baseUrl: 'http://localhost:3333', token: '', access: 'run' });
    expect(readConfig({ AGNT_URL: 'https://me.agnt.gg/', AGNT_API_KEY: ' agnt_sk_x ', AGNT_MCP_ACCESS: 'read' }))
      .toEqual({ baseUrl: 'https://me.agnt.gg', token: 'agnt_sk_x', access: 'read' });
  });
});
