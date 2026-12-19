/**
 * One running `codex app-server`, driven over its JSON-RPC protocol.
 *
 * Codex runs the model; AGNT's tools are given to the thread as dynamic tools.
 * When the model calls one, Codex sends a request and waits; the request is
 * answered by deliver() once AGNT's agent loop has run the tool. Codex's own
 * shell, file, browser and agent features are switched off, and anything it
 * still asks to do on the computer is declined.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from '../../security/toolProcess.js';
import { baseEnvironment, trackChild, pruneOldFiles } from './appProcess.js';
import { instructionsFor } from './toolset.js';

const DISABLED_FEATURES = ['shell_tool', 'unified_exec', 'apps', 'plugins', 'browser_use', 'browser_use_external', 'computer_use',
  'in_app_browser', 'hooks', 'multi_agent', 'tool_suggest', 'skill_search', 'goals', 'sleep_tool', 'remote_plugin', 'workspace_dependencies'];
// Context Codex would add to each request about its own sandbox, shell, modes,
// apps, skills and plugins. AGNT's system prompt describes AGNT's environment.
const OMITTED_CONTEXT = ['include_permissions_instructions', 'include_environment_context', 'include_collaboration_mode_instructions',
  'include_apps_instructions', 'include_skills_usage_instructions', 'include_plugin_usage_instructions'];
const LAUNCH_ARGS = ['app-server', ...DISABLED_FEATURES.flatMap((feature) => ['--disable', feature]),
  '-c', 'web_search="disabled"', '-c', 'include_apply_patch_tool=false', '-c', 'check_for_update_on_startup=false',
  '-c', 'skills.bundled.enabled=false', ...OMITTED_CONTEXT.flatMap((key) => ['-c', `${key}=false`])];

const CATALOG_FILE = 'agnt-model-catalog.json';

/**
 * Codex's model catalog switches on Codex's own agent tools (list_agents,
 * spawn_agent, ...) and a multi-agent role text for each model, even with its
 * sub-agent feature off. Those tools would answer calls meant for AGNT's tools of
 * the same name. Sessions therefore use a copy of the newest catalog Codex has
 * downloaded (AGNT's Codex home or ~/.codex) without them, when it lists the
 * chosen model; otherwise Codex uses its own catalog.
 */
export function catalogArgs(homeDir, model, { userHome = os.homedir() } = {}) {
  const sources = [path.join(homeDir, 'models_cache.json'), path.join(userHome, '.codex', 'models_cache.json')];
  let newest = null;
  for (const file of sources) {
    let cache;
    try { cache = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    const fetched = Date.parse(cache?.fetched_at);
    if (!Array.isArray(cache?.models) || !Number.isFinite(fetched)) continue;
    if (!newest || fetched > newest.fetched) newest = { cache, fetched };
  }
  if (!newest) return [];
  if (model && !newest.cache.models.some((entry) => entry?.slug === model)) return [];
  const models = newest.cache.models.map((entry) => {
    const messages = entry?.model_messages;
    return {
      ...entry,
      multi_agent_version: null,
      ...(messages?.multi_agent ? { model_messages: { ...messages, multi_agent: { ...messages.multi_agent, role: { root: '', subagent: '' } } } } : {}),
    };
  });
  const target = path.join(homeDir, CATALOG_FILE);
  if (target.includes("'")) return [];
  try { fs.writeFileSync(target, JSON.stringify({ models })); } catch { return []; }
  return ['-c', `model_catalog_json='${target}'`];
}

/**
 * Codex lists every skill it finds in the user's ~/.agents/skills in each request.
 * AGNT supplies its own skills, so those are switched off for AGNT's sessions only
 * (the user's own Codex setup is not touched).
 */
export function hostSkillArgs(home = os.homedir()) {
  const root = path.join(home, '.agents', 'skills');
  let names;
  try { names = fs.readdirSync(root); } catch { return []; }
  const entries = names
    .map((name) => path.join(root, name, 'SKILL.md'))
    .filter((file) => !file.includes("'") && fs.existsSync(file))
    .map((file) => `{path='${file}',enabled=false}`);
  return entries.length ? ['-c', `skills.config=[${entries.join(',')}]`] : [];
}
const REQUEST_TIMEOUT_MS = 60_000;
const STDERR_TAIL = 4_000;
// A session streams for its whole life; this bounds it without cutting a long conversation short.
const SESSION_OUTPUT_LIMIT_BYTES = 1024 * 1024 * 1024;

/** The ChatGPT account id in a connection value, if present. */
export function chatgptAccountId(token) {
  const part = String(token || '').split('.')[1];
  if (!part) return null;
  try {
    const claims = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return claims?.['https://api.openai.com/auth']?.chatgpt_account_id || null;
  } catch {
    return null;
  }
}

export class CodexSession {
  /**
   * @param {object} options
   * @param {{command: string, args: string[]}} options.binary
   * @param {() => Promise<{token: string, accountId?: string|null}>} options.credentials
   * @param {string} options.workDir
   * @param {string} options.homeDir   Codex's settings and thread folder
   * @param {string} [options.model]   the model the session will use (selects the catalog)
   * @param {object} [options.env]
   */
  constructor(options) {
    this.options = options;
    this.threadId = null;
    this.turnId = null;
    this.systemPrompt = null;
    this.sync = null;
    this.events = [];
    this.waiters = [];
    this.pendingRpc = new Map();
    this.toolRequests = new Map();
    this.nextId = 1;
    this.exited = null;
    this.stderr = '';
    this.lastUsed = Date.now();
  }

  async start() {
    const { binary, workDir, homeDir, env } = this.options;
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    pruneOldFiles(path.join(homeDir, 'sessions'));
    this.child = spawn(binary.command, [...binary.args, ...LAUNCH_ARGS, ...hostSkillArgs(), ...catalogArgs(homeDir, this.options.model)], {
      cwd: workDir,
      env: { ...baseEnvironment(env || process.env), CODEX_HOME: homeDir },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      outputLimitBytes: SESSION_OUTPUT_LIMIT_BYTES,
    });
    trackChild(this.child);
    this.child.stdin.on('error', () => {});
    this.child.stderr.on('data', (chunk) => { this.stderr = (this.stderr + chunk).slice(-STDERR_TAIL); });
    readline.createInterface({ input: this.child.stdout }).on('line', (line) => this.receive(line));
    const ended = (detail) => {
      if (this.exited) return;
      this.exited = detail;
      for (const { reject } of this.pendingRpc.values()) reject(Object.assign(new Error('Codex stopped.'), { code: 'exited' }));
      this.pendingRpc.clear();
      this.push({ type: '__exit', ...detail });
    };
    this.child.on('exit', (code, signal) => ended({ code, signal }));
    this.child.on('error', (error) => ended({ code: null, error: error.message }));

    await this.request('initialize', { clientInfo: { name: 'agnt', title: 'AGNT', version: '1.0.0' }, capabilities: { experimentalApi: true } });
    this.notify('initialized', {});
    await this.signIn();
  }

  async signIn() {
    const { token, accountId } = await this.options.credentials();
    if (!token) throw Object.assign(new Error('Codex is not connected.'), { status: 401 });
    if (String(token).startsWith('sk-')) {
      await this.request('account/login/start', { type: 'apiKey', apiKey: token });
      return;
    }
    await this.request('account/login/start', {
      type: 'chatgptAuthTokens', accessToken: token, chatgptAccountId: accountId || chatgptAccountId(token), chatgptPlanType: null,
    });
  }

  receive(line) {
    if (!line.trim()) return;
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.id !== undefined && !message.method) {
      const pending = this.pendingRpc.get(message.id);
      this.pendingRpc.delete(message.id);
      if (!pending) return;
      if (message.error) pending.reject(Object.assign(new Error(message.error.message || 'Codex request failed'), { rpc: message.error }));
      else pending.resolve(message.result);
      return;
    }
    if (message.id !== undefined && message.method) { this.answerServerRequest(message); return; }
    if (message.method) this.push({ type: 'notification', method: message.method, params: message.params || {} });
  }

  answerServerRequest({ id, method, params }) {
    if (method === 'item/tool/call') {
      this.toolRequests.set(params.callId, id);
      this.push({ type: 'tool_call', callId: params.callId, tool: params.tool, namespace: params.namespace || null, arguments: params.arguments || {}, turnId: params.turnId });
      return;
    }
    if (method === 'account/chatgptAuthTokens/refresh') {
      this.options.credentials()
        .then(({ token, accountId }) => this.respond(id, { accessToken: token, chatgptAccountId: accountId || chatgptAccountId(token) }))
        .catch((error) => this.respondError(id, error?.message || 'refresh failed'));
      return;
    }
    if (method === 'item/tool/requestUserInput') { this.respond(id, { answers: {} }); return; }
    if (method === 'mcpServer/elicitation/request') { this.respond(id, { action: 'decline' }); return; }
    if (/requestApproval|ApplyPatchApproval|ExecCommandApproval/i.test(method)) {
      this.respond(id, method === 'item/permissions/requestApproval' ? { decision: 'decline', permissions: {} } : { decision: 'decline' });
      return;
    }
    this.respondError(id, `AGNT does not handle ${method}`);
  }

  write(message) {
    if (!this.exited) this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  respond(id, result) { this.write({ id, result }); }
  respondError(id, message) { this.write({ id, error: { code: -32601, message } }); }
  notify(method, params) { this.write({ method, params }); }

  request(method, params, timeoutMs = REQUEST_TIMEOUT_MS) {
    if (this.exited) return Promise.reject(Object.assign(new Error('Codex stopped.'), { code: 'exited' }));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pendingRpc.delete(id); reject(new Error(`Codex did not answer ${method} in time.`)); }, timeoutMs);
      timer.unref?.();
      this.pendingRpc.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      this.write({ id, method, params });
    });
  }

  async startThread({ model, systemPrompt, tools }) {
    const result = await this.request('thread/start', {
      cwd: this.options.workDir, model, sandbox: 'read-only', approvalPolicy: 'untrusted',
      baseInstructions: instructionsFor(systemPrompt), dynamicTools: tools,
    });
    this.threadId = result.thread.id;
    this.systemPrompt = systemPrompt;
  }

  async resumeThread({ threadId, model, systemPrompt, tools }) {
    await this.request('thread/resume', {
      threadId, cwd: this.options.workDir, model, sandbox: 'read-only', approvalPolicy: 'untrusted',
      baseInstructions: instructionsFor(systemPrompt), dynamicTools: tools,
    });
    this.threadId = threadId;
    this.systemPrompt = systemPrompt;
  }

  async steer(text) {
    const expectedTurnId = this.turnId;
    if (!expectedTurnId || !this.threadId) throw new Error('No active Codex turn.');
    const reply = await this.request('turn/steer', {
      threadId: this.threadId, expectedTurnId, input: [{ type: 'text', text }],
    }, 5_000);
    if (reply?.turnId !== expectedTurnId) throw new Error('Codex did not confirm the active turn.');
  }

  async startTurn(input, { model, effort } = {}) {
    this.lastUsed = Date.now();
    const result = await this.request('turn/start', {
      threadId: this.threadId, input, ...(model ? { model } : {}), ...(effort ? { effort } : {}),
    });
    this.turnId = result.turn.id;
  }

  /** Answers a held tool call; `extra` is more output items (a screenshot). */
  deliver(callId, text, isError = false, extra = []) {
    const rpcId = this.toolRequests.get(callId);
    if (rpcId === undefined) return;
    this.toolRequests.delete(callId);
    this.lastUsed = Date.now();
    this.respond(rpcId, { success: !isError, contentItems: [{ type: 'inputText', text: String(text ?? '') }, ...extra] });
  }

  push(event) {
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve(event); else this.events.push(event);
  }

  /** The next event, `{type:'__timeout'}` after `timeoutMs`, or an AbortError when `signal` aborts. */
  next(signal, timeoutMs = 0) {
    if (this.events.length) return Promise.resolve(this.events.shift());
    if (this.exited) return Promise.resolve({ type: '__exit', ...this.exited });
    return new Promise((resolve, reject) => {
      let timer = null;
      const waiter = {
        resolve: (event) => { if (timer) clearTimeout(timer); resolve(event); },
        reject: (error) => { if (timer) clearTimeout(timer); reject(error); },
      };
      const drop = () => { this.waiters = this.waiters.filter((w) => w !== waiter); };
      this.waiters.push(waiter);
      if (timeoutMs > 0) timer = setTimeout(() => { drop(); resolve({ type: '__timeout' }); }, timeoutMs);
      if (signal) {
        if (signal.aborted) { drop(); waiter.reject(abortError()); return; }
        signal.addEventListener('abort', () => { drop(); waiter.reject(abortError()); }, { once: true });
      }
    });
  }

  async interrupt() {
    if (!this.threadId || !this.turnId || this.exited) return;
    await this.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }, 5_000).catch(() => {});
  }

  get alive() { return Boolean(this.child) && !this.exited; }

  close() {
    if (!this.child || this.exited) return;
    try { this.child.stdin.end(); } catch { /* already closed */ }
    const child = this.child;
    setTimeout(() => { if (!this.exited) { try { child.kill(); } catch { /* gone */ } } }, 2_000).unref();
  }

  /** Closes and resolves once the process has exited (killed after `timeoutMs`). */
  async closeAndWait(timeoutMs = 5_000) {
    if (!this.child || this.exited) return;
    const exited = new Promise((resolve) => this.child.once('exit', resolve));
    try { this.child.stdin.end(); } catch { /* already closed */ }
    const timer = setTimeout(() => { if (!this.exited) { try { this.child.kill(); } catch { /* gone */ } } }, timeoutMs);
    await exited;
    clearTimeout(timer);
  }

  kill() {
    if (this.child && !this.exited) { try { this.child.kill(); } catch { /* gone */ } }
  }
}

function abortError() {
  const error = new Error('The request was cancelled.');
  error.name = 'AbortError';
  return error;
}
