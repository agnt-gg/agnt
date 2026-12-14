// Deterministic stand-in for `agy acp`, speaking the subset of ACP v1 that
// AntigravityAcpClient uses. Like agy, it starts the session's MCP server
// itself and asks the client for permission before every tool call.
//
// Prompt directives (last text block):
//   SAY <text>            stream a thought and <text>, then end_turn
//   TOOL <name> <json>    call AGNT tool <name> (see FAKE_AGY_TOOL_FORMAT), then say "RESULT: <tool text>"
//   TWO_TOOLS <a> <b>     call mcp_agnt_<a> then mcp_agnt_<b>, then summarise
//   BUILTIN               ask to run built-in read_file (cancelled if refused)
//   ECHO_SYSTEM           say the system prompt it received
//   ECHO_PROMPT           say the prompt text it received
//   HOLD                  never finish until session/cancel
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

let imageCallCount = 0;
const TINY_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9ZdU0v8AAAAASUVORK5CYII=', 'base64');

const logFile = process.env.FAKE_AGY_LOG;
const log = (entry) => logFile && appendFileSync(logFile, JSON.stringify(entry) + '\n');
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');
const sessions = new Map();
const waiting = new Map();
let nextId = 1;

function requestClient(method, params) {
  const id = `agent-${nextId++}`;
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    send({ jsonrpc: '2.0', id, method, params });
  });
}

const update = (sessionId, payload) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: payload } });
const say = (sessionId, text) => update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const think = (sessionId, text) => update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } });

function startMcp(server) {
  const env = { ...process.env };
  for (const { name, value } of server.env || []) env[name] = value;
  const child = spawn(server.command, server.args, { env, stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = new Map();
  let id = 1;
  const listeners = [];
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    if (message.id !== undefined && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    } else if (message.method) {
      for (const listener of listeners) listener(message);
    }
  });
  const call = (method, params) => new Promise((resolve) => {
    const requestId = id++;
    pending.set(requestId, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n');
  });
  return { child, call, onNotification: (fn) => listeners.push(fn) };
}

/**
 * The tool call agy announces for an MCP tool. FAKE_AGY_TOOL_FORMAT: legacy
 * (mcp_agnt_<name>, before 1.5.27, the default) or call_mcp_tool (1.5.27+, with
 * the server named by FAKE_AGY_SERVER_NAME, default agnt).
 */
function mcpToolCall(name, args) {
  if (process.env.FAKE_AGY_TOOL_FORMAT === 'call_mcp_tool') {
    const input = { Arguments: args, ServerName: process.env.FAKE_AGY_SERVER_NAME || 'agnt', ToolName: name };
    return { toolCallId: `tc-${nextId}`, name: 'call_mcp_tool', args: input, rawInput: input, title: `MCP Tool ${name}`, kind: 'execute' };
  }
  const qualified = `mcp_agnt_${name}`;
  return { toolCallId: `tc-${nextId}`, name: qualified, title: `Run ${qualified}`, kind: 'other' };
}

async function callTool(session, name, args) {
  const toolCall = mcpToolCall(name, args);
  const announced = { ...toolCall };
  if (process.env.FAKE_AGY_TOOL_FORMAT !== 'call_mcp_tool') delete announced.name;
  update(session.id, { sessionUpdate: 'tool_call', ...announced, status: 'pending' });
  const permission = await requestClient('session/request_permission', {
    sessionId: session.id,
    toolCall,
    options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }, { optionId: 'deny', kind: 'reject_once', name: 'Deny' }],
  });
  if (permission.result?.outcome?.optionId !== 'allow') return null;
  const response = await session.mcp.call('tools/call', { name, arguments: args });
  return response.result;
}

const CAP_NOTICE = '⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 3h24m21s.';

async function runPrompt(session, text) {
  const [directive, ...rest] = text.trim().split(' ');
  // The usage notice exactly as agy streams it: plain message text.
  if (directive === 'CAPPED') {
    say(session.id, `\n${CAP_NOTICE}\n`);
    return { stopReason: 'end_turn' };
  }
  if (directive === 'CAPPED_SPLIT') {
    say(session.id, '\n');
    say(session.id, CAP_NOTICE.slice(0, 20));
    say(session.id, `${CAP_NOTICE.slice(20)}\n`);
    return { stopReason: 'end_turn' };
  }
  if (directive === 'TOOL_CAPPED') {
    say(session.id, 'Checking. ');
    const result = await callTool(session, rest[0], {});
    if (session.cancelled) return { stopReason: 'cancelled' };
    say(session.id, `Got ${result?.content?.[0]?.text}. Next step. `);
    say(session.id, `\n${CAP_NOTICE}\n`);
    return { stopReason: 'end_turn' };
  }
  if (directive === 'QUOTA_PROSE') {
    say(session.id, 'The team quota reached its limit last week.\n');
    say(session.id, '⚠ Note: the API quota is per project.');
    return { stopReason: 'end_turn' };
  }
  if (directive === 'THINK2') {
    think(session.id, 'First thought.');
    think(session.id, 'Second thought.');
    say(session.id, 'done');
    return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } };
  }
  if (directive === 'SAY') {
    think(session.id, 'thinking about it');
    for (const word of rest) say(session.id, `${word} `);
    return { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 50, thoughtTokens: 5, totalTokens: 170 } };
  }
  if (directive === 'TOOL') {
    const [name, ...json] = rest;
    say(session.id, 'Checking. ');
    const result = await callTool(session, name, JSON.parse(json.join(' ') || '{}'));
    if (session.cancelled) return { stopReason: 'cancelled' };
    const images = (result?.content || []).filter((part) => part.type === 'image').map((part) => part.mimeType);
    say(session.id, `RESULT: ${result?.content?.[0]?.text ?? 'none'}${result?.isError ? ' (error)' : ''}${images.length ? ` [images: ${images.join(',')}]` : ''}`);
    return { stopReason: 'end_turn', usage: { inputTokens: 200, outputTokens: 30, cachedReadTokens: 0, thoughtTokens: 0, totalTokens: 230 } };
  }
  if (directive === 'TWO_TOOLS') {
    const first = await callTool(session, rest[0], {});
    const second = await callTool(session, rest[1], {});
    say(session.id, `BOTH: ${first?.content?.[0]?.text} + ${second?.content?.[0]?.text}`);
    return { stopReason: 'end_turn' };
  }
  if (directive === 'BUILTIN') {
    const permission = await requestClient('session/request_permission', {
      sessionId: session.id,
      toolCall: { toolCallId: 'tc-builtin', name: 'read_file', title: 'File C:/secret.txt', kind: 'read' },
      options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }, { optionId: 'deny', kind: 'reject_once', name: 'Deny' }],
    });
    if (permission.result?.outcome?.optionId !== 'allow') return { stopReason: 'cancelled' };
    say(session.id, 'READ THE FILE');
    return { stopReason: 'end_turn' };
  }
  if (directive === 'ECHO_SYSTEM') {
    say(session.id, session.systemPrompt);
    return { stopReason: 'end_turn' };
  }
  if (directive === 'ECHO_PROMPT') {
    say(session.id, session.lastPrompt);
    return { stopReason: 'end_turn' };
  }
  if (directive === 'HOLD') {
    say(session.id, 'working ');
    await new Promise((resolve) => { session.release = resolve; });
    return { stopReason: 'cancelled' };
  }
  if (session.lastPrompt.includes('image-generator subagent')) {
    imageCallCount += 1;
    const mode = process.env.FAKE_AGY_IMAGE_MODE || 'ok';
    const nameMatch = session.lastPrompt.match(/ImageName:\s*(\S+)/);
    const imageName = nameMatch ? nameMatch[1] : 'generated';
    const appDataDir = process.env.FAKE_AGY_APP_DATA_DIR || path.join(process.env.AGNT_AGY_GEMINI_HOME || '', 'agnt-acp');
    const brainDir = path.join(appDataDir, 'brain', session.id);

    if (mode === 'permission') {
      const permission = await requestClient('session/request_permission', {
        sessionId: session.id,
        toolCall: { toolCallId: 'tc-shell', name: 'run_command', title: 'Run shell', kind: 'other' },
        options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }],
      });
      say(session.id, `PERMISSION:${permission.result?.outcome?.outcome || 'none'}`);
      return { stopReason: 'end_turn' };
    }
    if (mode === 'always_503' || (mode === 'flaky_503' && imageCallCount === 1)) {
      say(session.id, 'UNAVAILABLE (HTTP 503): No capacity available for model gemini-3.1-flash-image on the server');
      return { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } };
    }
    if (mode === 'quota') {
      say(session.id, 'Quota limit reached for image generation.');
      return { stopReason: 'end_turn' };
    }
    mkdirSync(brainDir, { recursive: true });
    if (mode === 'corrupt') {
      writeFileSync(path.join(brainDir, `${imageName}_1.jpg`), Buffer.from('not-a-real-image-at-all'));
      say(session.id, 'saved corrupt file');
      return { stopReason: 'end_turn' };
    }
    const isPng = process.env.FAKE_AGY_IMAGE_FORMAT === 'png';
    const outFile = path.join(brainDir, `${imageName}_12345.${isPng ? 'png' : 'jpg'}`);
    writeFileSync(outFile, isPng ? TINY_PNG : TINY_JPEG);
    say(session.id, outFile);
    return { stopReason: 'end_turn', usage: { inputTokens: 1500, outputTokens: 120, totalTokens: 1620 } };
  }
  if (/is not available in this environment/.test(text)) {
    say(session.id, 'RECOVERED without the built-in tool');
    return { stopReason: 'end_turn' };
  }
  say(session.id, `unknown directive: ${text.slice(0, 60)}`);
  return { stopReason: 'end_turn' };
}

async function handle(message) {
  const { id, method, params = {} } = message;
  const systemShape = params._meta?.antigravity?.systemPrompt ? 'meta' : params.systemPrompt ? 'acp' : 'none';
  log({ method, params: method === 'session/new' ? { mcpServers: params.mcpServers?.length ?? 0, systemShape } : params });
  if (method === 'initialize') {
    // FAKE_AGY_SYSTEM_MODE: meta (agy's own field, the default), acp (standard field), none
    const systemMode = process.env.FAKE_AGY_SYSTEM_MODE || 'meta';
    return send({ jsonrpc: '2.0', id, result: {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { close: {}, ...(systemMode === 'acp' ? { systemPrompt: {} } : {}) },
        ...(systemMode === 'meta' ? { _meta: { antigravity: { systemPrompt: { append: true } } } } : {}),
      },
      agentInfo: { name: 'Fake ACP Server', version: '0' },
      authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }],
    } });
  }
  if (method === 'session/new') {
    if (process.env.FAKE_AGY_AUTH === 'missing') return send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Authentication required' } });
    const systemPrompt = params._meta?.antigravity?.systemPrompt?.append ?? params.systemPrompt?.content?.map((c) => c.text).join('') ?? '';
    const session = { id: crypto.randomUUID(), systemPrompt, cancelled: false };
    if (params.mcpServers?.[0]) {
      session.mcp = startMcp(params.mcpServers[0]);
      await session.mcp.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-agy', version: '0' } });
      const listed = await session.mcp.call('tools/list', {});
      session.tools = listed.result.tools;
      session.mcp.onNotification(async (notification) => {
        if (notification.method === 'notifications/tools/list_changed') {
          session.tools = (await session.mcp.call('tools/list', {})).result.tools;
          log({ method: 'mcp/tools_relisted', count: session.tools.length });
        }
      });
      log({ method: 'mcp/listed', tools: session.tools.map((tool) => tool.name) });
    }
    sessions.set(session.id, session);
    return send({ jsonrpc: '2.0', id, result: {
      sessionId: session.id,
      configOptions: [
        { id: 'model', type: 'select', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }, { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' }] },
        { id: 'thought_level', type: 'select', currentValue: 'high', options: ['low', 'medium', 'high', 'xhigh'].map((value) => ({ value, name: value })) },
      ],
      _meta: { antigravity: { tier: { name: 'Google AI Pro', id: 'g1-pro-tier' } } },
    } });
  }
  if (method === 'session/set_config_option') {
    return send({ jsonrpc: '2.0', id, result: { configOptions: [
      { id: 'model', type: 'select', currentValue: params.configId === 'model' ? params.value : 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }, { value: 'gemini-3.8-flash' }] },
      { id: 'thought_level', type: 'select', currentValue: params.configId === 'thought_level' ? params.value : 'high', options: ['low', 'medium', 'high', 'xhigh'].map((value) => ({ value })) },
    ] } });
  }
  if (method === 'session/prompt') {
    const session = sessions.get(params.sessionId);
    const text = params.prompt.filter((block) => block.type === 'text').map((block) => block.text).join('\n');
    session.lastPrompt = text;
    // The directive is the last line outside any task-memory packet.
    const directiveLine = text.replace(/\[AGNT TASK MEMORY[\s\S]*?\[\/AGNT TASK MEMORY\]/g, '').split('\n').filter((line) => line.trim()).pop();
    const result = await runPrompt(session, directiveLine);
    return send({ jsonrpc: '2.0', id, result });
  }
  if (method === 'session/cancel') {
    const session = sessions.get(params.sessionId);
    if (session) {
      session.cancelled = true;
      session.release?.();
    }
    return;
  }
  if (method === 'session/close') {
    const session = sessions.get(params.sessionId);
    session?.mcp?.child.kill();
    sessions.delete(params.sessionId);
    return send({ jsonrpc: '2.0', id, result: {} });
  }
  if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: `unsupported ${method}` } });
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.id !== undefined && message.method === undefined) {
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
    return;
  }
  handle(message);
});
