/**
 * OpenAI chat-completions client backed by Google's Antigravity CLI over ACP.
 *
 * Each AGNT conversation keeps one `agy acp` session, so agy holds the real
 * turns and its cache: a new turn sends only the user's new message. A session
 * is rebuilt from AGNT's history only when that history no longer matches what
 * the session holds (first turn, restart, an edited or regenerated message,
 * another provider's turn in between, new system instructions).
 *
 * AGNT's tools are served to the session by a relay MCP server; when the model
 * calls one, the call is held, returned to AGNT as an ordinary `tool_calls`
 * response, and resumed with the tool's result on AGNT's next request. AGNT
 * therefore keeps running every tool itself, exactly as it does for any other
 * provider.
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
  renderTurn,
  renderFollowing,
  imageBlocksOf,
  toOpenAiUsage,
  resolveModelSelection,
  RELAY_SERVER_NAME,
  relayToolNameOf,
  toolCallLabel,
} from './transcript.js';
import { planToolList, routeRelayCall } from './toolBudget.js';
import { couldBeUsageCapNotice, isUsageCapNotice, usageCapResetMs } from './usageCapNotice.js';
import { usageCapError } from '../usageCap.js';
import { planSync, skeletonOf } from '../cliRuntime/historySync.js';

const RELAY_SCRIPT = fileURLToPath(new URL('./toolRelayProcess.js', import.meta.url));
const HELD_CALL_TIMEOUT_MS = 20 * 60_000;
const CANCEL_SETTLE_MS = 5_000;
const BATCH_WINDOW_MS = 40;
const MAX_BUILTIN_RECOVERIES = 2;
const MAX_LIVE_TURNS = 8;
/** Held text longer than this that is not the usage notice is released. */
const MAX_HELD_TEXT = 400;
/** Idle conversation sessions kept open; past this the least recently used closes. */
const MAX_IDLE_SESSIONS = Math.max(1, Number(process.env.AGNT_AGY_MAX_SESSIONS) || 24);
const SESSION_IDLE_MS = 60 * 60_000;
const SESSION_SWEEP_MS = 60_000;

const turnsByCallId = new Map();
const liveTurns = new Set();
/** conversationId → the session holding that conversation. */
const conversationSessions = new Map();
let sessionSweeper = null;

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

function refusePermission(params) {
  const option = params?.options?.find((candidate) => candidate.kind === 'reject_once');
  return option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : { outcome: { outcome: 'cancelled' } };
}

const deferredNamesOf = (plan) => plan.deferred.map((tool) => tool.name);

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

/**
 * One agy session. A session kept for a conversation outlives its turns:
 * between turns it waits, idle, for the conversation's next message.
 */
class AgySession {
  constructor({ connection, hub, conversationId = null, systemText }) {
    this.connection = connection;
    this.hub = hub;
    this.conversationId = conversationId;
    this.systemText = systemText;
    this.sessionId = null;
    this.channel = null;
    this.configOptions = [];
    this.mcpTools = [];
    this.toolPlan = planToolList([]);
    this.turn = null;
    /** What the session holds, as historySync skeletons; set when a turn ends cleanly. */
    this.sync = null;
    this.alive = false;
    this.closed = false;
    this.idleSince = Date.now();
  }

  get kept() {
    return Boolean(this.conversationId) && conversationSessions.get(this.conversationId) === this;
  }

  /** Whether a new turn with these instructions and tools can run in this session. */
  canContinue(systemText, mcpTools) {
    return this.alive && !this.turn && this.systemText === systemText && (mcpTools.length === 0 || Boolean(this.channel));
  }

  /**
   * Start the agy session.
   * @returns {Promise<string|null>} the system prompt, when agy takes it only as prompt text
   */
  async open(mcpTools, onStatus) {
    this.setTools(mcpTools, { initial: true });
    onStatus(this.connection.child ? 'Starting Antigravity session…' : 'Starting Antigravity…');
    if (this.mcpTools.length > 0) {
      this.channel = await this.hub.openChannel({
        listTools: () => this.toolPlan.listed,
        callTool: (name, args) => (this.turn ? this.turn.onRelayCall(name, args) : Promise.resolve({ text: 'No model turn is running.', isError: true })),
      });
    }
    await this.connection.ensureStarted();
    onStatus('Opening Antigravity session…');
    const systemPrompt = buildSystemPrompt(this.systemText, { deferredToolNames: deferredNamesOf(this.toolPlan) });
    const mode = this.connection.systemPromptMode();
    const session = await this.connection.request('session/new', {
      cwd: agyWorkspaceDir(),
      mcpServers: this.channel ? [relayServerConfig(this.channel)] : [],
      ...(mode === 'antigravity-meta' ? { _meta: { antigravity: { systemPrompt: { append: systemPrompt } } } } : {}),
      ...(mode === 'acp' ? { systemPrompt: { mode: 'append', content: [{ type: 'text', text: systemPrompt }] } } : {}),
    });
    this.sessionId = session.sessionId;
    this.configOptions = session.configOptions || [];
    this.connection.registerSession(this.sessionId, {
      onUpdate: (update) => this.turn?.onUpdate(update),
      onPermission: (params) => (this.turn ? this.turn.onPermission(params) : refusePermission(params)),
      onClosed: (error) => {
        this.alive = false;
        if (this.turn) this.turn.fail(error);
        else this.close();
      },
    });
    this.alive = !this.closed;
    if (this.closed) this.#closeRemote();
    return mode === 'prompt' ? systemPrompt : null;
  }

  /**
   * Serve this tool list from now on.
   * @returns {boolean} whether the tools reachable only through use_tool changed
   */
  setTools(mcpTools, { initial = false } = {}) {
    // AGNT can send a round with no tools mid-conversation; the session keeps the ones it has.
    if (!initial && mcpTools.length === 0) return false;
    if (JSON.stringify(mcpTools) === JSON.stringify(this.mcpTools)) return false;
    const deferredBefore = deferredNamesOf(this.toolPlan).join('\n');
    this.mcpTools = mcpTools;
    this.toolPlan = planToolList(mcpTools);
    if (!initial) this.channel?.notifyToolsChanged();
    return deferredNamesOf(this.toolPlan).join('\n') !== deferredBefore;
  }

  async applyModel(requestedModel, reasoningEffort) {
    const modelOption = this.configOptions.find((option) => option.id === 'model');
    const values = (modelOption?.options || []).map((option) => option.value);
    const { model, level } = resolveModelSelection(requestedModel, reasoningEffort, values);
    if (model && model !== modelOption?.currentValue) {
      if (values.length > 0 && !values.includes(model)) {
        throw new AcpError(`Antigravity does not offer the model "${requestedModel}" on this account. Available models: ${values.join(', ')}.`, { code: 'MODEL_UNAVAILABLE' });
      }
      const result = await this.connection.request('session/set_config_option', { sessionId: this.sessionId, configId: 'model', value: model });
      this.configOptions = result?.configOptions || this.configOptions;
    }
    if (level) {
      const thought = this.configOptions.find((option) => option.id === 'thought_level');
      if (thought && thought.currentValue !== level && thought.options?.some((option) => option.value === level)) {
        const result = await this.connection.request('session/set_config_option', { sessionId: this.sessionId, configId: 'thought_level', value: level });
        this.configOptions = result?.configOptions || this.configOptions;
      }
    }
  }

  /** A turn in this session has ended; keep the session for the next turn only when it ended cleanly. */
  release(turn, { clean, sync }) {
    if (this.turn === turn) this.turn = null;
    if (clean && this.alive && this.kept) {
      this.sync = sync;
      this.idleSince = Date.now();
      evictIdleSessions();
      return;
    }
    this.close();
  }

  /** @returns {Promise<void>} settles once agy has answered the close */
  close() {
    if (this.closed) return Promise.resolve();
    this.closed = true;
    this.alive = false;
    if (this.kept) conversationSessions.delete(this.conversationId);
    this.channel?.close();
    return this.#closeRemote();
  }

  #closeRemote() {
    if (!this.sessionId) return Promise.resolve();
    const sessionId = this.sessionId;
    this.sessionId = null;
    this.connection.unregisterSession(sessionId);
    const closed = this.connection.request('session/close', { sessionId }, 10_000).catch(() => {});
    closed.finally(() => removeAgySessionFiles(sessionId));
    return closed;
  }
}

function keepSession(session) {
  const previous = conversationSessions.get(session.conversationId);
  conversationSessions.set(session.conversationId, session);
  // A previous session with a turn still running closes when that turn ends.
  if (previous && previous !== session && !previous.turn) previous.close();
  if (!sessionSweeper) {
    sessionSweeper = setInterval(sweepIdleSessions, SESSION_SWEEP_MS);
    sessionSweeper.unref?.();
  }
}

function sweepIdleSessions(now = Date.now()) {
  for (const session of [...conversationSessions.values()]) {
    if (!session.turn && now - session.idleSince > SESSION_IDLE_MS) session.close();
  }
  if (conversationSessions.size === 0 && sessionSweeper) {
    clearInterval(sessionSweeper);
    sessionSweeper = null;
  }
}

function evictIdleSessions() {
  const idle = [...conversationSessions.values()].filter((session) => !session.turn).sort((a, b) => a.idleSince - b.idleSince);
  while (idle.length > MAX_IDLE_SESSIONS) idle.shift().close();
}

const userSkeletons = (conversation) => conversation.map(skeletonOf).filter((skeleton) => skeleton.startsWith('U:'));

/**
 * Whether two requests belong to the same chat thread: they open with the
 * same user message, or `incoming` is a front-trimmed suffix of `previous`
 * (when context management evicted the oldest turns). A model call a tool
 * makes for itself has its own prompt.
 */
function sameThread(previous, incoming) {
  const prevUsers = userSkeletons(previous);
  const nextUsers = userSkeletons(incoming);
  if (!prevUsers.length || !nextUsers.length) return false;
  if (prevUsers[0] === nextUsers[0]) return true;
  if (nextUsers.length <= prevUsers.length) {
    const offset = prevUsers.length - nextUsers.length;
    if (nextUsers.every((u, i) => prevUsers[offset + i] === u)) return true;
  }
  return prevUsers.includes(nextUsers[0]);
}

/** One AGNT model turn: from a user message until agy ends its turn, across any held tool calls. */
class ModelTurn {
  constructor({ session, model, reasoningEffort, mcpTools, conversation, promptBlocks, fingerprint }) {
    this.session = session;
    this.requestedModel = model;
    this.reasoningEffort = reasoningEffort;
    this.mcpTools = mcpTools;
    this.conversation = conversation;
    this.promptBlocks = promptBlocks;
    this.fingerprint = fingerprint;
    this.status = 'starting';
    this.sink = null;
    this.buffer = [];
    this.pendingCalls = new Map();
    this.batchTimer = null;
    this.blockedBuiltin = null;
    this.recoveries = 0;
    this.cancelReason = null;
    this.finished = false;
    this.endedCleanly = false;
    this.thoughtCount = 0;
    // Text streamed since AGNT's last request: the assistant message AGNT will record.
    this.replyText = '';
    // Message text that may be agy's usage notice, kept off the stream until known.
    this.heldText = null;
    this.lastActivity = Date.now();
  }

  get conversationId() {
    return this.session.conversationId;
  }

  async start(sink, onStatus = () => {}) {
    this.sink = sink;
    liveTurns.add(this);
    enforceTurnLimit(this);
    this.session.turn = this;
    try {
      if (this.session.alive) {
        if (this.session.setTools(this.mcpTools) && this.session.toolPlan.deferred.length > 0) {
          this.promptBlocks = [{ type: 'text', text: `(Your tools changed. Tools not listed directly, run through the use_tool tool: ${deferredNamesOf(this.session.toolPlan).join(', ')}.)` }, ...this.promptBlocks];
        }
      } else {
        const systemInPrompt = await this.session.open(this.mcpTools, onStatus);
        if (systemInPrompt) this.promptBlocks = [{ type: 'text', text: systemInPrompt }, ...this.promptBlocks];
      }
      await this.session.applyModel(this.requestedModel, this.reasoningEffort);
      onStatus('Antigravity is working…');
      this.#prompt(this.promptBlocks);
    } catch (error) {
      this.#finish();
      throw toClientError(error);
    }
  }

  #prompt(blocks) {
    this.status = 'running';
    this.session.connection
      .request('session/prompt', { sessionId: this.session.sessionId, prompt: blocks }, 0)
      .then((result) => this.#onPromptEnd(result), (error) => this.fail(error));
  }

  #emit(event) {
    this.lastActivity = Date.now();
    if (event.type !== 'content') this.#settleHeldText({ final: true });
    if (event.type === 'content') this.replyText += event.text;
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

  onUpdate(update) {
    const kind = update.sessionUpdate;
    if (kind === 'agent_message_chunk' && update.content?.type === 'text' && update.content.text) {
      this.#onMessageText(update.content.text);
    } else if (kind === 'agent_thought_chunk' && update.content?.type === 'text' && update.content.text) {
      // agy sends each thought as one finished sentence, seconds apart.
      const text = update.content.text;
      this.#emit({ type: 'reasoning', text: this.thoughtCount++ ? `\n\n${text}` : text });
    } else if (kind === 'tool_call') {
      const relayName = relayToolNameOf(update);
      if (relayName) this.#emit({ type: 'status', text: `Antigravity: calling ${relayName}…` });
      else if (update.title) this.#emit({ type: 'status', text: `Antigravity: ${String(update.title).replace(/^Run\s+mcp_agnt_/, 'calling ')}…` });
    }
  }

  onPermission(params) {
    const toolCall = params?.toolCall || {};
    const allow = relayToolNameOf(toolCall) !== null;
    if (!allow) {
      this.blockedBuiltin = toolCallLabel(toolCall);
      console.warn(`[Antigravity] refused agy tool "${this.blockedBuiltin}"`);
    }
    const option = params?.options?.find((candidate) => candidate.kind === (allow ? 'allow_once' : 'reject_once'));
    return option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : { outcome: { outcome: 'cancelled' } };
  }

  onRelayCall(requestedName, requestedArgs) {
    const route = routeRelayCall(this.session.toolPlan, requestedName, requestedArgs);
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
  resume({ conversation, toolResults, followingText, followingImages = [], mcpTools, sink }) {
    this.sink = sink;
    this.status = 'running';
    this.conversation = conversation;
    this.replyText = '';
    this.session.setTools(mcpTools);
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
        text: `The tool "${name}" is not available in this environment and was not run. The only tools that exist are AGNT's tools on the ${RELAY_SERVER_NAME} MCP server. Continue with those tools, or answer directly.`,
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
      this.endedCleanly = result?.stopReason === 'end_turn';
    }
    this.#finish();
  }

  fail(error) {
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
    if (this.session.sessionId) this.session.connection.notify('session/cancel', { sessionId: this.session.sessionId });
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
    const clean = this.endedCleanly && !this.cancelReason;
    this.session.release(this, {
      clean,
      sync: clean ? { skeletons: [...this.conversation.map(skeletonOf), skeletonOf({ role: 'assistant', content: this.replyText })], outstanding: [] } : null,
    });
  }
}

function enforceTurnLimit(current) {
  if (liveTurns.size <= MAX_LIVE_TURNS) return;
  const oldestWaiting = [...liveTurns]
    .filter((turn) => turn !== current && turn.status === 'awaiting_tool')
    .sort((a, b) => a.lastActivity - b.lastActivity)[0];
  oldestWaiting?.cancel('too many open Antigravity turns');
}

/**
 * The session a new turn runs in and what to send it: the conversation's kept
 * session and only the new messages when it still holds this history,
 * otherwise a new session and the history rendered as text.
 */
function sessionFor({ connection, hub, conversationId, systemText, conversation, mcpTools }) {
  const startNew = ({ keep }) => {
    const session = new AgySession({ connection, hub, conversationId: keep ? conversationId : null, systemText });
    if (keep) keepSession(session);
    return { session, promptBlocks: renderPrompt(conversation) };
  };
  if (!conversationId) return startNew({ keep: false });
  const kept = conversationSessions.get(conversationId);
  if (!kept) return startNew({ keep: true });
  if (kept.turn) {
    // The thread moved on (a new or edited message) without answering the held tools: this turn replaces it.
    if (kept.turn.status === 'awaiting_tool' && sameThread(kept.turn.conversation, conversation)) {
      kept.turn.cancel('superseded by a newer request');
      return startNew({ keep: true });
    }
    // Any other call while the turn runs (a tool making its own model call) gets a session of its own.
    return startNew({ keep: false });
  }
  const plan = kept.canContinue(systemText, mcpTools) ? planSync(kept.sync, conversation) : { mode: 'fresh' };
  if (plan.mode === 'turn') return { session: kept, promptBlocks: renderTurn(plan.messages) };
  kept.close();
  return startNew({ keep: true });
}

async function routeRequest({ params, sink, connection, hub, conversationId, onStatus }) {
  const { systemText, conversation } = splitSystemMessages(params.messages);
  const mcpTools = toMcpTools(params.tools);

  const resume = trailingToolResults(conversation);
  if (resume) {
    const turn = resume.toolResults.map((result) => turnsByCallId.get(result.toolCallId)).find(Boolean);
    if (turn && !turn.finished) {
      turn.resume({
        conversation,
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

  const { session, promptBlocks } = sessionFor({ connection, hub, conversationId, systemText, conversation, mcpTools });
  const turn = new ModelTurn({
    session,
    model: params.model,
    reasoningEffort: params.reasoning_effort,
    mcpTools,
    conversation,
    promptBlocks,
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

/** Test and diagnostics hooks. */
export function liveTurnCount() {
  return liveTurns.size;
}

export function keptSessionCount() {
  return conversationSessions.size;
}

/** Close every idle conversation session (shutdown, tests). */
export function closeAntigravitySessions() {
  return Promise.all([...conversationSessions.values()].filter((session) => !session.turn).map((session) => session.close()));
}

export default createAntigravityAcpClient;
