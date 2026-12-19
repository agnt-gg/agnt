/**
 * The Codex app transport, end to end against a stand-in `codex app-server`
 * (cliRuntime/__fixtures__/fakeCodex.mjs). Each test drives the adapter the
 * way AGNT's agent loop does; the same scenarios as claudeBinary.test.js.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodexAppServerAdapter, codexError, codexInput } from './codexAppServer.js';
import { closeAllSessions, pooledSessionCount } from '../../ai/cliRuntime/sessionPool.js';
import { runningAppProcesses } from '../../ai/cliRuntime/appProcess.js';
import { chooseToolLoadingMode, TOOL_LOAD_FIELD } from '../deferredTools.js';
import { hostSkillArgs, catalogArgs } from '../../ai/cliRuntime/codexSession.js';
import { buildToolset } from '../../ai/cliRuntime/toolset.js';

const FAKE = fileURLToPath(new URL('../../ai/cliRuntime/__fixtures__/fakeCodex.mjs', import.meta.url));
const SYSTEM = { role: 'system', content: 'You are Annie.' };
const tool = (name) => ({ type: 'function', function: { name, description: `The ${name} tool`, parameters: { type: 'object', properties: { which: { type: 'string' } } } } });
const jwt = (accountId) => `x.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: accountId } })).toString('base64url')}.y`;

let runtimeDir;
let counter = 0;

function connectionClient(token = jwt('acct-1')) {
  const state = { token };
  return { state, client: { agntConnection: { ensureValidToken: async () => state.token, getOAuthToken: () => state.token, getChatGptAccountId: () => null } } };
}

function adapter({ conversationId = `conv-${++counter}`, model = 'gpt-test', client = connectionClient().client, reasoningValue } = {}) {
  return new CodexAppServerAdapter(client, model, {
    conversationId, reasoningValue, runtimeDir,
    binary: { command: process.execPath, args: [FAKE] },
    env: { ...process.env, AGNT_AUTH_TOKEN: 'host-only' },
  });
}

const spawns = () => {
  const file = path.join(runtimeDir, 'spawns.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
};
const text = (step) => step.responseMessage.content;
const waitFor = async (check, ms = 5_000) => { const end = Date.now() + ms; while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 25)); return check(); };

beforeEach(() => { runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-app-test-')); });
afterEach(async () => {
  closeAllSessions();
  await waitFor(() => runningAppProcesses() === 0, 15_000);
  fs.rmSync(runtimeDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

// Each test starts real processes, which is slow on a loaded machine.
describe('CodexAppServerAdapter', { timeout: 30_000 }, () => {
  it('says it is starting Codex, then working, before the first token', async () => {
    const codex = adapter();
    const chunks = [];
    await codex.callStream([SYSTEM, { role: 'user', content: 'hello' }], [], (chunk) => chunks.push(chunk), {});
    expect(chunks.filter((chunk) => chunk.type === 'status').map((chunk) => chunk.text)).toEqual(['Starting Codex…', 'Codex is working…']);
    expect(chunks.findIndex((chunk) => chunk.type === 'content')).toBeGreaterThan(1);
  });

  it('answers and streams like any other adapter, with usage in the Responses shape', async () => {
    const chunks = [];
    const step = await adapter().callStream([SYSTEM, { role: 'user', content: 'hello' }], [], (chunk) => chunks.push(chunk), {});
    expect(text(step)).toBe('echo: hello');
    expect(step.toolCalls).toEqual([]);
    expect(chunks.filter((c) => c.type === 'content').map((c) => c.delta).join('')).toBe('echo: hello');
    expect(step.usage).toMatchObject({ input_tokens: 30, output_tokens: 7, input_tokens_details: { cached_tokens: 10 }, prompt_tokens_details: { cached_tokens: 10 } });
  });

  it('starts the app with its own settings', async () => {
    const answer = await adapter().callStream([SYSTEM, { role: 'user', content: 'LOGIN?' }], [], null, {});
    expect(text(answer)).toBe('login: chatgptAuthTokens');
    expect(spawns()).toEqual([expect.objectContaining({ inheritedAgnt: false })]);
    expect(spawns()[0].args).toEqual(expect.arrayContaining(['--disable', 'shell_tool', 'web_search="disabled"']));
  });

  it('gives the app neutral instructions when AGNT sends no system prompt', async () => {
    expect(text(await adapter().callStream([{ role: 'user', content: 'SYSTEM?' }], [], null, {}))).toBe('You are a helpful assistant.');
  });

  it('supports a connection that holds an API key', async () => {
    const { client } = connectionClient('sk-test-key');
    expect(text(await adapter({ client }).callStream([SYSTEM, { role: 'user', content: 'LOGIN?' }], [], null, {}))).toBe('login: apiKey');
  });

  it('passes the chosen model and effort to each turn', async () => {
    const step = await adapter({ model: 'gpt-6-luna', reasoningValue: 'high' }).callStream([SYSTEM, { role: 'user', content: 'MODEL?' }], [], null, {});
    expect(text(step)).toBe('model: gpt-6-luna effort: high');
  });

  it('separates steering from the result and keeps the next answer aligned', async () => {
    const app = adapter();
    const tools = [tool('get_nonce')];
    const messages = [SYSTEM, { role: 'user', content: 'CALL get_nonce' }];
    const first = await app.callStream(messages, tools, null, {});
    messages.push(first.responseMessage, ...app.formatToolResults([{ tool_call_id: first.toolCalls[0].id, name: 'get_nonce', content: 'NONCE' }]));
    const { USER_STEER_HEADER } = await import('../../../utils/shared/turnContinuity.js');
    messages.push({ role: 'user', content: USER_STEER_HEADER + '\nchange course' });
    const second = await app.callStream(messages, tools, null, {});
    expect(text(second)).toBe('Result: NONCE\nUser: change course');
    expect(spawns()).toHaveLength(1);
    messages.push(second.responseMessage, { role: 'user', content: 'next' });
    expect(text(await app.callStream(messages, tools, null, {}))).toBe('echo: next');
  });

  it('does not continue with a rejected steer as tool output', async () => {
    const app = adapter();
    const tools = [tool('get_nonce')];
    const messages = [SYSTEM, { role: 'user', content: 'CALL get_nonce' }];
    const first = await app.callStream(messages, tools, null, {});
    const { USER_STEER_HEADER } = await import('../../../utils/shared/turnContinuity.js');
    messages.push(first.responseMessage, ...app.formatToolResults([{ tool_call_id: first.toolCalls[0].id, name: 'get_nonce', content: 'NONCE' }]),
      { role: 'user', content: USER_STEER_HEADER + '\nreject steer' });
    await expect(app.callStream(messages, tools, null, {})).rejects.toThrow(/Turn not active/);
  });

  it('hands tool calls to AGNT and continues with its results in the same process', async () => {
    const codex = adapter();
    const tools = [tool('get_nonce')];
    const messages = [SYSTEM, { role: 'user', content: 'CALL get_nonce {"which":"x"}' }];
    const chunks = [];
    const first = await codex.callStream(messages, tools, (chunk) => chunks.push(chunk), {});
    expect(first.toolCalls).toEqual([{ id: expect.stringMatching(/^call-/), type: 'function', function: { name: 'get_nonce', arguments: '{"which":"x"}' } }]);
    expect(first.responseMessage).toMatchObject({ role: 'assistant', content: 'Checking. ', tool_calls: first.toolCalls });
    expect(chunks.some((c) => c.type === 'tool_call_complete' && c.toolCall.function.name === 'get_nonce')).toBe(true);

    const second = await codex.callStream([
      ...messages, first.responseMessage,
      ...codex.formatToolResults([{ tool_call_id: first.toolCalls[0].id, name: 'get_nonce', content: 'NONCE-42' }]),
    ], tools, null, {});
    expect(text(second)).toBe('Result: NONCE-42');
    expect(spawns()).toHaveLength(1);
  });

  it('collects parallel tool calls into one step', async () => {
    const codex = adapter();
    const tools = [tool('alpha'), tool('beta')];
    const messages = [SYSTEM, { role: 'user', content: 'CALL2 alpha beta' }];
    const first = await codex.callStream(messages, tools, null, {});
    expect(first.toolCalls.map((call) => call.function.name).sort()).toEqual(['alpha', 'beta']);
    const second = await codex.callStream([
      ...messages, first.responseMessage,
      ...codex.formatToolResults(first.toolCalls.map((call) => ({ tool_call_id: call.id, content: call.function.name === 'alpha' ? 'A' : 'B' }))),
    ], tools, null, {});
    expect(text(second)).toBe('Results: A | B');
  });

  it('accepts tool results in the Anthropic shape too, and passes errors through', async () => {
    const codex = adapter();
    const messages = [SYSTEM, { role: 'user', content: 'CALL get_nonce' }];
    const first = await codex.callStream(messages, [tool('get_nonce')], null, {});
    const second = await codex.callStream([...messages, first.responseMessage, {
      role: 'user', content: [{ type: 'tool_result', tool_use_id: first.toolCalls[0].id, content: 'denied by policy', is_error: true }],
    }], [tool('get_nonce')], null, {});
    expect(text(second)).toBe('Result: ERROR denied by policy');
  });

  it('keeps the thread for the next user turn when the history comes back as text only', async () => {
    const codex = adapter();
    await codex.callStream([SYSTEM, { role: 'user', content: 'first' }], [], null, {});
    const next = await codex.callStream([SYSTEM, { role: 'user', content: 'first' }, { role: 'assistant', content: 'echo: first' }, { role: 'user', content: 'HISTORY?' }], [], null, {});
    expect(JSON.parse(text(next))).toEqual(['first', 'HISTORY?']);
    expect(spawns()).toHaveLength(1);
  });

  it('resumes the same thread with the new instructions when the system prompt changes', async () => {
    const codex = adapter();
    await codex.callStream([SYSTEM, { role: 'user', content: 'remember me' }], [], null, {});
    const changed = { role: 'system', content: 'You are Annie. It is now Tuesday.' };
    const base = [changed, { role: 'user', content: 'remember me' }, { role: 'assistant', content: 'echo: remember me' }];
    const answer = await codex.callStream([...base, { role: 'user', content: 'SYSTEM?' }], [], null, {});
    expect(text(answer)).toBe('You are Annie. It is now Tuesday.');
    const memory = await codex.callStream([...base, { role: 'user', content: 'SYSTEM?' }, { role: 'assistant', content: text(answer) }, { role: 'user', content: 'HISTORY?' }], [], null, {});
    expect(JSON.parse(text(memory))).toEqual(['remember me', 'SYSTEM?', 'HISTORY?']);
    expect(spawns()).toHaveLength(2);
  });

  it('starts once a previous Codex process in the same home has finished shutting down', async () => {
    const first = adapter();
    await first.callStream([SYSTEM, { role: 'user', content: 'one' }], [], null, {});
    closeAllSessions();
    expect(text(await adapter().callStream([SYSTEM, { role: 'user', content: 'two' }], [], null, {}))).toBe('echo: two');
  });

  it('starts over with the conversation as text when the history no longer matches', async () => {
    const codex = adapter();
    await codex.callStream([SYSTEM, { role: 'user', content: 'alpha' }], [], null, {});
    const answer = await codex.callStream([SYSTEM, { role: 'user', content: 'a different start' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'HISTORY?' }], [], null, {});
    const [only] = JSON.parse(text(answer));
    expect(only).toContain('<conversation_so_far>');
    expect(only).toContain('User: a different start');
    expect(only.endsWith('HISTORY?')).toBe(true);
  });

  it('reports a usage limit as status 429 and starts a new session next time', async () => {
    const codex = adapter();
    await expect(codex.callStream([SYSTEM, { role: 'user', content: 'FAIL429' }], [], null, {})).rejects.toMatchObject({ status: 429, provider: 'openai-codex' });
    expect(text(await codex.callStream([SYSTEM, { role: 'user', content: 'again' }], [], null, {}))).toBe('echo: again');
    expect(spawns()).toHaveLength(2);
  });

  it('interrupts the turn and stops the app when AGNT cancels', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 400);
    await expect(adapter().callStream([SYSTEM, { role: 'user', content: 'HANG' }], [], null, { abortSignal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(await waitFor(() => runningAppProcesses() === 0)).toBe(true);
  });

  it('answers the app\'s refresh request from the connection', async () => {
    const { client, state } = connectionClient(jwt('acct-1'));
    const codex = adapter({ client });
    await codex.callStream([SYSTEM, { role: 'user', content: 'one' }], [], null, {});
    state.token = `${jwt('acct-1')}.fresh`;
    const answer = await codex.callStream([SYSTEM, { role: 'user', content: 'one' }, { role: 'assistant', content: 'echo: one' }, { role: 'user', content: 'REFRESH' }], [], null, {});
    expect(text(answer)).toBe(`refreshed: ${state.token}`);
  });

  it('keeps a separate Codex home per connection', async () => {
    await adapter({ client: connectionClient(jwt('acct-1')).client }).callStream([SYSTEM, { role: 'user', content: 'a' }], [], null, {});
    await adapter({ client: connectionClient(jwt('acct-2')).client }).callStream([SYSTEM, { role: 'user', content: 'b' }], [], null, {});
    const homes = new Set(spawns().map((spawn) => spawn.home));
    expect(homes.size).toBe(2);
  });

  it('runs tools outside its list through use_tool, and sends attached images', async () => {
    const viaUseTool = await adapter().callStream([SYSTEM, { role: 'user', content: 'USE loaded_later {"q":1}' }], [tool('get_nonce')], null, {});
    expect(viaUseTool.toolCalls[0].function).toEqual({ name: 'loaded_later', arguments: '{"q":1}' });
    const images = await adapter().callStream([SYSTEM, { role: 'user', content: 'IMAGES?' }], [], null, { imageData: [{ type: 'image/png', data: 'iVBORw0KGgo=' }] });
    expect(text(images)).toBe('images: 1');
  });

  it('lists a tool whose name Codex keeps for itself under another name, and runs it under its own', async () => {
    const codex = adapter();
    const tools = [tool('mcp__notes__search'), tool('get_nonce')];
    const first = [SYSTEM, { role: 'user', content: 'TOOLS?' }];
    const listing = text(await codex.callStream(first, tools, null, {}));
    const [alias, ...rest] = JSON.parse(listing);
    expect(alias).toMatch(/^tool_mcp__notes__search_[0-9a-f]{12}$/);
    expect(rest).toEqual(['get_nonce', 'use_tool']);
    const call = await codex.callStream([...first, { role: 'assistant', content: listing }, { role: 'user', content: `CALL ${alias} {"which":"x"}` }], tools, null, {});
    expect(call.toolCalls[0].function).toEqual({ name: 'mcp__notes__search', arguments: '{"which":"x"}' });
    expect(spawns()).toHaveLength(1);
  });

  it('reports why Codex would not start a conversation, and leaves no process running', async () => {
    await expect(adapter().callStream([{ role: 'system', content: 'REFUSE' }, { role: 'user', content: 'hello' }], [], null, {}))
      .rejects.toMatchObject({ status: 400, provider: 'openai-codex', message: 'thread refused: REFUSE' });
    expect(pooledSessionCount()).toBe(0);
    expect(await waitFor(() => runningAppProcesses() === 0)).toBe(true);
  });

  it('reports why Codex would not reopen a conversation, and leaves no process running', async () => {
    const codex = adapter();
    await codex.callStream([SYSTEM, { role: 'user', content: 'remember me' }], [], null, {});
    for (const account of fs.readdirSync(path.join(runtimeDir, 'home'))) {
      for (const file of fs.readdirSync(path.join(runtimeDir, 'home', account, 'fake-threads'))) fs.rmSync(path.join(runtimeDir, 'home', account, 'fake-threads', file));
    }
    const changed = { role: 'system', content: 'You are Annie. It is now Tuesday.' };
    await expect(codex.callStream([changed, { role: 'user', content: 'remember me' }, { role: 'assistant', content: 'echo: remember me' }, { role: 'user', content: 'again' }], [], null, {}))
      .rejects.toMatchObject({ status: 400, provider: 'openai-codex', message: 'no such thread' });
    expect(pooledSessionCount()).toBe(0);
    expect(await waitFor(() => runningAppProcesses() === 0)).toBe(true);
  });

  it('uses AGNT\'s deferred tool loading and keeps load records in tool results', () => {
    const codex = adapter();
    expect(chooseToolLoadingMode(codex, {})).toBe('deferred');
    const load = { names: ['loaded_x'], schemas: [tool('loaded_x')] };
    expect(codex.formatToolResults([{ tool_call_id: 't1', content: 'ok', [TOOL_LOAD_FIELD]: load }])[0][TOOL_LOAD_FIELD]).toBe(load);
  });

  it('hands a tool loaded mid-loop to the running app through use_tool, without restarting it', async () => {
    const codex = adapter();
    const messages = [SYSTEM, { role: 'user', content: 'CALL discover_tools' }];
    const first = await codex.callStream(messages, [tool('discover_tools')], null, {});
    const afterLoad = [tool('discover_tools'), tool('loaded_x')];
    const second = await codex.callStream([...messages, first.responseMessage, ...codex.formatToolResults([{ tool_call_id: first.toolCalls[0].id, content: 'loaded' }])], afterLoad, null, {});
    expect(text(second)).toContain('Result: loaded');
    expect(text(second)).toContain('Now available through use_tool');
    expect(text(second)).toContain('"name":"loaded_x"');
    const next = await codex.callStream([SYSTEM, messages[1], { role: 'assistant', content: text(second) }, { role: 'user', content: 'USE loaded_x {"which":"y"}' }], afterLoad, null, {});
    expect(next.toolCalls[0].function).toEqual({ name: 'loaded_x', arguments: '{"which":"y"}' });
    expect(spawns()).toHaveLength(1);
  });

  it('resumes the thread with the current tools when AGNT withdraws one', async () => {
    const codex = adapter();
    await codex.callStream([SYSTEM, { role: 'user', content: 'hi' }], [tool('alpha'), tool('beta')], null, {});
    await codex.callStream([SYSTEM, { role: 'user', content: 'hi' }, { role: 'assistant', content: 'echo: hi' }, { role: 'user', content: 'again' }], [tool('alpha')], null, {});
    expect(spawns()).toHaveLength(2);
  });

  it('sends the computer-use screenshot with that tool\'s result', async () => {
    const codex = adapter();
    const messages = [SYSTEM, { role: 'user', content: 'CALL computer_use' }];
    const first = await codex.callStream(messages, [tool('computer_use')], null, {});
    const id = first.toolCalls[0].id;
    const second = await codex.callStream([...messages, first.responseMessage, ...codex.formatToolResults([{ tool_call_id: id, content: '{"success":true}' }])],
      [tool('computer_use')], null, { computerImages: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=', toolCallId: id, width: 10, height: 10 }] });
    expect(text(second)).toMatch(/^Result: \{"success":true\}\|Computer observation .*\|\[image image\/png\]$/s);
  });

  it('closes a one-off session (no conversation) once it has answered', async () => {
    const oneOff = new CodexAppServerAdapter(connectionClient().client, 'gpt-test', { runtimeDir, binary: { command: process.execPath, args: [FAKE] } });
    expect(text(await oneOff.call([SYSTEM, { role: 'user', content: 'title this' }], []))).toBe('echo: title this');
    expect(pooledSessionCount()).toBe(0);
    expect(await waitFor(() => runningAppProcesses() === 0)).toBe(true);
  });
});

describe('codex helpers', () => {
  it('uses the newest Codex catalog without Codex\'s agent tools and role text, when it lists the model', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-catalog-'));
    const user = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-user-'));
    const entry = (tag) => ({ slug: 'gpt-6-luna', tag, multi_agent_version: 'v2', model_messages: { persistent_instructions: 'keep', multi_agent: { role: { root: 'You are /root', subagent: 'x' }, mode: null } } });
    const write = (dir, fetchedAt, tag) => fs.writeFileSync(path.join(dir, 'models_cache.json'), JSON.stringify({ fetched_at: fetchedAt, models: [entry(tag)] }));

    expect(catalogArgs(home, 'gpt-6-luna', { userHome: user })).toEqual([]);
    write(home, '2026-11-01T00:00:00Z', 'agnt-home');
    fs.mkdirSync(path.join(user, '.codex'));
    write(path.join(user, '.codex'), '2026-11-26T08:00:00Z', 'user-home');
    expect(catalogArgs(home, 'gpt-7-new', { userHome: user })).toEqual([]);

    const args = catalogArgs(home, 'gpt-6-luna', { userHome: user });
    const file = path.join(home, 'agnt-model-catalog.json');
    expect(args).toEqual(['-c', `model_catalog_json='${file}'`]);
    const [model] = JSON.parse(fs.readFileSync(file, 'utf8')).models;
    expect(model.tag).toBe('user-home');
    expect(model.multi_agent_version).toBeNull();
    expect(model.model_messages.multi_agent).toEqual({ role: { root: '', subagent: '' }, mode: null });
    expect(model.model_messages.persistent_instructions).toBe('keep');
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(user, { recursive: true, force: true });
  });

  it('switches off the skills in the user\'s ~/.agents/skills for AGNT\'s sessions', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-'));
    expect(hostSkillArgs(home)).toEqual([]);
    for (const name of ['alpha', 'beta']) {
      fs.mkdirSync(path.join(home, '.agents', 'skills', name), { recursive: true });
      fs.writeFileSync(path.join(home, '.agents', 'skills', name, 'SKILL.md'), '---\nname: x\n---\n');
    }
    fs.mkdirSync(path.join(home, '.agents', 'skills', 'no-skill-file'));
    const [flag, value] = hostSkillArgs(home);
    expect(flag).toBe('-c');
    expect(value).toBe(`skills.config=[{path='${path.join(home, '.agents', 'skills', 'alpha', 'SKILL.md')}',enabled=false},{path='${path.join(home, '.agents', 'skills', 'beta', 'SKILL.md')}',enabled=false}]`);
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('gives a name the app keeps for itself another one that fits and maps back', () => {
    const reservedName = /^mcp(__|$)/;
    const longest = `mcp__${'s'.repeat(20)}__${'t'.repeat(37)}`;
    const { tools, byAlias } = buildToolset([tool('mcp'), tool('mcp__notes__search'), tool(longest), tool('mcpserver_list')], { maxNameLength: 64, reservedName });
    const aliases = tools.map((entry) => entry.alias);
    expect(longest).toHaveLength(64);
    for (const alias of aliases) {
      expect(alias).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
      expect(reservedName.test(alias)).toBe(false);
    }
    expect(new Set(aliases).size).toBe(aliases.length);
    expect(aliases.map((alias) => byAlias.get(alias) || alias)).toEqual(['mcp', 'mcp__notes__search', longest, 'mcpserver_list', 'use_tool']);
    expect(aliases[3]).toBe('mcpserver_list');
  });

  it('keeps such a name as it is for an app that accepts it', () => {
    expect(buildToolset([tool('mcp__notes__search')]).tools[0].alias).toBe('mcp__notes__search');
  });

  it('maps Codex error kinds to statuses AGNT\'s fallback understands', () => {
    expect(codexError({ message: 'limit', codexErrorInfo: 'usageLimitExceeded' }).status).toBe(429);
    expect(codexError({ message: 'auth', codexErrorInfo: 'unauthorized' }).status).toBe(401);
    expect(codexError({ message: 'conn', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 502 } } }).status).toBe(502);
    expect(codexError(null).status).toBe(500);
  });

  it('does not double-count duplicate thread/tokenUsage/updated notifications in a step', async () => {
    const codex = adapter();
    const first = await codex.callStream([SYSTEM, { role: 'user', content: 'MULTI_USAGE_TOTAL' }], [], null, {});
    expect(text(first)).toBe('ok-total');
    expect(first.usage).toMatchObject({
      input_tokens: 80000,
      output_tokens: 200,
      input_tokens_details: { cached_tokens: 78000 },
    });

    const second = await codex.callStream([
      SYSTEM,
      { role: 'user', content: 'MULTI_USAGE_TOTAL' },
      { role: 'assistant', content: 'ok-total' },
      { role: 'user', content: 'MULTI_USAGE_TOTAL' },
    ], [], null, {});
    expect(second.usage).toMatchObject({
      input_tokens: 80000,
      output_tokens: 200,
      input_tokens_details: { cached_tokens: 78000 },
    });

    const lastOnly = await adapter().callStream([SYSTEM, { role: 'user', content: 'MULTI_USAGE_LAST' }], [], null, {});
    expect(text(lastOnly)).toBe('ok-last');
    expect(lastOnly.usage).toMatchObject({
      input_tokens: 50000,
      output_tokens: 120,
      input_tokens_details: { cached_tokens: 48000 },
    });
  });

  it('resumes the persisted threadId after pool eviction instead of sending flattened history', async () => {
    const convId = 'conv-codex-evict-resume';
    const firstAdapter = adapter({ conversationId: convId });
    await firstAdapter.callStream([SYSTEM, { role: 'user', content: 'remember codex' }], [], null, {});
    expect(spawns()).toHaveLength(1);

    // Simulate pool eviction / app restart: clear live processes and in-memory map.
    closeAllSessions();
    await waitFor(() => runningAppProcesses() === 0, 10_000);

    const secondAdapter = adapter({ conversationId: convId });
    const resumed = await secondAdapter.callStream([
      SYSTEM,
      { role: 'user', content: 'remember codex' },
      { role: 'assistant', content: 'echo: remember codex' },
      { role: 'user', content: 'HISTORY?' },
    ], [], null, {});
    expect(JSON.parse(text(resumed))).toEqual(['remember codex', 'HISTORY?']);
    expect(spawns()).toHaveLength(2);
  });

  it('turns content blocks into Codex input', () => {
    expect(codexInput([{ type: 'text', text: 'hi' }, { type: 'image', source: { media_type: 'image/png', data: 'AAA' } }]))
      .toEqual([{ type: 'text', text: 'hi' }, { type: 'image', url: 'data:image/png;base64,AAA' }]);
    expect(codexInput([])).toEqual([{ type: 'text', text: ' ' }]);
  });
});
