import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE_AGY = path.join(here, '__fixtures__', 'fakeAgy.mjs');
const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agnt-acp-test-'));
process.env.AGNT_AGY_GEMINI_HOME = tempHome;

const { AcpConnection } = await import('./acpConnection.js');
const { ToolRelayHub } = await import('./toolRelayHub.js');
const { createAntigravityAcpClient, liveTurnCount, keptSessionCount, closeAntigravitySessions } = await import('./AntigravityAcpClient.js');
const { buildMemoryDigest } = await import('../../../utils/memoryDigest.js');

const logFile = path.join(tempHome, 'fake-agy.log');
const readLog = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
const methods = () => readLog().map((entry) => entry.method);
const waitFor = async (predicate, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return predicate();
};

function fakeConnection(extraEnv = {}) {
  return new AcpConnection({ command: process.execPath, args: [FAKE_AGY], env: { ...process.env, FAKE_AGY_LOG: logFile, ...extraEnv } });
}

const TOOL = (name) => ({ type: 'function', function: { name, description: `${name} tool`, parameters: { type: 'object', properties: { q: { type: 'string' } } } } });

async function drain(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const deltas = chunks.map((chunk) => chunk.choices?.[0]?.delta || {});
  return {
    chunks,
    text: deltas.map((delta) => delta.content || '').join(''),
    reasoning: deltas.map((delta) => delta.reasoning_content || '').join(''),
    toolCalls: deltas.flatMap((delta) => delta.tool_calls || []),
    finishReason: chunks.map((chunk) => chunk.choices?.[0]?.finish_reason).find(Boolean),
    usage: chunks.find((chunk) => chunk.usage)?.usage,
  };
}

let connection;
let hub;
let client;

beforeAll(() => {
  connection = fakeConnection();
  hub = new ToolRelayHub();
  client = createAntigravityAcpClient({ connection, hub, conversationId: 'conv-1' });
});

afterAll(async () => {
  await connection.stop();
  await hub.close();
  fs.rmSync(tempHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

beforeEach(async () => {
  await closeAntigravitySessions();
  fs.rmSync(logFile, { force: true });
});

describe('AntigravityAcpClient', () => {
  it('streams text and thinking, maps usage, and keeps the session for the conversation', async () => {
    const result = await drain(await client.chat.completions.create({
      model: 'gemini-4-neon',
      stream: true,
      messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'SAY hello world' }],
    }));
    expect(result.text).toBe('hello world ');
    expect(result.reasoning).toBe('thinking about it');
    expect(result.finishReason).toBe('stop');
    expect(result.usage).toEqual({
      prompt_tokens: 150,
      completion_tokens: 20,
      total_tokens: 170,
      prompt_tokens_details: { cached_tokens: 50 },
      completion_tokens_details: { reasoning_tokens: 5 },
    });
    expect(liveTurnCount()).toBe(0);
    expect(keptSessionCount()).toBe(1);
    expect(methods()).not.toContain('session/close');
  });

  it('closes the session after the turn when the call has no conversation', async () => {
    const oneOff = createAntigravityAcpClient({ connection, hub });
    await drain(await oneOff.chat.completions.create({ model: 'gemini-4-neon', stream: true, messages: [{ role: 'user', content: 'SAY x' }] }));
    expect(await waitFor(() => methods().includes('session/close'))).toBe(true);
    expect(keptSessionCount()).toBe(0);
  });

  describe('one session per conversation', () => {
    const sent = () => readLog().filter((entry) => entry.method === 'session/prompt').map((entry) => entry.params.prompt.map((block) => block.text).join('\n'));
    const ask = async (messages, extra = {}) => drain(await client.chat.completions.create({ model: 'gemini-4-neon', stream: true, messages, ...extra }));

    it('sends only the new message to the session that holds the conversation', async () => {
      const first = await ask([{ role: 'system', content: 'S' }, { role: 'user', content: 'SAY one' }]);
      const second = await ask([{ role: 'system', content: 'S' }, { role: 'user', content: 'SAY one' }, { role: 'assistant', content: first.text }, { role: 'user', content: 'ECHO_PROMPT' }]);
      expect(methods().filter((method) => method === 'session/new')).toHaveLength(1);
      expect(second.text).toBe('ECHO_PROMPT');
      expect(sent()).toEqual(['SAY one', 'ECHO_PROMPT']);
    });

    it('continues after a tool loop, and after a turn that carried task memory', async () => {
      const packet = buildMemoryDigest([{ id: 'm1', memory_type: 'fact', content: 'likes tea' }]).text;
      const opening = [{ role: 'user', content: `TOOL lookup {"q":"a"}${packet}` }];
      const round1 = await ask(opening, { tools: [TOOL('lookup')] });
      const history = [...opening, { role: 'assistant', content: 'Checking. ', tool_calls: round1.toolCalls }, { role: 'tool', tool_call_id: round1.toolCalls[0].id, content: 'A' }];
      const round2 = await ask(history, { tools: [TOOL('lookup')] });
      // AGNT stores the user message without the memory packet.
      const stored = [{ role: 'user', content: 'TOOL lookup {"q":"a"}' }, ...history.slice(1), { role: 'assistant', content: round2.text }];
      await ask([...stored, { role: 'user', content: `ECHO_PROMPT${packet}` }], { tools: [TOOL('lookup')] });
      expect(methods().filter((method) => method === 'session/new')).toHaveLength(1);
      expect(sent().at(-1)).toBe(`ECHO_PROMPT${packet}`);
    });

    it('rebuilds the session when an earlier message was edited, or the instructions changed', async () => {
      const first = await ask([{ role: 'system', content: 'S' }, { role: 'user', content: 'SAY one' }]);
      await ask([{ role: 'system', content: 'S' }, { role: 'user', content: 'SAY edited' }, { role: 'assistant', content: first.text }, { role: 'user', content: 'SAY two' }]);
      await ask([{ role: 'system', content: 'S2' }, { role: 'user', content: 'SAY edited' }, { role: 'assistant', content: first.text }, { role: 'user', content: 'SAY two' }, { role: 'assistant', content: 'two ' }, { role: 'user', content: 'SAY three' }]);
      expect(methods().filter((method) => method === 'session/new')).toHaveLength(3);
      expect(await waitFor(() => methods().filter((method) => method === 'session/close').length === 2)).toBe(true);
      expect(sent().at(-1)).toMatch(/<conversation_history>[\s\S]*SAY edited[\s\S]*Latest user message:\nSAY three$/);
      expect(keptSessionCount()).toBe(1);
    });

    it('starts over in a new session after a failed turn', async () => {
      await expect(client.chat.completions.create({ model: 'gpt-9', stream: true, messages: [{ role: 'user', content: 'SAY x' }] })).rejects.toThrow();
      await ask([{ role: 'user', content: 'SAY x' }, { role: 'assistant', content: 'x ' }, { role: 'user', content: 'SAY y' }]);
      expect(methods().filter((method) => method === 'session/new')).toHaveLength(2);
    });

    it("gives a tool's own model call a separate session and keeps the held turn", async () => {
      const opening = [{ role: 'user', content: 'TOOL lookup {"q":"outer"}' }];
      const held = await ask(opening, { tools: [TOOL('lookup')] });
      const nested = await ask([{ role: 'user', content: 'SAY inner' }]);
      expect(nested.text).toBe('inner ');
      const done = await ask([...opening, { role: 'assistant', content: 'Checking. ', tool_calls: held.toolCalls }, { role: 'tool', tool_call_id: held.toolCalls[0].id, content: nested.text }], { tools: [TOOL('lookup')] });
      expect(done.text).toBe('RESULT: inner ');
      expect(liveTurnCount()).toBe(0);
    });

    it('cancels a held turn when the thread moves on without its result', async () => {
      const opening = [{ role: 'user', content: 'TOOL lookup {"q":"stale"}' }];
      const held = await ask(opening, { tools: [TOOL('lookup')] });
      const next = await ask([...opening, { role: 'assistant', content: 'Checking. ', tool_calls: held.toolCalls }, { role: 'user', content: 'SAY moved on' }]);
      expect(next.text).toBe('moved on ');
      expect(await waitFor(() => liveTurnCount() === 0, 8000)).toBe(true);
      expect(keptSessionCount()).toBe(1);
    });
  });

  it('reports its progress while agy starts, and keeps thoughts as separate lines', async () => {
    const statuses = [];
    const stream = await client.chat.completions.create(
      { model: 'gemini-4-neon', stream: true, messages: [{ role: 'user', content: 'THINK2' }] },
      undefined,
      { onStatus: (text) => statuses.push(text) },
    );
    expect(statuses).toEqual([expect.stringMatching(/^Starting Antigravity/), 'Opening Antigravity session…', 'Antigravity is working…']);
    const result = await drain(stream);
    expect(result.reasoning).toBe('First thought.\n\nSecond thought.');
    expect(result.text).toBe('done');
  });

  it('streams a status chunk when agy announces one of AGNT\'s tools', async () => {
    const messages = [{ role: 'user', content: 'TOOL lookup {"q":"x"}' }];
    const stream = await client.chat.completions.create({ model: 'gemini-4-neon', stream: true, messages, tools: [TOOL('lookup')] });
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    expect(chunks.map((chunk) => chunk.agntStatus).filter(Boolean)).toEqual(['Antigravity: calling lookup…']);
    expect(chunks.find((chunk) => chunk.agntStatus).choices).toEqual([]);
    const toolCalls = chunks.flatMap((chunk) => chunk.choices?.[0]?.delta?.tool_calls || []);
    await drain(await client.chat.completions.create({
      model: 'gemini-4-neon', stream: true, tools: [TOOL('lookup')],
      messages: [...messages, { role: 'assistant', content: '', tool_calls: toolCalls }, { role: 'tool', tool_call_id: toolCalls[0].id, content: 'ok' }],
    }));
    expect(liveTurnCount()).toBe(0);
  });

  it('returns a held tool call to AGNT and resumes the same agy turn with its result', async () => {
    const messages = [{ role: 'user', content: 'TOOL lookup {"q":"neon"}' }];
    const first = await drain(await client.chat.completions.create({ model: 'gemini-4-neon', stream: true, messages, tools: [TOOL('lookup')] }));
    expect(first.text).toBe('Checking. ');
    expect(first.finishReason).toBe('tool_calls');
    expect(first.toolCalls).toHaveLength(1);
    const [toolCall] = first.toolCalls;
    expect(toolCall.function).toEqual({ name: 'lookup', arguments: '{"q":"neon"}' });
    expect(toolCall.id).toMatch(/^call_[0-9a-f]{24}$/);
    expect(readLog().find((entry) => entry.method === 'mcp/listed').tools).toEqual(['lookup']);

    const second = await drain(await client.chat.completions.create({
      model: 'gemini-4-neon',
      stream: true,
      tools: [TOOL('lookup')],
      messages: [...messages, { role: 'assistant', content: 'Checking. ', tool_calls: [toolCall] }, { role: 'tool', tool_call_id: toolCall.id, content: 'NEON-RESULT' }],
    }));
    expect(second.text).toBe('RESULT: NEON-RESULT');
    expect(second.finishReason).toBe('stop');
    expect(methods().filter((method) => method === 'session/new')).toHaveLength(1);
  });

  it('sends a screenshot that follows the tool result along with that result', async () => {
    const messages = [{ role: 'user', content: 'TOOL computer_use {}' }];
    const first = await drain(await client.chat.completions.create({ model: 'gemini-4-neon', stream: true, messages, tools: [TOOL('computer_use')] }));
    const [toolCall] = first.toolCalls;
    const second = await drain(await client.chat.completions.create({
      model: 'gemini-4-neon',
      stream: true,
      tools: [TOOL('computer_use')],
      messages: [...messages, { role: 'assistant', content: 'Checking. ', tool_calls: [toolCall] }, { role: 'tool', tool_call_id: toolCall.id, content: '{"success":true}' },
        { role: 'user', content: [{ type: 'text', text: 'Computer observation' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }] }],
    }));
    expect(second.text).toBe('RESULT: {"success":true}\n\n[Message from the user while this tool ran]\nComputer observation\n[image] [images: image/png]');
  });

  it('keeps large tools callable when AGNT offers more than agy keeps', async () => {
    const big = (name) => ({ type: 'function', function: { name, description: `${name} tool. ${'d'.repeat(9_000)}`, parameters: { type: 'object', properties: { q: { type: 'string' } } } } });
    const tools = [TOOL('lookup'), big('computer_use'), big('browser'), big('execute_javascript_code'), big('web_scrape')];
    const messages = [{ role: 'user', content: 'TOOL use_tool {"name":"web_scrape","arguments":{"q":"page"}}' }];
    const first = await drain(await client.chat.completions.create({ model: 'gemini-4-neon', stream: true, messages, tools }));
    expect(first.toolCalls.map((call) => call.function)).toEqual([{ name: 'web_scrape', arguments: '{"q":"page"}' }]);
    const listed = readLog().find((entry) => entry.method === 'mcp/listed').tools;
    expect(listed).toContain('lookup');
    expect(listed).toEqual(expect.arrayContaining(['describe_tool', 'use_tool']));
    expect(listed.length).toBeLessThan(tools.length + 2);
    const second = await drain(await client.chat.completions.create({
      model: 'gemini-4-neon', stream: true, tools,
      messages: [...messages, { role: 'assistant', content: 'Checking. ', tool_calls: first.toolCalls }, { role: 'tool', tool_call_id: first.toolCalls[0].id, content: 'SCRAPED' }],
    }));
    expect(second.text).toBe('RESULT: SCRAPED');
  });

  it('answers describe_tool itself, without a call to AGNT', async () => {
    const big = (name) => ({ type: 'function', function: { name, description: `${name} tool. ${'d'.repeat(9_000)}`, parameters: { type: 'object', properties: { selector: { type: 'string' } } } } });
    const tools = [TOOL('lookup'), big('computer_use'), big('browser'), big('execute_javascript_code'), big('web_scrape')];
    const result = await drain(await client.chat.completions.create({ model: 'gemini-4-neon', stream: true, tools, messages: [{ role: 'user', content: 'TOOL describe_tool {"name":"browser"}' }] }));
    expect(result.toolCalls).toEqual([]);
    expect(result.text).toMatch(/^Checking\. RESULT: \{"name":"browser".*"parameters":\{"type":"object","properties":\{"selector"/);
  });

  it('refuses built-in agy tools and resumes the turn so the model carries on', async () => {
    const result = await drain(await client.chat.completions.create({ model: 'gemini-4-neon', stream: true, messages: [{ role: 'user', content: 'BUILTIN' }] }));
    expect(result.text).toBe('RECOVERED without the built-in tool');
    expect(result.text).not.toMatch(/READ THE FILE/);
    expect(methods().filter((method) => method === 'session/prompt')).toHaveLength(2);
  });

  it('replays the held call when the same request arrives again instead of starting a second turn', async () => {
    const messages = [{ role: 'user', content: 'TOOL lookup {"q":"again"}' }];
    const first = await drain(await client.chat.completions.create({ model: 'gemini-4-neon', stream: true, messages, tools: [TOOL('lookup')] }));
    const repeat = await drain(await client.chat.completions.create({ model: 'gemini-4-neon', stream: true, messages, tools: [TOOL('lookup')] }));
    expect(repeat.toolCalls.map((call) => call.id)).toEqual(first.toolCalls.map((call) => call.id));
    expect(methods().filter((method) => method === 'session/new')).toHaveLength(1);

    const [toolCall] = first.toolCalls;
    const done = await drain(await client.chat.completions.create({
      model: 'gemini-4-neon', stream: true, tools: [TOOL('lookup')],
      messages: [...messages, { role: 'assistant', content: '', tool_calls: [toolCall] }, { role: 'tool', tool_call_id: toolCall.id, content: 'ok' }],
    }));
    expect(done.text).toBe('RESULT: ok');
  });

  it('announces tools that AGNT adds mid-turn and keeps resuming across several calls', async () => {
    const messages = [{ role: 'user', content: 'TWO_TOOLS first second' }];
    const round1 = await drain(await client.chat.completions.create({ model: 'gemini-4-neon', stream: true, messages, tools: [TOOL('first')] }));
    expect(round1.toolCalls[0].function.name).toBe('first');
    const history1 = [...messages, { role: 'assistant', content: '', tool_calls: round1.toolCalls }, { role: 'tool', tool_call_id: round1.toolCalls[0].id, content: 'A' }];

    const round2 = await drain(await client.chat.completions.create({ model: 'gemini-4-neon', stream: true, messages: history1, tools: [TOOL('first'), TOOL('second')] }));
    expect(round2.toolCalls[0].function.name).toBe('second');
    expect(await waitFor(() => readLog().some((entry) => entry.method === 'mcp/tools_relisted' && entry.count === 2))).toBe(true);

    const round3 = await drain(await client.chat.completions.create({
      model: 'gemini-4-neon', stream: true, tools: [TOOL('first'), TOOL('second')],
      messages: [...history1, { role: 'assistant', content: '', tool_calls: round2.toolCalls }, { role: 'tool', tool_call_id: round2.toolCalls[0].id, content: 'B' }],
    }));
    expect(round3.text).toBe('BOTH: A + B');
  });

  it('applies the selected model and thinking level, including level-suffixed ids', async () => {
    await drain(await client.chat.completions.create({ model: 'gemini-3.8-flash', reasoning_effort: 'low', stream: true, messages: [{ role: 'user', content: 'SAY a' }] }));
    await drain(await client.chat.completions.create({ model: 'gemini-3.8-flash-medium', stream: true, messages: [{ role: 'user', content: 'SAY b' }] }));
    const options = readLog().filter((entry) => entry.method === 'session/set_config_option').map((entry) => `${entry.params.configId}=${entry.params.value}`);
    expect(options).toEqual(['model=gemini-3.8-flash', 'thought_level=low', 'model=gemini-3.8-flash', 'thought_level=medium']);
  });

  it('rejects a model the account is not offered, naming the ones it is', async () => {
    await expect(client.chat.completions.create({ model: 'gpt-9', stream: true, messages: [{ role: 'user', content: 'SAY x' }] }))
      .rejects.toThrow(/does not offer the model "gpt-9".*gemini-4-neon, gemini-3\.8-flash/);
    expect(liveTurnCount()).toBe(0);
  });

  it("gives agy the AGNT system prompt through agy's own system-prompt field, and renders history", async () => {
    const system = await drain(await client.chat.completions.create({ model: 'gemini-4-neon', stream: true, messages: [{ role: 'system', content: 'You are Annie.' }, { role: 'user', content: 'ECHO_SYSTEM' }] }));
    expect(system.text).toContain('<agnt_instructions>\nYou are Annie.\n</agnt_instructions>');
    expect(readLog().find((entry) => entry.method === 'session/new').params.systemShape).toBe('meta');

    const history = await drain(await client.chat.completions.create({
      model: 'gemini-4-neon', stream: true,
      messages: [{ role: 'user', content: 'first question' }, { role: 'assistant', content: 'first answer' }, { role: 'user', content: 'ECHO_PROMPT' }],
    }));
    expect(history.text).toContain('<turn role="user">\nfirst question\n</turn>');
    expect(history.text).toContain('<turn role="assistant">\nfirst answer\n</turn>');
    expect(history.text).toContain('Latest user message:\nECHO_PROMPT');
  });

  it.each([
    ['acp', 'acp', 'ECHO_SYSTEM'],
    ['none', 'none', 'ECHO_PROMPT'],
  ])('uses the system-prompt path an agent advertises (%s)', async (advertised, expectedShape, directive) => {
    const other = fakeConnection({ FAKE_AGY_SYSTEM_MODE: advertised });
    const otherClient = createAntigravityAcpClient({ connection: other, hub });
    try {
      const result = await drain(await otherClient.chat.completions.create({ model: 'gemini-4-neon', stream: true, messages: [{ role: 'system', content: 'You are Annie.' }, { role: 'user', content: directive }] }));
      expect(result.text).toContain('You are Annie.');
      expect(readLog().find((entry) => entry.method === 'session/new').params.systemShape).toBe(expectedShape);
    } finally {
      await other.stop();
    }
  });

  it('cancels the agy turn when AGNT stops reading the stream', async () => {
    const stream = await client.chat.completions.create({ model: 'gemini-4-neon', stream: true, messages: [{ role: 'user', content: 'HOLD' }] });
    for await (const chunk of stream) {
      if (chunk.choices?.[0]?.delta?.content) {
        stream.controller.abort();
        break;
      }
    }
    expect(await waitFor(() => methods().includes('session/cancel'))).toBe(true);
    expect(await waitFor(() => liveTurnCount() === 0, 8000)).toBe(true);
  });

  it('returns a complete chat.completion for non-streaming callers', async () => {
    const response = await client.chat.completions.create({ model: 'gemini-4-neon', messages: [{ role: 'user', content: 'SAY hi there' }] });
    expect(response.object).toBe('chat.completion');
    expect(response.choices[0]).toMatchObject({ finish_reason: 'stop', message: { role: 'assistant', content: 'hi there ', reasoning_content: 'thinking about it' } });
    expect(response.usage.prompt_tokens).toBe(150);
  });

  it('reports a missing agy sign-in as an authentication error', async () => {
    const signedOut = fakeConnection({ FAKE_AGY_AUTH: 'missing' });
    const signedOutClient = createAntigravityAcpClient({ connection: signedOut, hub });
    try {
      await expect(signedOutClient.chat.completions.create({ model: 'gemini-4-neon', stream: true, messages: [{ role: 'user', content: 'SAY x' }] }))
        .rejects.toMatchObject({ code: 'ANTIGRAVITY_AUTH_REQUIRED', status: 401 });
    } finally {
      await signedOut.stop();
    }
  });

  describe('usage notice', () => {
    const RESET_MS = (3 * 3600 + 24 * 60 + 21) * 1000;

    async function streamUntilError(messages, tools) {
      const stream = await client.chat.completions.create({ model: 'gemini-4-neon', stream: true, messages, tools });
      const chunks = [];
      try {
        for await (const chunk of stream) chunks.push(chunk);
      } catch (error) {
        return { chunks, error, text: chunks.map((chunk) => chunk.choices?.[0]?.delta?.content || '').join('') };
      }
      return { chunks, error: null, text: chunks.map((chunk) => chunk.choices?.[0]?.delta?.content || '').join('') };
    }

    it('ends a notice-only turn as a usage-cap error, with the reset time, and never streams the notice', async () => {
      for (const directive of ['CAPPED', 'CAPPED_SPLIT']) {
        const { error, text } = await streamUntilError([{ role: 'user', content: directive }]);
        expect(error).toMatchObject({ code: 'PROVIDER_USAGE_CAP', retryAfterMs: RESET_MS });
        expect(error.message).toMatch(/^⚠ Third-party quota reached\..*Resets in 3h24m21s\.$/);
        expect(text).toBe('');
      }
      expect(await waitFor(() => methods().includes('session/close'))).toBe(true);
      expect(liveTurnCount()).toBe(0);
    });

    it('fails the resumed round when the notice follows a tool call, keeping what was streamed before it', async () => {
      const messages = [{ role: 'user', content: 'TOOL_CAPPED lookup' }];
      const first = await drain(await client.chat.completions.create({ model: 'gemini-4-neon', stream: true, messages, tools: [TOOL('lookup')] }));
      expect(first.finishReason).toBe('tool_calls');
      const [toolCall] = first.toolCalls;
      const second = await streamUntilError(
        [...messages, { role: 'assistant', content: 'Checking. ', tool_calls: [toolCall] }, { role: 'tool', tool_call_id: toolCall.id, content: 'R1' }],
        [TOOL('lookup')],
      );
      expect(second.text).toBe('Got R1. Next step. ');
      expect(second.error).toMatchObject({ code: 'PROVIDER_USAGE_CAP', retryAfterMs: RESET_MS });
    });

    it('leaves ordinary text about quotas untouched, including a warning line', async () => {
      const result = await drain(await client.chat.completions.create({ model: 'gemini-4-neon', stream: true, messages: [{ role: 'user', content: 'QUOTA_PROSE' }] }));
      expect(result.text).toBe('The team quota reached its limit last week.\n⚠ Note: the API quota is per project.');
      expect(result.finishReason).toBe('stop');
    });

    it('reaches failover as a cap: the next tier answers and the provider cools until the reset', async () => {
      const { OpenAiLikeAdapter } = await import('../../orchestrator/transports/chatCompletions.js');
      const { runWithFallback, classifyFailure } = await import('../../orchestrator/ProviderFallback.js');
      const { createProviderHealth } = await import('../providerHealth.js');
      const adapter = new OpenAiLikeAdapter(client, 'gemini-4-neon', { provider: 'antigravity' });
      const streamed = [];
      const capped = await adapter.callStream([{ role: 'user', content: 'CAPPED' }], [], (chunk) => streamed.push(chunk), {});
      expect(capped).toMatchObject({ recoveredFromError: true, retryAfterMs: RESET_MS });
      expect(classifyFailure(capped.recoveredError)).toBe('cap');
      expect(streamed.filter((chunk) => chunk.type === 'content')).toEqual([]);

      let now = 1_000_000;
      const health = createProviderHealth({ now: () => now });
      const fallbacks = [];
      const { result, tier, attempts } = await runWithFallback({
        chain: [
          { tier: 0, provider: 'antigravity', model: 'gemini-4-neon', primary: true },
          { tier: 1, provider: 'openai', model: 'gpt-x' },
        ],
        health: health.forUser('u'),
        runOne: (next) => (next.provider === 'antigravity'
          ? adapter.callStream([{ role: 'user', content: 'CAPPED' }], [], () => {}, {})
          : { responseMessage: { role: 'assistant', content: 'from the fallback' }, toolCalls: [] }),
        onFallback: (event) => fallbacks.push(event),
      });
      expect(tier.provider).toBe('openai');
      expect(result.responseMessage.content).toBe('from the fallback');
      expect(attempts[0]).toMatchObject({ provider: 'antigravity', failed: true, reason: 'cap' });
      expect(fallbacks.map((event) => event.reason)).toEqual(['cap']);
      expect(health.status('u', 'antigravity')).toMatchObject({ state: 'cooling', reason: 'cap', until: now + RESET_MS });
      now += RESET_MS;
      expect(health.isAvailable('u', 'antigravity')).toBe(true);
    }, 20000);
  });

  it("drives AGNT's own OpenAI-like adapter through a full tool loop", async () => {
    const { OpenAiLikeAdapter } = await import('../../orchestrator/transports/chatCompletions.js');
    const adapter = new OpenAiLikeAdapter(client, 'gemini-4-neon', { provider: 'antigravity', extraBody: { reasoning_effort: 'low' } });
    const messages = [{ role: 'user', content: 'TOOL lookup {"q":"adapter"}' }];
    const first = await adapter.callStream(messages, [TOOL('lookup')], () => {}, {});
    expect(first.toolCalls.map((call) => [call.function.name, call.function.arguments])).toEqual([['lookup', '{"q":"adapter"}']]);
    messages.push({ role: 'assistant', content: first.responseMessage.content || '', tool_calls: first.toolCalls });
    messages.push({ role: 'tool', tool_call_id: first.toolCalls[0].id, content: 'from AGNT' });
    const second = await adapter.callStream(messages, [TOOL('lookup')], () => {}, {});
    expect(second.responseMessage.content).toBe('RESULT: from AGNT');
    expect(second.toolCalls).toEqual([]);
    expect(readLog().filter((entry) => entry.method === 'session/set_config_option').map((entry) => entry.params.value)).toContain('low');
  }, 20000);

  it('survives an abrupt peer TCP reset on ToolRelayHub without an uncaught readline error', async () => {
    const channel = await hub.openChannel({ listTools: () => [], callTool: async () => ({ text: '' }) });
    try {
      const peer = net.connect({ host: '127.0.0.1', port: channel.port });
      await new Promise((resolve, reject) => {
        peer.once('connect', resolve);
        peer.once('error', reject);
      });
      peer.write(`${JSON.stringify({ type: 'hello', key: channel.key })}\n`);
      await new Promise((resolve) => peer.once('data', resolve));
      peer.resetAndDestroy();
      await new Promise((resolve) => setTimeout(resolve, 100));
    } finally {
      channel.close();
    }
  });
});

describe('AntigravityAcpClient with agy 1.5.27 tool calls (call_mcp_tool)', () => {
  async function withServerName(serverName, conversationId, run) {
    const modern = fakeConnection({ FAKE_AGY_TOOL_FORMAT: 'call_mcp_tool', FAKE_AGY_SERVER_NAME: serverName });
    const modernClient = createAntigravityAcpClient({ connection: modern, hub, conversationId });
    try {
      await run(modernClient);
    } finally {
      await closeAntigravitySessions();
      await modern.stop();
    }
  }

  for (const serverName of ['agnt', 'agnt_e7cc5871']) {
    it(`runs AGNT's tool through AGNT when agy names the server ${serverName}`, async () => {
      await withServerName(serverName, `conv-modern-${serverName}`, async (modernClient) => {
        const messages = [{ role: 'user', content: 'TOOL lookup {"q":"neon"}' }];
        const first = await drain(await modernClient.chat.completions.create({ model: 'gemini-4-neon', stream: true, messages, tools: [TOOL('lookup')] }));
        expect(first.chunks.map((chunk) => chunk.agntStatus).filter(Boolean)).toEqual(['Antigravity: calling lookup…']);
        expect(first.finishReason).toBe('tool_calls');
        expect(first.toolCalls.map((call) => call.function)).toEqual([{ name: 'lookup', arguments: '{"q":"neon"}' }]);

        const second = await drain(await modernClient.chat.completions.create({
          model: 'gemini-4-neon', stream: true, tools: [TOOL('lookup')],
          messages: [...messages, { role: 'assistant', content: 'Checking. ', tool_calls: first.toolCalls }, { role: 'tool', tool_call_id: first.toolCalls[0].id, content: 'NEON-RESULT' }],
        }));
        expect(second.text).toBe('RESULT: NEON-RESULT');
      });
    });
  }

  it('refuses call_mcp_tool aimed at any other MCP server', async () => {
    await withServerName('chrome_devtools', 'conv-modern-foreign', async (modernClient) => {
      const result = await drain(await modernClient.chat.completions.create({ model: 'gemini-4-neon', stream: true, messages: [{ role: 'user', content: 'TOOL lookup {}' }], tools: [TOOL('lookup')] }));
      expect(result.toolCalls).toEqual([]);
      expect(result.text).toBe('Checking. RESULT: none');
    });
  });
});
