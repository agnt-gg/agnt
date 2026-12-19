// A stand-in for `codex app-server`: the same JSON-RPC requests, server
// requests and notifications, scripted by the text of each turn (see `respond`).
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { randomBytes } from 'node:crypto';

const home = process.env.CODEX_HOME;
const threadsDir = path.join(home, 'fake-threads');
// Like the real app: a process that is shutting down still holds the home's
// state store, and a new process started in that home meanwhile fails.
const closingLock = path.join(home, 'closing.lock');
fs.mkdirSync(threadsDir, { recursive: true });
fs.appendFileSync(path.join(home, '..', '..', 'spawns.log'), `${JSON.stringify({ pid: process.pid, args: process.argv.slice(2).filter((a) => a !== 'app-server'), inheritedAgnt: Boolean(process.env.AGNT_AUTH_TOKEN), home: path.basename(home) })}\n`);

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const notify = (method, params) => send({ method, params });
let nextServerId = 1000;
const serverPending = new Map();
const askClient = (method, params) => new Promise((resolve) => { const id = nextServerId++; serverPending.set(id, resolve); send({ id, method, params }); });

let login = null;
let thread = null;
let turnId = null;
let steering = [];
let interrupted = false;
const saveThread = () => fs.writeFileSync(path.join(threadsDir, `${thread.id}.json`), JSON.stringify(thread));
const usage = (input, cached, output) => ({ last: { inputTokens: input, cachedInputTokens: cached, outputTokens: output, reasoningOutputTokens: 1, totalTokens: input + output }, total: {} });

// The real app's rules for the tools a thread lists; it answers with these messages.
function toolListProblem(tools) {
  const seen = new Set();
  for (const { name } of tools) {
    if (name === 'mcp' || name.startsWith('mcp__')) return `dynamic tool name is reserved: ${name}`;
    if (!/^[a-zA-Z0-9_-]+$/.test(name)) return `dynamic tool name must match ^[a-zA-Z0-9_-]+$ to match Responses API: ${name}`;
    if (seen.has(name)) return `duplicate dynamic tool name: ${name}`;
    seen.add(name);
  }
  return null;
}

function textOut(text) {
  const half = Math.ceil(text.length / 2);
  const itemId = `msg_${randomBytes(4).toString('hex')}`;
  notify('item/agentMessage/delta', { threadId: thread.id, turnId, itemId, delta: text.slice(0, half) });
  notify('item/agentMessage/delta', { threadId: thread.id, turnId, itemId, delta: text.slice(half) });
}

async function toolCalls(calls) {
  notify('thread/tokenUsage/updated', { threadId: thread.id, turnId, tokenUsage: usage(20, 5, 3) });
  const answers = await Promise.all(calls.map((call) => askClient('item/tool/call', {
    threadId: thread.id, turnId, callId: `call-${randomBytes(4).toString('hex')}`, namespace: null, tool: call.tool, arguments: call.arguments,
  })));
  return answers.map((answer) => `${answer.success ? '' : 'ERROR '}${answer.contentItems.map((item) => (item.type === 'inputImage' ? `[image ${item.imageUrl.slice(5, item.imageUrl.indexOf(';'))}]` : item.text)).join('|')}`);
}

function complete(text) {
  if (text) textOut(text);
  notify('thread/tokenUsage/updated', { threadId: thread.id, turnId, tokenUsage: usage(30, 10, 7) });
  notify('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed', error: null } });
}

async function respond(input, model, effort) {
  const text = input.filter((part) => part.type === 'text').map((part) => part.text).join('\n').trim();
  const images = input.filter((part) => part.type === 'image').length;
  thread.history.push(text);
  saveThread();
  const lastLine = text.split('\n').pop();
  let match;
  if (lastLine === 'FAIL429') {
    notify('error', { threadId: thread.id, turnId, willRetry: false, error: { message: 'You have hit your usage limit.', codexErrorInfo: 'usageLimitExceeded' } });
    notify('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'failed', error: { message: 'You have hit your usage limit.', codexErrorInfo: 'usageLimitExceeded' } } });
  } else if (lastLine === 'HANG') {
    await new Promise((resolve) => { const check = setInterval(() => { if (interrupted) { clearInterval(check); resolve(); } }, 20); });
    notify('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'interrupted', error: null } });
  } else if ((match = /^CALL2 (\S+) (\S+)$/.exec(lastLine))) {
    const [a, b] = await toolCalls([{ tool: match[1], arguments: { which: 'a' } }, { tool: match[2], arguments: { which: 'b' } }]);
    complete(`Results: ${a} | ${b}`);
  } else if ((match = /^CALL (\S+)(?: (.+))?$/.exec(lastLine))) {
    textOut('Checking. ');
    const [result] = await toolCalls([{ tool: match[1], arguments: match[2] ? JSON.parse(match[2]) : {} }]);
    complete([`Result: ${result}`, ...steering.map((line) => `User: ${line}`)].join('\n'));
  } else if ((match = /^USE (\S+) (.+)$/.exec(lastLine))) {
    const [result] = await toolCalls([{ tool: 'use_tool', arguments: { name: match[1], arguments: JSON.parse(match[2]) } }]);
    complete(`Result: ${result}`);
  } else if (lastLine === 'REFRESH') {
    const refreshed = await askClient('account/chatgptAuthTokens/refresh', { reason: 'unauthorized' });
    complete(`refreshed: ${refreshed.accessToken}`);
  } else if (lastLine === 'MULTI_USAGE_TOTAL') {
    const step = { inputTokens: 80000, cachedInputTokens: 78000, outputTokens: 200, reasoningOutputTokens: 50, totalTokens: 80200 };
    thread.cumUsage = thread.cumUsage || { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 };
    const nextTotal = {
      inputTokens: thread.cumUsage.inputTokens + step.inputTokens,
      cachedInputTokens: thread.cumUsage.cachedInputTokens + step.cachedInputTokens,
      outputTokens: thread.cumUsage.outputTokens + step.outputTokens,
      reasoningOutputTokens: thread.cumUsage.reasoningOutputTokens + step.reasoningOutputTokens,
      totalTokens: thread.cumUsage.totalTokens + step.totalTokens,
    };
    thread.cumUsage = nextTotal;
    // Emit three duplicate notifications for the same step (mirrors real app-server bursts).
    notify('thread/tokenUsage/updated', { threadId: thread.id, turnId, tokenUsage: { last: step, total: nextTotal } });
    notify('thread/tokenUsage/updated', { threadId: thread.id, turnId, tokenUsage: { last: step, total: nextTotal } });
    notify('thread/tokenUsage/updated', { threadId: thread.id, turnId, tokenUsage: { last: step, total: nextTotal } });
    textOut('ok-total');
    notify('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed', error: null } });
  } else if (lastLine === 'MULTI_USAGE_LAST') {
    // Emit repeated last-only notifications without cumulative total.
    notify('thread/tokenUsage/updated', { threadId: thread.id, turnId, tokenUsage: usage(50000, 48000, 120) });
    notify('thread/tokenUsage/updated', { threadId: thread.id, turnId, tokenUsage: usage(50000, 48000, 120) });
    textOut('ok-last');
    notify('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'completed', error: null } });
  } else if (lastLine === 'SYSTEM?') complete(thread.instructions);
  else if (lastLine === 'HISTORY?') complete(JSON.stringify(thread.history));
  else if (lastLine === 'TOOLS?') complete(JSON.stringify(thread.tools));
  else if (lastLine === 'IMAGES?') complete(`images: ${images}`);
  else if (lastLine === 'MODEL?') complete(`model: ${model} effort: ${effort}`);
  else if (lastLine === 'LOGIN?') complete(`login: ${login.type}`);
  else complete(`echo: ${text}`);
}

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.id !== undefined && !message.method) {
    const resolve = serverPending.get(message.id);
    serverPending.delete(message.id);
    resolve?.(message.result);
    return;
  }
  const { id, method, params } = message;
  const reply = (result) => send({ id, result });
  switch (method) {
    case 'initialize':
      if (fs.existsSync(closingLock)) { send({ id, error: { code: -32603, message: `failed to initialize sqlite state runtime under ${home}` } }); break; }
      reply({ userAgent: 'agnt/fake' });
      break;
    case 'initialized': break;
    case 'account/login/start': login = params; reply({}); break;
    case 'thread/start': {
      const problem = params.baseInstructions === 'REFUSE' ? 'thread refused: REFUSE' : toolListProblem(params.dynamicTools);
      if (problem) { send({ id, error: { code: -32600, message: problem } }); break; }
      thread = { id: `thr-${randomBytes(4).toString('hex')}`, instructions: params.baseInstructions, tools: params.dynamicTools.map((tool) => tool.name), history: [], model: params.model };
      saveThread();
      reply({ thread: { id: thread.id } });
      break;
    }
    case 'thread/resume': {
      const file = path.join(threadsDir, `${params.threadId}.json`);
      if (!fs.existsSync(file)) { send({ id, error: { code: -32600, message: 'no such thread' } }); break; }
      thread = JSON.parse(fs.readFileSync(file, 'utf8'));
      thread.instructions = params.baseInstructions;
      thread.resumed = (thread.resumed || 0) + 1;
      reply({ thread: { id: thread.id } });
      break;
    }
    case 'turn/steer':
      if (params.threadId !== thread.id || params.expectedTurnId !== turnId || params.input[0].text === 'reject steer') {
        send({ id, error: { code: -32602, message: 'Turn not active' } });
        break;
      }
      steering.push(...params.input.map((item) => item.text));
      reply({ turnId });
      break;
    case 'turn/start':
      steering = [];
      turnId = `turn-${randomBytes(4).toString('hex')}`;
      interrupted = false;
      reply({ turn: { id: turnId, status: 'inProgress' } });
      respond(params.input, params.model, params.effort).catch((error) => notify('turn/completed', { threadId: thread.id, turn: { id: turnId, status: 'failed', error: { message: String(error) } } }));
      break;
    case 'turn/interrupt': interrupted = true; reply({}); break;
    default: send({ id, error: { code: -32601, message: `unknown method ${method}` } });
  }
}).on('close', () => {
  fs.writeFileSync(closingLock, String(process.pid));
  setTimeout(() => { fs.rmSync(closingLock, { force: true }); process.exit(0); }, 400);
});
