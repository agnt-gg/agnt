/**
 * The Claude Code app transport, end to end against a stand-in app that
 * speaks the same protocol (cliRuntime/__fixtures__/fakeClaude.mjs). Each
 * test drives the adapter the way AGNT's agent loop does.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaudeBinaryAdapter, buildToolset, resetAppVersionMemory } from './claudeBinary.js';
import { claudeCodeUsesApp, codexUsesApp } from '../../ai/cliRuntime/appTransports.js';
import { chooseToolLoadingMode, TOOL_LOAD_FIELD } from '../deferredTools.js';
import { closeAllSessions, pooledSessionCount } from '../../ai/cliRuntime/sessionPool.js';
import { runningClaudeProcesses } from '../../ai/cliRuntime/claudeSession.js';

const FAKE = fileURLToPath(new URL('../../ai/cliRuntime/__fixtures__/fakeClaude.mjs', import.meta.url));
const SYSTEM = { role: 'system', content: 'You are Annie.' };
const tool = (name) => ({ type: 'function', function: { name, description: `The ${name} tool`, parameters: { type: 'object', properties: { which: { type: 'string' } } } } });

let runtimeDir;
let conversationCounter = 0;

function adapter({ conversationId = `conv-${++conversationCounter}`, model = 'claude-test', client = { authToken: 'sk-ant-oat-test' }, reasoningValue } = {}) {
  return new ClaudeBinaryAdapter(client, model, {
    conversationId,
    reasoningValue,
    runtimeDir,
    binary: { command: process.execPath, args: [FAKE] },
    env: { ...process.env, AGNT_AUTH_TOKEN: 'host-only' },
  });
}

const spawns = () => {
  const file = path.join(runtimeDir, 'config', 'spawns.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
};
const text = (step) => step.responseMessage.content.filter((block) => block.type === 'text').map((block) => block.text).join('');
const waitFor = async (check, ms = 5_000) => { const end = Date.now() + ms; while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 25)); return check(); };

beforeEach(() => { runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-binary-test-')); resetAppVersionMemory(); });
afterEach(async () => {
  closeAllSessions();
  await waitFor(() => runningClaudeProcesses() === 0, 15_000);
  fs.rmSync(runtimeDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

// Each test starts real processes, which is slow on a loaded machine.
describe('ClaudeBinaryAdapter', { timeout: 30_000 }, () => {
  it('uses the direct connection for a model the installed app is too old for, then skips the app for it', async () => {
    const directCalls = [];
    const direct = () => ({ callStream: async (messages, tools, onChunk) => {
      directCalls.push(messages.length);
      onChunk?.({ type: 'content', delta: 'direct', accumulated: 'direct' });
      return { responseMessage: { role: 'assistant', content: [{ type: 'text', text: 'direct' }] }, toolCalls: [] };
    } });
    const make = () => new ClaudeBinaryAdapter({ authToken: 'sk-ant-oat-test' }, 'claude-too-new', {
      runtimeDir, binary: { command: process.execPath, args: [FAKE] }, directAdapter: direct,
    });
    const chunks = [];
    const first = await make().callStream([SYSTEM, { role: 'user', content: 'hi' }], [], (chunk) => chunks.push(chunk), {});
    expect(text(first)).toBe('direct');
    expect(chunks.filter((chunk) => chunk.type === 'content').map((chunk) => chunk.delta)).toEqual(['direct']);
    expect(spawns()).toHaveLength(1);

    const second = await make().callStream([SYSTEM, { role: 'user', content: 'again' }], [], null, {});
    expect(text(second)).toBe('direct');
    expect(spawns()).toHaveLength(1);
    expect(directCalls).toEqual([2, 2]);

    expect(text(await adapter().callStream([SYSTEM, { role: 'user', content: 'hello' }], [], null, {}))).toBe('echo: hello');
  });

  it('says it is starting Claude Code before the first token, and only when it starts one', async () => {
    const claude = adapter();
    const first = [];
    await claude.callStream([SYSTEM, { role: 'user', content: 'one' }], [], (chunk) => first.push(chunk), {});
    expect(first[0]).toEqual({ type: 'status', text: 'Starting Claude Code…' });
    const second = [];
    await claude.callStream([SYSTEM, { role: 'user', content: 'one' }, { role: 'assistant', content: 'echo: one' }, { role: 'user', content: 'two' }], [], (chunk) => second.push(chunk), {});
    expect(second.some((chunk) => chunk.type === 'status')).toBe(false);
  });

  it('answers and streams like any other adapter', async () => {
    const chunks = [];
    const step = await adapter().callStream([SYSTEM, { role: 'user', content: 'hello' }], [], (chunk) => chunks.push(chunk), {});
    expect(text(step)).toBe('echo: hello');
    expect(step.toolCalls).toEqual([]);
    expect(chunks.filter((c) => c.type === 'content').map((c) => c.delta).join('')).toBe('echo: hello');
    expect(chunks.at(-1).accumulated).toBe('echo: hello');
    expect(step.usage).toMatchObject({ input_tokens: 11, output_tokens: 7, cache_read_input_tokens: 3 });
  });

  it('gives the app neutral instructions when AGNT sends no system prompt', async () => {
    expect(text(await adapter().callStream([{ role: 'user', content: 'SYSTEM?' }], [], null, {}))).toBe('You are a helpful assistant.');
  });

  it('starts the app with the chosen model and effort', async () => {
    await adapter({ model: 'claude-opus-5-5', reasoningValue: 'high' }).callStream([SYSTEM, { role: 'user', content: 'hi' }], [], null, {});
    expect(spawns()).toEqual([expect.objectContaining({ model: 'claude-opus-5-5', effort: 'high', token: 'oauth', inheritedAgnt: false, resume: null })]);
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
    expect(text(second)).toContain('Result of get_nonce: NONCE');
    expect(text(second)).toMatch(/<\/conversation_so_far>[\s\S]*change course$/);
    messages.push(second.responseMessage, { role: 'user', content: 'next' });
    expect(text(await app.callStream(messages, tools, null, {}))).toBe('echo: next');
  });

  it('hands tool calls to AGNT and continues with its results in the same process', async () => {
    const claude = adapter();
    const tools = [tool('get_nonce')];
    const messages = [SYSTEM, { role: 'user', content: 'CALL get_nonce {"which":"x"}' }];
    const chunks = [];
    const first = await claude.callStream(messages, tools, (chunk) => chunks.push(chunk), {});
    expect(first.toolCalls).toEqual([{ id: expect.stringMatching(/^toolu_/), type: 'function', function: { name: 'get_nonce', arguments: '{"which":"x"}' } }]);
    expect(first.responseMessage.content).toContainEqual({ type: 'tool_use', id: first.toolCalls[0].id, name: 'get_nonce', input: { which: 'x' } });
    expect(chunks.some((c) => c.type === 'tool_call_complete' && c.toolCall.function.name === 'get_nonce')).toBe(true);

    const second = await claude.callStream([
      ...messages,
      first.responseMessage,
      ...claude.formatToolResults([{ tool_call_id: first.toolCalls[0].id, content: 'NONCE-42' }]),
    ], tools, null, {});
    expect(text(second)).toBe('Result: NONCE-42');
    expect(spawns()).toHaveLength(1);
  });

  it('accepts tool results in the OpenAI shape too', async () => {
    const claude = adapter();
    const messages = [SYSTEM, { role: 'user', content: 'CALL get_nonce' }];
    const first = await claude.callStream(messages, [tool('get_nonce')], null, {});
    const second = await claude.callStream([...messages, first.responseMessage, { role: 'tool', tool_call_id: first.toolCalls[0].id, content: 'N-7' }], [tool('get_nonce')], null, {});
    expect(text(second)).toBe('Result: N-7');
  });

  it('runs several tool calls from one step', async () => {
    const claude = adapter();
    const tools = [tool('alpha'), tool('beta')];
    const messages = [SYSTEM, { role: 'user', content: 'CALL2 alpha beta' }];
    const first = await claude.callStream(messages, tools, null, {});
    expect(first.toolCalls.map((call) => call.function.name)).toEqual(['alpha', 'beta']);
    const second = await claude.callStream([
      ...messages, first.responseMessage,
      ...claude.formatToolResults(first.toolCalls.map((call, index) => ({ tool_call_id: call.id, content: index ? 'B' : 'A' }))),
    ], tools, null, {});
    expect(text(second)).toBe('Results: A | B');
  });

  it('passes a tool error through as an error result', async () => {
    const claude = adapter();
    const messages = [SYSTEM, { role: 'user', content: 'CALL get_nonce' }];
    const first = await claude.callStream(messages, [tool('get_nonce')], null, {});
    const second = await claude.callStream([...messages, first.responseMessage, {
      role: 'user', content: [{ type: 'tool_result', tool_use_id: first.toolCalls[0].id, content: 'denied by policy', is_error: true }],
    }], [tool('get_nonce')], null, {});
    expect(text(second)).toBe('Result: ERROR denied by policy');
  });

  it('keeps the session for the next user turn when the history comes back as text only', async () => {
    const claude = adapter();
    await claude.callStream([SYSTEM, { role: 'user', content: 'first' }], [], null, {});
    const next = await claude.callStream([SYSTEM, { role: 'user', content: 'first' }, { role: 'assistant', content: 'echo: first' }, { role: 'user', content: 'HISTORY?' }], [], null, {});
    expect(JSON.parse(text(next))).toEqual(['first', 'HISTORY?']);
    expect(spawns()).toHaveLength(1);
  });

  it('keeps the session across a tool loop followed by a text-only next turn', async () => {
    const claude = adapter();
    const messages = [SYSTEM, { role: 'user', content: 'CALL get_nonce' }];
    const first = await claude.callStream(messages, [tool('get_nonce')], null, {});
    const done = await claude.callStream([...messages, first.responseMessage, ...claude.formatToolResults([{ tool_call_id: first.toolCalls[0].id, content: 'N' }])], [tool('get_nonce')], null, {});
    const next = await claude.callStream([SYSTEM, messages[1], { role: 'assistant', content: text(done) }, { role: 'user', content: 'HISTORY?' }], [tool('get_nonce')], null, {});
    expect(JSON.parse(text(next))).toEqual(['CALL get_nonce', 'HISTORY?']);
    expect(spawns()).toHaveLength(1);
  });

  it('resumes the same app session when the system prompt changes', async () => {
    const claude = adapter();
    await claude.callStream([SYSTEM, { role: 'user', content: 'remember me' }], [], null, {});
    const changed = { role: 'system', content: 'You are Annie. It is now Tuesday.' };
    const answer = await claude.callStream([changed, { role: 'user', content: 'remember me' }, { role: 'assistant', content: 'echo: remember me' }, { role: 'user', content: 'SYSTEM?' }], [], null, {});
    expect(text(answer)).toBe('You are Annie. It is now Tuesday.');
    const memory = await claude.callStream([changed, { role: 'user', content: 'remember me' }, { role: 'assistant', content: 'echo: remember me' }, { role: 'user', content: 'SYSTEM?' }, { role: 'assistant', content: text(answer) }, { role: 'user', content: 'HISTORY?' }], [], null, {});
    expect(JSON.parse(text(memory))).toEqual(['remember me', 'SYSTEM?', 'HISTORY?']);
    const [firstStart, secondStart] = spawns();
    expect(spawns()).toHaveLength(2);
    expect(secondStart.resume).toBeTruthy();
    expect(firstStart.resume).toBeNull();
  });

  it('starts over with the conversation as text when the history no longer matches', async () => {
    const claude = adapter();
    await claude.callStream([SYSTEM, { role: 'user', content: 'alpha' }], [], null, {});
    const answer = await claude.callStream([SYSTEM, { role: 'user', content: 'a different start' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'HISTORY?' }], [], null, {});
    const [only] = JSON.parse(text(answer));
    expect(only).toContain('<conversation_so_far>');
    expect(only).toContain('User: a different start');
    expect(only).toContain('Assistant: ok');
    expect(only.endsWith('HISTORY?')).toBe(true);
    expect(spawns().map((s) => s.resume)).toEqual([null, null]);
  });

  it('reports a rate limit as status 429 and starts a new session next time', async () => {
    const claude = adapter();
    await expect(claude.callStream([SYSTEM, { role: 'user', content: 'FAIL429' }], [], null, {})).rejects.toMatchObject({ status: 429, provider: 'claude-code' });
    expect(text(await claude.callStream([SYSTEM, { role: 'user', content: 'again' }], [], null, {}))).toBe('echo: again');
    expect(spawns()).toHaveLength(2);
  });

  it('stops the app when AGNT cancels', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    await expect(adapter().callStream([SYSTEM, { role: 'user', content: 'HANG' }], [], null, { abortSignal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(await waitFor(() => runningClaudeProcesses() === 0)).toBe(true);
  });

  it('maps long tool names, and runs tools outside its list through use_tool', async () => {
    const longName = `plugin_${'x'.repeat(70)}`;
    const toolset = buildToolset([tool(longName)]);
    const alias = toolset.tools[0].alias;
    expect(alias.length).toBeLessThanOrEqual(53);
    const claude = adapter();
    const viaAlias = await claude.callStream([SYSTEM, { role: 'user', content: `CALL ${alias}` }], [tool(longName)], null, {});
    expect(viaAlias.toolCalls[0].function.name).toBe(longName);

    const other = adapter();
    const viaUseTool = await other.callStream([SYSTEM, { role: 'user', content: 'USE loaded_later {"q":1}' }], [tool('get_nonce')], null, {});
    expect(viaUseTool.toolCalls[0].function).toEqual({ name: 'loaded_later', arguments: '{"q":1}' });
  });

  it('uses AGNT\'s deferred tool loading and keeps load records in tool results', () => {
    const claude = adapter();
    expect(chooseToolLoadingMode(claude, {})).toBe('deferred');
    const load = { names: ['loaded_x'], schemas: [tool('loaded_x')] };
    const [message] = claude.formatToolResults([{ tool_call_id: 't1', content: 'ok', [TOOL_LOAD_FIELD]: load }]);
    expect(message.content[0][TOOL_LOAD_FIELD]).toBe(load);
  });

  it('hands a tool loaded mid-loop to the running app through use_tool, without restarting it', async () => {
    const claude = adapter();
    const messages = [SYSTEM, { role: 'user', content: 'CALL discover_tools' }];
    const first = await claude.callStream(messages, [tool('discover_tools')], null, {});
    const afterLoad = [tool('discover_tools'), tool('loaded_x')];
    const second = await claude.callStream([...messages, first.responseMessage, ...claude.formatToolResults([{ tool_call_id: first.toolCalls[0].id, content: 'loaded' }])], afterLoad, null, {});
    expect(text(second)).toContain('Result: loaded');
    expect(text(second)).toContain('Now available through use_tool');
    expect(text(second)).toContain('"name":"loaded_x"');
    const next = await claude.callStream([SYSTEM, messages[1], { role: 'assistant', content: text(second) }, { role: 'user', content: 'USE loaded_x {"which":"y"}' }], afterLoad, null, {});
    expect(next.toolCalls[0].function).toEqual({ name: 'loaded_x', arguments: '{"which":"y"}' });
    expect(spawns()).toHaveLength(1);
  });

  it('restarts the app with the current tools when AGNT withdraws one', async () => {
    const claude = adapter();
    await claude.callStream([SYSTEM, { role: 'user', content: 'hi' }], [tool('alpha'), tool('beta')], null, {});
    await claude.callStream([SYSTEM, { role: 'user', content: 'hi' }, { role: 'assistant', content: 'echo: hi' }, { role: 'user', content: 'again' }], [tool('alpha')], null, {});
    expect(spawns().map((s) => Boolean(s.resume))).toEqual([false, true]);
  });

  it('sends the computer-use screenshot with that tool\'s result', async () => {
    const claude = adapter();
    const messages = [SYSTEM, { role: 'user', content: 'CALL computer_use' }];
    const first = await claude.callStream(messages, [tool('computer_use')], null, {});
    const id = first.toolCalls[0].id;
    const second = await claude.callStream([...messages, first.responseMessage, ...claude.formatToolResults([{ tool_call_id: id, content: '{"success":true}' }])],
      [tool('computer_use')], null, { computerImages: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=', toolCallId: id, width: 10, height: 10 }] });
    expect(text(second)).toMatch(/^Result: \{"success":true\}\|Computer observation .*\|\[image image\/png\]$/s);
  });

  it('sends images AGNT attaches to the message', async () => {
    const step = await adapter().callStream([SYSTEM, { role: 'user', content: 'IMAGES?' }], [], null, { imageData: [{ type: 'image/png', data: 'iVBORw0KGgo=' }] });
    expect(text(step)).toBe('images: 1');
  });

  it('closes a one-off session (no conversation) once it has answered', async () => {
    const oneOff = new ClaudeBinaryAdapter({ authToken: 'sk-ant-oat-test' }, 'claude-test', { runtimeDir, binary: { command: process.execPath, args: [FAKE] } });
    expect(text(await oneOff.call([SYSTEM, { role: 'user', content: 'title this' }], []))).toBe('echo: title this');
    expect(pooledSessionCount()).toBe(0);
    expect(await waitFor(() => runningClaudeProcesses() === 0)).toBe(true);
  });

  it('resumes the app session when the connection value changes', async () => {
    let token = 'sk-ant-oat-first';
    const client = { agntConnection: { getAccessToken: async () => token } };
    const claude = adapter({ client });
    await claude.callStream([SYSTEM, { role: 'user', content: 'one' }], [], null, {});
    token = 'sk-ant-oat-refreshed';
    await claude.callStream([SYSTEM, { role: 'user', content: 'one' }, { role: 'assistant', content: 'echo: one' }, { role: 'user', content: 'two' }], [], null, {});
    expect(spawns().map((s) => Boolean(s.resume))).toEqual([false, true]);
  });

  it('refreshes and retries once when the app reports a 401', async () => {
    let token = 'sk-ant-oat-expired';
    let refreshes = 0;
    const client = {
      agntConnection: {
        getAccessToken: async () => token,
        refreshAccessToken: async () => {
          refreshes += 1;
          token = 'sk-ant-oat-fresh';
          return { success: true, accessToken: token };
        },
      },
    };
    const claude = adapter({ client });
    const step = await claude.callStream([SYSTEM, { role: 'user', content: 'hello after expiry' }], [], null, {});
    expect(text(step)).toBe('echo: hello after expiry');
    expect(refreshes).toBe(1);
    expect(spawns()).toHaveLength(2);
  });

  it('propagates 401 when refresh cannot supply a new token', async () => {
    let refreshes = 0;
    const client = {
      agntConnection: {
        getAccessToken: async () => 'sk-ant-oat-expired',
        refreshAccessToken: async () => {
          refreshes += 1;
          return { success: false, revoked: true, error: 'Refresh failed' };
        },
      },
    };
    const claude = adapter({ client });
    await expect(claude.callStream([SYSTEM, { role: 'user', content: 'still expired' }], [], null, {})).rejects.toMatchObject({ status: 401 });
    expect(refreshes).toBe(1);
  });

  it('resumes the persisted sessionId after pool eviction instead of sending flattened history', async () => {
    const convId = 'conv-claude-evict-resume';
    const firstAdapter = adapter({ conversationId: convId });
    await firstAdapter.callStream([SYSTEM, { role: 'user', content: 'remember claude' }], [], null, {});
    expect(spawns()).toHaveLength(1);

    // Simulate pool eviction / app restart.
    closeAllSessions();
    await waitFor(() => runningClaudeProcesses() === 0, 10_000);

    const secondAdapter = adapter({ conversationId: convId });
    const resumed = await secondAdapter.callStream([
      SYSTEM,
      { role: 'user', content: 'remember claude' },
      { role: 'assistant', content: 'echo: remember claude' },
      { role: 'user', content: 'HISTORY?' },
    ], [], null, {});
    expect(JSON.parse(text(resumed))).toEqual(['remember claude', 'HISTORY?']);
    expect(spawns()).toHaveLength(2);
    expect(spawns()[1].resume).toBeTruthy();
  });

  it('is used when the app is installed, unless the direct connection is chosen', () => {
    const fakeInstall = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-path-'));
    fs.writeFileSync(path.join(fakeInstall, process.platform === 'win32' ? 'claude.exe' : 'claude'), '');
    expect(claudeCodeUsesApp({ PATH: fakeInstall })).toBe(true);
    expect(claudeCodeUsesApp({ PATH: fakeInstall, AGNT_CLAUDE_TRANSPORT: 'api' })).toBe(false);
    expect(claudeCodeUsesApp({ PATH: runtimeDir })).toBe(false);
    expect(codexUsesApp({ PATH: runtimeDir })).toBe(false);
    expect(codexUsesApp({ PATH: runtimeDir, AGNT_CODEX_TRANSPORT: 'app' })).toBe(true);
    fs.rmSync(fakeInstall, { recursive: true, force: true });
  });
});
