/**
 * One long-lived `agy acp` process speaking Agent Client Protocol v1
 * (newline-delimited JSON-RPC 2.0 over stdio). Sessions are multiplexed over it.
 */
import { spawn } from '../../security/toolProcess.js';
import { createInterface } from 'node:readline';
import { resolveAgyBinary, agyAcpArgs, agyWorkspaceDir, sweepAgySessionFiles, scheduleAgySessionSweep } from './agyCli.js';

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

export class AcpError extends Error {
  constructor(message, { code, data, status } = {}) {
    super(message);
    this.name = 'AcpError';
    this.code = code;
    this.data = data;
    if (status) this.status = status;
  }
}

export const AUTH_REQUIRED_CODE = -32000;

export class AcpConnection {
  /**
   * @param {object} [options]
   * @param {() => string|null} [options.resolveBinary]
   * @param {string[]} [options.args]
   * @param {object} [options.env]
   */
  constructor({ resolveBinary = resolveAgyBinary, args = agyAcpArgs(), env = process.env, command = null } = {}) {
    this.resolveBinary = resolveBinary;
    this.command = command;
    this.args = args;
    this.env = env;
    this.child = null;
    this.ready = null;
    this.pending = new Map();
    this.nextId = 1;
    this.sessions = new Map();
    this.initializeResult = null;
    this.exitListener = () => this.child?.kill();
  }

  isInstalled() {
    return Boolean(this.command || this.resolveBinary());
  }

  /** Start the process and run `initialize` once; concurrent callers share the same start. */
  ensureStarted() {
    if (this.ready) return this.ready;
    this.ready = this.#start().catch((error) => {
      this.ready = null;
      throw error;
    });
    return this.ready;
  }

  async #start() {
    const command = this.command || this.resolveBinary();
    if (!command) {
      throw new AcpError('The Antigravity CLI (agy) is not installed on this computer.', { code: 'AGY_NOT_INSTALLED' });
    }
    sweepAgySessionFiles();
    const child = spawn(command, this.args, { cwd: agyWorkspaceDir(), env: this.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;
    process.once('exit', this.exitListener);

    createInterface({ input: child.stdout }).on('line', (line) => this.#onLine(line));
    child.stderr.on('data', () => {});
    child.on('error', (error) => this.#onExit(error));
    child.on('exit', (code, signal) => this.#onExit(new AcpError(`agy exited (code ${code}, signal ${signal})`, { status: 503 })));

    this.initializeResult = await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'agnt', title: 'AGNT', version: '1' },
    });
    return this.initializeResult;
  }

  #onExit(error) {
    if (!this.child) return;
    this.child = null;
    this.ready = null;
    process.removeListener('exit', this.exitListener);
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
    for (const handlers of this.sessions.values()) handlers.onClosed?.(error);
    this.sessions.clear();
  }

  #onLine(line) {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.id !== undefined && message.method === undefined) {
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new AcpError(message.error.message || 'ACP error', { code: message.error.code, data: message.error.data }));
      else waiter.resolve(message.result);
      return;
    }
    if (message.id === undefined) {
      if (message.method === 'session/update') this.sessions.get(message.params?.sessionId)?.onUpdate?.(message.params.update ?? {});
      return;
    }
    this.#answerAgentRequest(message);
  }

  async #answerAgentRequest(message) {
    const handlers = this.sessions.get(message.params?.sessionId);
    let reply;
    try {
      if (message.method === 'session/request_permission' && handlers?.onPermission) {
        reply = { jsonrpc: '2.0', id: message.id, result: await handlers.onPermission(message.params) };
      } else if (message.method === 'session/request_permission') {
        const reject = message.params?.options?.find((option) => option.kind === 'reject_once');
        reply = { jsonrpc: '2.0', id: message.id, result: reject ? { outcome: { outcome: 'selected', optionId: reject.optionId } } : { outcome: { outcome: 'cancelled' } } };
      } else {
        reply = { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `${message.method} is not supported by this client` } };
      }
    } catch (error) {
      reply = { jsonrpc: '2.0', id: message.id, error: { code: -32603, message: String(error?.message || error) } };
    }
    this.child?.stdin.write(JSON.stringify(reply) + '\n');
  }

  request(method, params, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
    if (!this.child) return Promise.reject(new AcpError('agy is not running', { status: 503 }));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
          this.pending.delete(id);
          reject(new AcpError(`${method} timed out after ${timeoutMs} ms`, { status: 504 }));
        }, timeoutMs)
        : null;
      this.pending.set(id, {
        resolve: (value) => { if (timer) clearTimeout(timer); resolve(value); },
        reject: (error) => { if (timer) clearTimeout(timer); reject(error); },
      });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  notify(method, params) {
    this.child?.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  /** @param {{ onUpdate?: Function, onPermission?: Function, onClosed?: Function }} handlers */
  registerSession(sessionId, handlers) {
    this.sessions.set(sessionId, handlers);
  }

  unregisterSession(sessionId) {
    this.sessions.delete(sessionId);
    scheduleAgySessionSweep((id) => this.sessions.has(id));
  }

  /**
   * How this agent accepts system instructions, from its initialize result:
   * 'antigravity-meta' (agy's own _meta field), 'acp' (the standard field), or
   * 'prompt' (neither, so they go in the first prompt).
   */
  systemPromptMode() {
    const capabilities = this.initializeResult?.agentCapabilities || {};
    if (capabilities._meta?.antigravity?.systemPrompt?.append) return 'antigravity-meta';
    if (capabilities.sessionCapabilities?.systemPrompt) return 'acp';
    return 'prompt';
  }

  /** @returns {Promise<void>} resolves once the agy process has exited */
  stop() {
    const child = this.child;
    if (!child) return Promise.resolve();
    const exited = new Promise((resolve) => child.once('exit', () => resolve()));
    child.kill();
    return exited;
  }
}

let sharedConnection = null;

export function getSharedAcpConnection() {
  if (!sharedConnection) sharedConnection = new AcpConnection();
  return sharedConnection;
}

/** Test hook: replace the shared connection. */
export function setSharedAcpConnection(connection) {
  sharedConnection?.stop();
  sharedConnection = connection;
}
