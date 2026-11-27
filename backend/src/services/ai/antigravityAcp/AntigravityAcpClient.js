/**
 * OpenAI chat-completions client backed by Google's Antigravity CLI over ACP.
 *
 * Each model turn is one `agy acp` session. AGNT's tools are served to the
 * session by a relay MCP server; when the model calls one, the call is held,
 * returned to AGNT as an ordinary `tool_calls` response, and resumed with the
 * tool's result on AGNT's next request. AGNT therefore keeps running every
 * tool itself, exactly as it does for any other provider.
 */
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { getSharedAcpConnection, AcpError, AUTH_REQUIRED_CODE } from './acpConnection.js';
import { getSharedToolRelayHub } from './toolRelayHub.js';
import { agyWorkspaceDir, removeAgySessionFiles } from './agyCli.js';
import {
  splitSystemMessages,
  trailingToolResults,
  toMcpTools,
  buildSystemPrompt,
  renderPrompt,
  renderFollowing,
  imageBlocksOf,
  toOpenAiUsage,
  resolveModelSelection,
  RELAY_SERVER_NAME,
  RELAY_TOOL_PREFIX,
} from './transcript.js';
import { planToolList, routeRelayCall } from './toolBudget.js';
import { couldBeUsageCapNotice, isUsageCapNotice, usageCapResetMs } from './usageCapNotice.js';
import { usageCapError } from '../usageCap.js';

const RELAY_SCRIPT = fileURLToPath(new URL('./toolRelayProcess.js', import.meta.url));
const HELD_CALL_TIMEOUT_MS = 20 * 60_000;
const CANCEL_SETTLE_MS = 5_000;
const BATCH_WINDOW_MS = 40;
const MAX_BUILTIN_RECOVERIES = 2;
const MAX_LIVE_TURNS = 8;
/** Held text longer than this that is not the usage notice is released. */
const MAX_HELD_TEXT = 400;

const turnsByCallId = new Map();
const liveTurns = new Set();

/** Ordered events for one HTTP-level response. Ends at `done` or `error`. */
class EventSink {
  constructor() {
    this.queue = [];
    this.wake = null;
    this.closed = false;
  }

  push(event) {
    if (this.closed) return;
    this.queue.push(event);
    if (event.type === 'done' || event.type === 'error') this.closed = true;
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }

  async *events() {
    for (;;) {
      while (this.queue.length > 0) {
        const event = this.queue.shift();
        yield event;
        if (event.type === 'done' || event.type === 'error') return;
      }
      await new Promise((resolve) => { this.wake = resolve; });
    }
  }
}

function relayServerConfig(channel) {
  return {
    name: RELAY_SERVER_NAME,
    command: process.execPath,
    args: [RELAY_SCRIPT, '--port', String(channel.port), '--key', channel.key],
    env: [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }],
  };
}

function fingerprintOf(model, conversation) {
  return crypto.createHash('sha256').update(JSON.stringify([model, conversation])).digest('hex');
}

/** Turn agy/ACP failures into errors the OpenAI-like adapter reports cleanly. */
export function toClientError(error) {
  if (error?.code === AUTH_REQUIRED_CODE || /authentication required|not logged in/i.test(error?.message || '')) {
    return Object.assign(new Error('Antigravity is not signed in on this computer. Connect Antigravity in Settings to sign in.'), { code: 'ANTIGRAVITY_AUTH_REQUIRED', status: 401 });
  }
  if (error?.code === 'AGY_NOT_INSTALLED') {
    return Object.assign(new Error('The Antigravity CLI is not installed on this computer. Install it from antigravity.google, then connect Antigravity.'), { code: error.code });
  }
  if (/quota|resource_exhausted|rate limit|exhausted/i.test(error?.message || '')) {
    return usageCapError(`Antigravity quota reached: ${error.message}`, usageCapResetMs(error.message));
  }
  if (error instanceof Error) return error;
  return new Error(String(error));
}

class ModelTurn {
  constructor({ connection, hub, conversationId, model, reasoningEffort, mcpTools, systemText, promptBlocks, fingerprint }) {
    this.connection = connection;
    this.hub = hub;
    this.conversationId = conversationId;
    this.requestedModel = model;
    this.reasoningEffort = reasoningEffort;
    this.mcpTools = mcpTools;
    this.toolPlan = planToolList(mcpTools);
    this.systemText = systemText;
    this.promptBlocks = promptBlocks;
    this.fingerprint = fingerprint;
    this.status = 'starting';
    this.sink = null;
    this.buffer = [];
    this.pendingCalls = new Map();
    this.batchTimer = null;
    this.channel = null;
    this.sessionId = null;
    this.blockedBuiltin = null;
    this.recoveries = 0;
    this.cancelReason = null;
    this.finished = false;
    this.thoughtCount = 0;
    // Message text that may be agy's usage notice, kept off the stream until known.
    this.heldText = null;
    this.lastActivity = Date.now();
  }

  async start(sink, onStatus = () => {}) {
    this.sink = sink;
    liveTurns.add(this);
    enforceTurnLimit(this);
    try {
      onStatus(this.connection.child ? 'Starting Antigravity session…' : 'Starting Antigravity…');
      if (this.mcpTools.length > 0) {
        this.channel = await this.hub.openChannel({
          listTools: () => this.toolPlan.listed,
          callTool: (name, args) => this.#onRelayCall(name, args),
        });
      }
      await this.connection.ensureStarted();
      onStatus('Opening Antigravity session…');
      const systemPrompt = buildSystemPrompt(this.systemText, { deferredToolNames: this.toolPlan.deferred.map((tool) => tool.name) });
      const mode = this.connection.systemPromptMode();
      const session = await this.connection.request('session/new', {
        cwd: agyWorkspaceDir(),
        mcpServers: this.channel ? [relayServerConfig(this.channel)] : [],
        ...(mode === 'antigravity-meta' ? { _meta: { antigravity: { systemPrompt: { append: systemPrompt } } } } : {}),
        ...(mode === 'acp' ? { systemPrompt: { mode: 'append', content: [{ type: 'text', text: systemPrompt }] } } : {}),
      });
      if (mode === 'prompt') this.promptBlocks = [{ type: 'text', text: systemPrompt }, ...this.promptBlocks];
      this.sessionId = session.sessionId;
      this.connection.registerSession(this.sessionId, {
        onUpdate: (update) => this.#onUpdate(update),
        onPermission: (params) => this.#onPermission(params),
        onClosed: (error) => this.#fail(error),
      });
      await this.#applyModel(session);
      onStatus('Antigravity is working…');
      this.#prompt(this.promptBlocks);
    } catch (error) {
      this.#finish();
      throw toClientError(error);
    }
  }

  async #applyModel(session) {
    let configOptions = session.configOptions || [];
    const modelOption = configOptions.find((option) => option.id === 'model');
    const values = (modelOption?.options || []).map((option) => option.value);
    const { model, level } = resolveModelSelection(this.requestedModel, this.reasoningEffort, values);
    if (model && model !== modelOption?.currentValue) {
      if (values.length > 0 && !values.includes(model)) {
        throw new AcpError(`Antigravity does not offer the model "${this.requestedModel}" on this account. Available models: ${values.join(', ')}.`, { code: 'MODEL_UNAVAILABLE' });
      }
      const result = await this.connection.request('session/set_config_option', { sessionId: this.sessionId, configId: 'model', value: model });
      configOptions = result?.configOptions || configOptions;
    }
    if (level) {
      const thought = configOptions.find((option) => option.id === 'thought_level');
      if (thought && thought.currentValue !== level && thought.options?.some((option) => option.value === level)) {
        await this.connection.request('session/set_config_option', { sessionId: this.sessionId, configId: 'thought_level', value: level });
      }
    }
  }

  #prompt(blocks) {
    this.status = 'running';
    this.connection
      .request('session/prompt', { sessionId: this.sessionId, prompt: blocks }, 0)
      .then((result) => this.#onPromptEnd(result), (error) => this.#fail(error));
  }

  #emit(event) {
    this.lastActivity = Date.now();
    if (event.type !== 'content') this.#settleHeldText({ final: true });
    if (this.sink) this.sink.push(event);
    else this.buffer.push(event);
  }

  #onMessageText(text) {
    if (this.heldText === null && !couldBeUsageCapNotice(text)) {
      this.#emit({ type: 'content', text });
      return;
    }
    this.heldText = (this.heldText ?? '') + text;
    this.#settleHeldText({ final: false });
  }

  /** Release held text once it cannot be the usage notice; the notice itself stays held. */
  #settleHeldText({ final }) {
    if (this.heldText === null || isUsageCapNotice(this.heldText)) return;
    const undecided = couldBeUsageCapNotice(this.heldText) && this.heldText.length <= MAX_HELD_TEXT;
    if (undecided && !final) return;
    const text = this.heldText;
    this.heldText = null;
    this.#emit({ type: 'content', text });
  }

  /** @returns {string|null} the usage notice agy sent instead of an answer, if any. */
  #takeUsageCapNotice() {
    if (this.heldText === null || !isUsageCapNotice(this.heldText)) return null;
    const notice = this.heldText.trim();
    this.heldText = null;
    return notice;
  }

  #onUpdate(update) {
    const kind = update.sessionUpdate;
    if (kind === 'agent_message_chunk' && update.content?.type === 'text' && update.content.text) {
      this.#onMessageText(update.content.text);
    } else if (kind === 'agent_thought_chunk' && update.content?.type === 'text' && update.content.text) {
      // agy sends each thought as one finished sentence, seconds apart.
      const text = update.content.text;
      this.#emit({ type: 'reasoning', text: this.thoughtCount++ ? `\n\n${text}` : text });
    } else if (kind === 'tool_call' && update.title) {
      this.#emit({ type: 'status', text: `Antigravity: ${String(update.title).replace(/^Run\s+mcp_agnt_/, 'calling ')}…` });
    }
  }

  #onPermission(params) {
    const name = String(params?.toolCall?.name || '');
    const allow = name.startsWith(RELAY_TOOL_PREFIX);
    if (!allow) this.blockedBuiltin = name || String(params?.toolCall?.title || 'a built-in tool');
    const option = params?.options?.find((candidate) => candidate.kind === (allow ? 'allow_once' : 'reject_once'));
    return option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : { outcome: { outcome: 'cancelled' } };
  }

  #onRelayCall(requestedName, requestedArgs) {
    const route = routeRelayCall(this.toolPlan, requestedName, requestedArgs);
    if (route.answer) return Promise.resolve(route.answer);
    const { name, args } = route.run;
    return new Promise((resolve) => {
      const id = `call_${crypto.randomBytes(12).toString('hex')}`;
      const timer = setTimeout(() => {
        this.#settleCall(id, { text: 'AGNT did not return a result for this tool call in time.', isError: true });
        this.cancel('held tool call timed out');
      }, HELD_CALL_TIMEOUT_MS);
      timer.unref?.();
      this.pendingCalls.set(id, { id, name, argumentsJson: JSON.stringify(args ?? {}), resolve, timer, emitted: false });
      turnsByCallId.set(id, this);
      this.status = 'awaiting_tool';
      if (!this.batchTimer) this.batchTimer = setTimeout(() => this.#flushToolCalls(), BATCH_WINDOW_MS);
    });
  }

  #flushToolCalls() {
    this.batchTimer = null;
    if (!this.sink) return;
    const sink = this.sink;
    this.sink = null;
    for (const call of this.pendingCalls.values()) {
      if (call.emitted) continue;
      call.emitted = true;
      sink.push({ type: 'tool_call', id: call.id, name: call.name, arguments: call.argumentsJson });
    }
    sink.push({ type: 'done', finishReason: 'tool_calls' });
  }

  #settleCall(id, result) {
    const call = this.pendingCalls.get(id);
    if (!call) return;
    clearTimeout(call.timer);
    this.pendingCalls.delete(id);
    turnsByCallId.delete(id);
    call.resolve(result);
  }

  /** AGNT's next request carried results for this turn's held tool calls. */
  resume({ toolResults, followingText, followingImages = [], mcpTools, sink }) {
    this.sink = sink;
    this.status = 'running';
    if (JSON.stringify(mcpTools) !== JSON.stringify(this.mcpTools) && mcpTools.length > 0) {
      this.mcpTools = mcpTools;
      this.toolPlan = planToolList(mcpTools);
      this.channel?.notifyToolsChanged();
    }
    for (const event of this.buffer.splice(0)) sink.push(event);
    const ids = [...this.pendingCalls.keys()];
    const resultsById = new Map(toolResults.map((result) => [result.toolCallId, result.text]));
    ids.forEach((id, position) => {
      let text = resultsById.has(id) ? resultsById.get(id) : 'AGNT did not run this tool call.';
      const last = position === ids.length - 1;
      if (followingText && last) text += `\n\n[Message from the user while this tool ran]\n${followingText}`;
      this.#settleCall(id, { text, isError: !resultsById.has(id), images: last ? followingImages : [] });
    });
  }

  /** The same request arrived again (an adapter retry): answer with the held calls again. */
  replayPending(sink) {
    for (const call of this.pendingCalls.values()) {
      if (call.emitted) sink.push({ type: 'tool_call', id: call.id, name: call.name, arguments: call.argumentsJson });
    }
    sink.push({ type: 'done', finishReason: 'tool_calls' });
  }

  #onPromptEnd(result) {
    if (this.finished) return;
    if (result?.stopReason === 'cancelled' && this.blockedBuiltin && !this.cancelReason && this.recoveries < MAX_BUILTIN_RECOVERIES) {
      this.recoveries++;
      const name = this.blockedBuiltin;
      this.blockedBuiltin = null;
      this.#prompt([{
        type: 'text',
        text: `The tool "${name}" is not available in this environment and was not run. The only tools that exist are the ones whose names start with ${RELAY_TOOL_PREFIX}. Continue with those tools, or answer directly.`,
      }]);
      return;
    }
    const notice = this.#takeUsageCapNotice();
    if (notice && !this.cancelReason) {
      this.#emit({ type: 'error', error: usageCapError(notice, usageCapResetMs(notice)) });
      this.#finish();
      return;
    }
    if (!this.cancelReason) {
      const finishReason = { end_turn: 'stop', max_tokens: 'length', max_turn_requests: 'length', refusal: 'content_filter' }[result?.stopReason] || 'stop';
      this.#emit({ type: 'done', finishReason, usage: toOpenAiUsage(result?.usage) });
    }
    this.#finish();
  }

  #fail(error) {
    if (this.finished) return;
    this.#emit({ type: 'error', error: toClientError(error) });
    this.#finish();
  }

  /** The caller stopped reading the stream while the model was still producing it. */
  abortStream() {
    if (this.status === 'running') this.cancel('aborted by AGNT');
  }

  cancel(reason) {
    if (this.finished || this.cancelReason) return;
    this.cancelReason = reason;
    for (const id of [...this.pendingCalls.keys()]) this.#settleCall(id, { text: `Cancelled: ${reason}.`, isError: true });
    if (this.sessionId) this.connection.notify('session/cancel', { sessionId: this.sessionId });
    const timer = setTimeout(() => this.#finish(), CANCEL_SETTLE_MS);
    timer.unref?.();
  }

  #finish() {
    if (this.finished) return;
    this.finished = true;
    this.status = 'finished';
    liveTurns.delete(this);
    clearTimeout(this.batchTimer);
    for (const [id, call] of this.pendingCalls) {
      clearTimeout(call.timer);
      turnsByCallId.delete(id);
      call.resolve({ text: 'The model turn ended.', isError: true });
    }
    this.pendingCalls.clear();
    this.channel?.close();
    if (this.sessionId) {
      const sessionId = this.sessionId;
      this.connection.unregisterSession(sessionId);
      this.connection
        .request('session/close', { sessionId }, 10_000)
        .catch(() => {})
        .finally(() => removeAgySessionFiles(sessionId));
    }
  }
}

function enforceTurnLimit(current) {
  if (liveTurns.size <= MAX_LIVE_TURNS) return;
  const oldestWaiting = [...liveTurns]
    .filter((turn) => turn !== current && turn.status === 'awaiting_tool')
    .sort((a, b) => a.lastActivity - b.lastActivity)[0];
  oldestWaiting?.cancel('too many open Antigravity turns');
}

async function routeRequest({ params, sink, connection, hub, conversationId, onStatus }) {
  const { systemText, conversation } = splitSystemMessages(params.messages);
  const mcpTools = toMcpTools(params.tools);

  const resume = trailingToolResults(conversation);
  if (resume) {
    const turn = resume.toolResults.map((result) => turnsByCallId.get(result.toolCallId)).find(Boolean);
    if (turn && !turn.finished) {
      turn.resume({
        toolResults: resume.toolResults,
        followingText: renderFollowing(resume.following),
        followingImages: resume.following.flatMap((message) => imageBlocksOf(message.content)),
        mcpTools,
        sink,
      });
      return turn;
    }
  }

  const fingerprint = fingerprintOf(params.model, conversation);
  const repeated = [...liveTurns].find((turn) => turn.fingerprint === fingerprint && turn.status === 'awaiting_tool');
  if (repeated) {
    repeated.replayPending(sink);
    return repeated;
  }

  if (conversationId) {
    for (const turn of liveTurns) {
      if (turn.conversationId === conversationId && turn.status === 'awaiting_tool') turn.cancel('superseded by a newer request');
    }
  }

  const turn = new ModelTurn({
    connection,
    hub,
    conversationId,
    model: params.model,
    reasoningEffort: params.reasoning_effort,
    mcpTools,
    systemText,
    promptBlocks: renderPrompt(conversation),
    fingerprint,
  });
  await turn.start(sink, onStatus);
  return turn;
}

function streamFrom(sink, model, turn) {
  const id = `chatcmpl-${crypto.randomBytes(8).toString('hex')}`;
  const created = Math.floor(Date.now() / 1000);
  const chunk = (choice, extra = {}) => ({ id, object: 'chat.completion.chunk', created, model, choices: choice ? [{ index: 0, ...choice }] : [], ...extra });
  const iterator = (async function* generate() {
    let toolIndex = 0;
    yield chunk({ delta: { role: 'assistant' } });
    for await (const event of sink.events()) {
      if (event.type === 'content') yield chunk({ delta: { content: event.text } });
      else if (event.type === 'reasoning') yield chunk({ delta: { reasoning_content: event.text } });
      else if (event.type === 'status') yield { ...chunk(null), agntStatus: event.text };
      else if (event.type === 'tool_call') {
        yield chunk({ delta: { tool_calls: [{ index: toolIndex++, id: event.id, type: 'function', function: { name: event.name, arguments: event.arguments } }] } });
      } else if (event.type === 'done') {
        yield chunk({ delta: {}, finish_reason: event.finishReason });
        if (event.usage) yield chunk(null, { usage: event.usage });
        return;
      } else if (event.type === 'error') {
        throw event.error;
      }
    }
  })();
  iterator.controller = { abort: () => turn.abortStream() };
  return iterator;
}

async function collect(sink, model) {
  let content = '';
  let reasoning = '';
  const toolCalls = [];
  let finishReason = 'stop';
  let usage;
  for await (const event of sink.events()) {
    if (event.type === 'content') content += event.text;
    else if (event.type === 'reasoning') reasoning += event.text;
    else if (event.type === 'tool_call') toolCalls.push({ id: event.id, type: 'function', function: { name: event.name, arguments: event.arguments } });
    else if (event.type === 'done') {
      finishReason = event.finishReason;
      usage = event.usage;
    } else if (event.type === 'error') throw event.error;
  }
  const message = { role: 'assistant', content };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.length > 0) message.tool_calls = toolCalls;
  return {
    id: `chatcmpl-${crypto.randomBytes(8).toString('hex')}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage,
  };
}

export function createAntigravityAcpClient({ connection = getSharedAcpConnection(), hub = getSharedToolRelayHub(), conversationId = null } = {}) {
  return {
    __provider: 'antigravity',
    chat: {
      completions: {
        async create(params = {}, _requestOptions, { onStatus } = {}) {
          const sink = new EventSink();
          const turn = await routeRequest({ params, sink, connection, hub, conversationId, onStatus });
          return params.stream ? streamFrom(sink, params.model, turn) : collect(sink, params.model);
        },
      },
    },
  };
}

/** Test and diagnostics hook. */
export function liveTurnCount() {
  return liveTurns.size;
}

export default createAntigravityAcpClient;
