/**
 * One running Claude Code process, driven over stream-json.
 *
 * Claude Code runs the model; AGNT's tools reach it through the tool server
 * (toolBridge.js) under the server name `agnt`. When the model calls a tool,
 * the call is held here until deliver() supplies AGNT's result.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from '../../security/toolProcess.js';
import { registerToolSession } from './toolBridge.js';
import { baseEnvironment, trackChild, runningAppProcesses, pruneOldFiles } from './appProcess.js';
import { instructionsFor } from './toolset.js';

export const TOOL_PREFIX = 'mcp__agnt__';
const TOOL_USE_ID_META = 'claudecode/toolUseId';
const MAX_RESULT_CHARS = 1_000_000;
const TOOL_TIMEOUT_MS = 6 * 60 * 60 * 1000;
const STDERR_TAIL = 4_000;
// A session streams for its whole life; this bounds it without cutting a long conversation short.
const SESSION_OUTPUT_LIMIT_BYTES = 1024 * 1024 * 1024;

/** Builds the environment for the Claude Code process. */
export function sessionEnvironment({ token, configDir, base = process.env, extra = {} }) {
  const env = baseEnvironment(base);
  Object.assign(env, {
    CLAUDE_CONFIG_DIR: configDir,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    MCP_TOOL_TIMEOUT: String(TOOL_TIMEOUT_MS),
    MCP_TIMEOUT: '30000',
  });
  if (token) env[String(token).startsWith('sk-ant-api') ? 'ANTHROPIC_API_KEY' : 'CLAUDE_CODE_OAUTH_TOKEN'] = token;
  return { ...env, ...extra };
}

export class ClaudeSession {
  /**
   * @param {object} options
   * @param {{command: string, args: string[]}} options.binary
   * @param {string} options.model
   * @param {string} options.systemPrompt
   * @param {string} options.token
   * @param {string} options.workDir      the process's working directory
   * @param {string} options.configDir    Claude Code's settings and session folder
   * @param {string} [options.effort]
   * @param {string} [options.resumeId]   continue this Claude Code session
   * @param {object} [options.env]        base environment (tests)
   */
  constructor(options) {
    this.options = options;
    this.model = options.model;
    this.systemPrompt = options.systemPrompt;
    this.token = options.token;
    this.effort = options.effort || null;
    this.sessionId = options.resumeId || null;
    this.toolset = { tools: [], fingerprint: '' };
    this.sync = null;
    this.events = [];
    this.waiters = [];
    this.parked = new Map();
    this.delivered = new Map();
    this.unclaimed = [];
    this.exited = null;
    this.stderr = '';
    this.lastUsed = Date.now();
  }

  setToolset(toolset) { this.toolset = toolset; }

  listTools() {
    return this.toolset.tools.map(({ alias, description, inputSchema }) => ({
      name: alias,
      description,
      inputSchema,
      _meta: { 'anthropic/maxResultSizeChars': MAX_RESULT_CHARS },
    }));
  }

  /** Called by the tool server; resolves when deliver() supplies the result. */
  callTool(name, args, meta) {
    let id = meta?.[TOOL_USE_ID_META];
    if (!id) {
      const index = this.unclaimed.findIndex((call) => call.alias === name);
      if (index !== -1) id = this.unclaimed.splice(index, 1)[0].id;
    }
    if (!id) return Promise.resolve({ isError: true, content: [{ type: 'text', text: `AGNT did not expect a call to ${name}.` }] });
    if (this.delivered.has(id)) {
      const result = this.delivered.get(id);
      this.delivered.delete(id);
      return Promise.resolve(result);
    }
    return new Promise((resolve) => this.parked.set(id, resolve));
  }

  /** Tool calls the model just made, kept for clients that do not send their id. */
  expectCalls(calls) { this.unclaimed.push(...calls); }

  /** Answers a held tool call; `extra` is more MCP content (a screenshot). */
  deliver(id, text, isError = false, extra = []) {
    const result = { isError, content: [{ type: 'text', text: String(text ?? '') }, ...extra] };
    this.unclaimed = this.unclaimed.filter((call) => call.id !== id);
    const resolve = this.parked.get(id);
    if (resolve) { this.parked.delete(id); resolve(result); } else this.delivered.set(id, result);
  }

  async start() {
    const { binary, workDir, configDir, env } = this.options;
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(configDir, { recursive: true });
    pruneOldFiles(path.join(configDir, 'projects'));
    this.registration = await registerToolSession(this);
    this.filesDir = fs.mkdtempSync(path.join(configDir, 'run-'));
    const systemPromptFile = path.join(this.filesDir, 'system-prompt.txt');
    const mcpConfigFile = path.join(this.filesDir, 'mcp.json');
    fs.writeFileSync(systemPromptFile, instructionsFor(this.systemPrompt));
    fs.writeFileSync(mcpConfigFile, JSON.stringify({ mcpServers: { agnt: { type: 'http', url: this.registration.url } } }));

    const args = [
      ...binary.args,
      '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--mcp-config', mcpConfigFile, '--strict-mcp-config', '--tools', '', '--allowedTools', 'mcp__agnt',
      '--system-prompt-file', systemPromptFile, '--model', this.model,
      ...(this.effort ? ['--effort', this.effort] : []),
      ...(this.sessionId ? ['--resume', this.sessionId] : []),
    ];
    this.child = spawn(binary.command, args, {
      cwd: workDir,
      env: sessionEnvironment({ token: this.token, configDir, base: env || process.env }),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      outputLimitBytes: SESSION_OUTPUT_LIMIT_BYTES,
    });
    trackChild(this.child);
    this.child.stdin.on('error', () => {});
    this.child.stderr.on('data', (chunk) => { this.stderr = (this.stderr + chunk).slice(-STDERR_TAIL); });
    readline.createInterface({ input: this.child.stdout }).on('line', (line) => {
      if (!line.trim()) return;
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (event.type === 'system' && event.subtype === 'init' && event.session_id) this.sessionId = event.session_id;
      this.push(event);
    });
    this.child.on('exit', (code, signal) => {
      this.exited = { code, signal };
      this.push({ type: '__exit', code, signal });
      this.cleanup();
    });
    this.child.on('error', (error) => {
      this.exited = { code: null, error: error.message };
      this.push({ type: '__exit', code: null, error: error.message });
      this.cleanup();
    });
  }

  push(event) {
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve(event); else this.events.push(event);
  }

  /** The next event; rejects with an AbortError when `signal` aborts. */
  next(signal) {
    if (this.events.length) return Promise.resolve(this.events.shift());
    if (this.exited) return Promise.resolve({ type: '__exit', ...this.exited });
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject };
      this.waiters.push(waiter);
      if (signal) {
        if (signal.aborted) { this.waiters = this.waiters.filter((w) => w !== waiter); reject(abortError()); return; }
        signal.addEventListener('abort', () => {
          this.waiters = this.waiters.filter((w) => w !== waiter);
          reject(abortError());
        }, { once: true });
      }
    });
  }

  /** Sends one user message (Anthropic content blocks). */
  send(content) {
    this.lastUsed = Date.now();
    this.child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`);
  }

  get alive() { return Boolean(this.child) && !this.exited; }

  cleanup() {
    this.registration?.unregister();
    for (const resolve of this.parked.values()) resolve({ isError: true, content: [{ type: 'text', text: 'The session ended.' }] });
    this.parked.clear();
    if (this.filesDir) fs.rm(this.filesDir, { recursive: true, force: true }, () => {});
  }

  close() {
    if (!this.child || this.exited) { this.cleanup(); return; }
    try { this.child.stdin.end(); } catch { /* already closed */ }
    const child = this.child;
    setTimeout(() => { if (!this.exited) { try { child.kill(); } catch { /* gone */ } } }, 2_000).unref();
  }

  /** Closes and resolves once the process has exited, so a resume reads a complete session. */
  async closeAndWait(timeoutMs = 5_000) {
    if (!this.child || this.exited) { this.cleanup(); return; }
    const exited = new Promise((resolve) => this.child.once('exit', resolve));
    try { this.child.stdin.end(); } catch { /* already closed */ }
    const timer = setTimeout(() => { if (!this.exited) { try { this.child.kill(); } catch { /* gone */ } } }, timeoutMs);
    await exited;
    clearTimeout(timer);
  }

  kill() {
    if (this.child && !this.exited) { try { this.child.kill(); } catch { /* gone */ } }
    this.cleanup();
  }
}

function abortError() {
  const error = new Error('The request was cancelled.');
  error.name = 'AbortError';
  return error;
}

export const runningClaudeProcesses = runningAppProcesses;
