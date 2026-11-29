/**
 * MCP stdio server started by agy for one AGNT model turn. It serves that
 * turn's tools and forwards every call to AGNT through the loopback hub.
 *
 * Usage: node toolRelayProcess.js --port <port> --key <key>
 */
import net from 'node:net';
import { createInterface } from 'node:readline';

function argValue(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? null : process.argv[index + 1];
}

const port = Number(argValue('--port'));
const key = argValue('--key');
if (!port || !key) {
  process.stderr.write('toolRelayProcess: --port and --key are required\n');
  process.exit(2);
}

const toAgent = (message) => process.stdout.write(JSON.stringify(message) + '\n');
const waiting = new Map();
const queuedUntilReady = [];
let nextFrameId = 1;
let ready = false;

const hub = net.connect({ host: '127.0.0.1', port });
const toHub = (frame) => hub.write(JSON.stringify(frame) + '\n');
hub.on('connect', () => toHub({ type: 'hello', key }));
hub.on('error', () => process.exit(1));
hub.on('close', () => process.exit(0));

const hubLines = createInterface({ input: hub });
hubLines.on('error', () => {});
hubLines.on('line', (line) => {
  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    return;
  }
  if (frame.type === 'hello_ok') {
    ready = true;
    for (const message of queuedUntilReady.splice(0)) handleAgentMessage(message);
  } else if (frame.type === 'tools_changed') {
    toAgent({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
  } else if (frame.type === 'list_result' || frame.type === 'call_result') {
    const resolve = waiting.get(frame.id);
    waiting.delete(frame.id);
    resolve?.(frame);
  }
});

function askHub(frame) {
  const id = nextFrameId++;
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    toHub({ ...frame, id });
  });
}

async function handleAgentMessage(message) {
  const { id, method, params = {} } = message;
  if (id === undefined) return;
  if (method === 'initialize') {
    toAgent({ jsonrpc: '2.0', id, result: { protocolVersion: params.protocolVersion || '2025-06-18', capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'agnt', version: '1' } } });
  } else if (method === 'tools/list') {
    const frame = await askHub({ type: 'list' });
    toAgent({ jsonrpc: '2.0', id, result: { tools: frame.tools ?? [] } });
  } else if (method === 'tools/call') {
    const frame = await askHub({ type: 'call', name: params.name, arguments: params.arguments ?? {} });
    const images = (frame.images || []).map(({ data, mimeType }) => ({ type: 'image', data, mimeType }));
    toAgent({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: frame.text ?? '' }, ...images], isError: Boolean(frame.isError) } });
  } else if (method === 'ping') {
    toAgent({ jsonrpc: '2.0', id, result: {} });
  } else {
    toAgent({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (ready) handleAgentMessage(message);
  else queuedUntilReady.push(message);
});
process.stdin.on('end', () => process.exit(0));
