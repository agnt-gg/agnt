// A stand-in for the Claude Code app in stream-json mode: the same events on
// stdout, and tool calls made to the --mcp-config server with their tool_use
// id in _meta. Scripted by the text of each user message (see `respond`).
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const argv = process.argv.slice(2);
const flag = (name) => { const index = argv.indexOf(name); return index === -1 ? null : argv[index + 1]; };
const configDir = process.env.CLAUDE_CONFIG_DIR;
const resumeId = flag('--resume');
const sessionId = resumeId || `fake-${randomBytes(6).toString('hex')}`;
const systemPrompt = fs.readFileSync(flag('--system-prompt-file'), 'utf8');
const mcpUrl = JSON.parse(fs.readFileSync(flag('--mcp-config'), 'utf8')).mcpServers.agnt.url;
const sessionFile = path.join(configDir, 'fake-sessions', `${sessionId}.json`);
fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
const history = resumeId && fs.existsSync(sessionFile) ? JSON.parse(fs.readFileSync(sessionFile, 'utf8')) : [];
fs.appendFileSync(path.join(configDir, 'spawns.log'), `${JSON.stringify({
  pid: process.pid, resume: resumeId, model: flag('--model'), effort: flag('--effort'),
  token: process.env.CLAUDE_CODE_OAUTH_TOKEN ? 'oauth' : process.env.ANTHROPIC_API_KEY ? 'api' : 'none',
  inheritedAgnt: Boolean(process.env.AGNT_AUTH_TOKEN),
})}\n`);

const emit = (event) => process.stdout.write(`${JSON.stringify({ ...event, session_id: sessionId })}\n`);
const stream = (event) => emit({ type: 'stream_event', event, parent_tool_use_id: null });
const usage = { input_tokens: 11, output_tokens: 7, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 };

const mcp = new Client({ name: 'fake-claude', version: '1.0.0' });
await mcp.connect(new StreamableHTTPClientTransport(new URL(mcpUrl)));
const { tools } = await mcp.listTools();
emit({ type: 'system', subtype: 'init', model: flag('--model'), tools: tools.map((tool) => `mcp__agnt__${tool.name}`) });

function textStep(text) {
  stream({ type: 'message_start', message: { usage: { input_tokens: usage.input_tokens, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 } } });
  stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  const half = Math.ceil(text.length / 2);
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(0, half) } });
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(half) } });
  stream({ type: 'content_block_stop', index: 0 });
  stream({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: usage.output_tokens } });
  stream({ type: 'message_stop' });
  emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
}

async function toolStep(uses) {
  stream({ type: 'message_start', message: { usage: { input_tokens: usage.input_tokens } } });
  uses.forEach((use, index) => {
    use.id = `toolu_${randomBytes(8).toString('hex')}`;
    const json = JSON.stringify(use.input);
    stream({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: use.id, name: `mcp__agnt__${use.name}`, input: {} } });
    stream({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: json.slice(0, 3) } });
    stream({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: json.slice(3) } });
    stream({ type: 'content_block_stop', index });
  });
  stream({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } });
  stream({ type: 'message_stop' });
  emit({ type: 'assistant', message: { role: 'assistant', content: uses.map((use) => ({ type: 'tool_use', id: use.id, name: `mcp__agnt__${use.name}`, input: use.input })) } });
  const results = await Promise.all(uses.map((use) => mcp.callTool({ name: use.name, arguments: use.input, _meta: { 'claudecode/toolUseId': use.id } }, undefined, { timeout: 600_000 })));
  emit({ type: 'user', message: { role: 'user', content: results.map((result, index) => ({ type: 'tool_result', tool_use_id: uses[index].id, content: result.content })) } });
  return results.map((result) => `${result.isError ? 'ERROR ' : ''}${result.content.map((part) => (part.type === 'image' ? `[image ${part.mimeType}]` : part.text)).join('|')}`);
}

const finish = (text) => { textStep(text); emit({ type: 'result', subtype: 'success', is_error: false, result: text, usage }); };

async function respond(content) {
  const blocks = Array.isArray(content) ? content : [{ type: 'text', text: String(content) }];
  const text = blocks.filter((block) => block.type === 'text').map((block) => block.text).join('\n').trim();
  const images = blocks.filter((block) => block.type === 'image').length;
  history.push(text);
  fs.writeFileSync(sessionFile, JSON.stringify(history));
  const lastLine = text.split('\n').pop();
  let match;
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN === 'sk-ant-oat-expired') {
    const message = 'Failed to authenticate. API Error: 401 OAuth access token has expired.';
    emit({ type: 'assistant', error: 'authentication_failed', message: { role: 'assistant', content: [{ type: 'text', text: message }] } });
    emit({ type: 'result', subtype: 'success', is_error: true, result: message });
  } else if (flag('--model') === 'claude-too-new') {
    const message = `API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Claude Code 2.1.126 does not support this model; version 2.1.280 or newer is required.","details":{"error_code":"claude_code_version_too_old"}}}`;
    emit({ type: 'assistant', error: 'invalid_request', message: { role: 'assistant', content: [{ type: 'text', text: message }] } });
    emit({ type: 'result', subtype: 'success', is_error: true, result: message });
  } else if (lastLine.startsWith('FAIL429')) {
    emit({ type: 'assistant', error: 'rate_limit', message: { role: 'assistant', content: [{ type: 'text', text: 'API Error: 429 rate limited' }] } });
    emit({ type: 'result', subtype: 'success', is_error: true, result: 'API Error: 429 {"type":"rate_limit_error"}' });
  } else if (lastLine.startsWith('HANG')) {
    // never answers
  } else if ((match = /^CALL2 (\S+) (\S+)$/.exec(lastLine))) {
    const [a, b] = await toolStep([{ name: match[1], input: { which: 'a' } }, { name: match[2], input: { which: 'b' } }]);
    finish(`Results: ${a} | ${b}`);
  } else if ((match = /^CALL (\S+)(?: (.+))?$/.exec(lastLine))) {
    const [result] = await toolStep([{ name: match[1], input: match[2] ? JSON.parse(match[2]) : {} }]);
    finish(`Result: ${result}`);
  } else if ((match = /^USE (\S+) (.+)$/.exec(lastLine))) {
    const [result] = await toolStep([{ name: 'use_tool', input: { name: match[1], arguments: JSON.parse(match[2]) } }]);
    finish(`Result: ${result}`);
  } else if (lastLine === 'SYSTEM?') finish(systemPrompt);
  else if (lastLine === 'HISTORY?') finish(JSON.stringify(history));
  else if (lastLine === 'IMAGES?') finish(`images: ${images}`);
  else finish(`echo: ${text}`);
}

let queue = Promise.resolve();
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  queue = queue.then(() => respond(message.message.content)).catch((error) => {
    emit({ type: 'result', subtype: 'error_during_execution', is_error: true, result: String(error?.message || error) });
  });
}).on('close', () => { queue.then(() => process.exit(0)); });
