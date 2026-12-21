/**
 * The `openai-codex` provider, served by the Codex app (`codex app-server`).
 *
 * To AGNT's agent loop this is an ordinary adapter: each call returns the
 * model's next step, and AGNT runs the tools. Behind it, one Codex process per
 * conversation holds the thread; a tool call Codex makes waits until the
 * loop's next call brings AGNT's result.
 */
import path from 'node:path';
import { BaseAdapter } from './BaseAdapter.js';
import PathManager from '../../../../utils/PathManager.js';
import { resolveCodexBinary } from '../../cliRuntime/codexBinary.js';
import { CodexSession, chatgptAccountId } from '../../cliRuntime/codexSession.js';
import { splitSystem, planSync, skeletonOf, buildFreshSession, heldAfterStep, turnContent } from '../../cliRuntime/historySync.js';
import { withSessionLock, takeSession, returnSession, rememberResumable, getResumable, clearResumable } from '../../cliRuntime/sessionPool.js';
import {
  buildToolset, agntToolCall, contextImages, providerError as sharedProviderError, fingerprintOf, computerObservation, observationTarget,
  APP_DEFERRED_STYLE, toolNamesOf, newToolsNote, toolsWithdrawn,
} from '../../cliRuntime/toolset.js';
import { TOOL_LOAD_FIELD } from '../deferredTools.js';

const PROVIDER = 'openai-codex';
const SETTLE_MS = 200;
const START_ATTEMPTS = 4;
// A Codex process still shutting down in the same home holds its state store.
const STATE_BUSY = /state runtime/i;
// Codex keeps these names for its own tools and will not open a thread that lists one.
const RESERVED_TOOL_NAME = /^mcp(__|$)/;
const EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']);
const STATUS_BY_ERROR = {
  usageLimitExceeded: 429, rateLimitExceeded: 429, sessionBudgetExceeded: 429, unauthorized: 401, contextWindowExceeded: 400,
  badRequest: 400, modelNotFound: 404, serverOverloaded: 529, internalServerError: 500, flexUnavailable: 503,
  policyCapacityUnavailable: 503,
};

const providerError = (message, status) => sharedProviderError(PROVIDER, message, status);

function statusOf(info) {
  if (!info) return 500;
  if (typeof info === 'string') return STATUS_BY_ERROR[info] || 500;
  const nested = Object.values(info)[0];
  return nested?.httpStatusCode || 503;
}

export function codexError(turnError) {
  const message = turnError?.message || 'Codex reported an error';
  return providerError(turnError?.additionalDetails ? `${message} (${turnError.additionalDetails})` : message, statusOf(turnError?.codexErrorInfo));
}

/** Anthropic-style content blocks as Codex user input. */
export function codexInput(blocks) {
  const input = [];
  for (const block of blocks) {
    if (block?.type === 'text' && block.text) input.push({ type: 'text', text: block.text });
    else if (block?.type === 'image' && block.source?.data) input.push({ type: 'image', url: `data:${block.source.media_type};base64,${block.source.data}` });
  }
  return input.length ? input : [{ type: 'text', text: ' ' }];
}

/** A request Codex answered with an error, as the error AGNT's fallback reads. */
const requestError = (error) => (error.rpc ? providerError(error.message, error.rpc.code === -32600 ? 400 : 500) : error);

/** Opens the session's thread; when Codex will not, its process is closed and its reason reported. */
async function openThread(session, open) {
  try {
    await open();
  } catch (error) {
    session.kill();
    throw requestError(error);
  }
}

function abortError() {
  const error = new Error('The request was cancelled.');
  error.name = 'AbortError';
  return error;
}

/** Reads one model step: up to the next tool calls, or to the end of the turn. */
async function readStep(session, onChunk, signal) {
  let text = '';
  let thinking = '';
  let lastError = null;
  const baseTotal = session.reportedUsageTotal || { input: 0, cached: 0, output: 0, reasoning: 0 };
  let latestTotal = null;
  const totals = { input: 0, cached: 0, output: 0, reasoning: 0, seen: false };
  const calls = [];

  const build = () => {
    if (latestTotal) session.reportedUsageTotal = latestTotal;
    return {
      responseMessage: { role: 'assistant', content: text, ...(calls.length ? { tool_calls: calls } : {}) },
      toolCalls: calls,
      usage: totals.seen ? {
        input_tokens: totals.input,
        output_tokens: totals.output,
        total_tokens: totals.input + totals.output,
        input_tokens_details: { cached_tokens: totals.cached },
        prompt_tokens_details: { cached_tokens: totals.cached },
        output_tokens_details: { reasoning_tokens: totals.reasoning },
      } : undefined,
    };
  };

  for (;;) {
    const event = await session.next(signal, calls.length ? SETTLE_MS : 0);
    if (event.type === '__timeout') return build();
    if (event.type === '__exit') {
      const detail = session.stderr.trim().split('\n').slice(-3).join(' ');
      throw providerError(`Codex stopped unexpectedly${event.code != null ? ` (exit ${event.code})` : ''}${detail ? `: ${detail}` : ''}`, 503);
    }
    if (event.type === 'tool_call') {
      const alias = event.namespace ? `${event.namespace}.${event.tool}` : event.tool;
      const call = agntToolCall(event.callId, alias, event.arguments, session.byAlias);
      calls.push(call);
      onChunk?.({ type: 'tool_call_delta', index: calls.length - 1, toolCall: call });
      onChunk?.({ type: 'tool_call_complete', index: calls.length - 1, toolCall: call });
      continue;
    }
    const { method, params } = event;
    if (params.turnId && session.turnId && params.turnId !== session.turnId) continue;
    if (method === 'item/agentMessage/delta' && params.delta) {
      text += params.delta;
      onChunk?.({ type: 'content', delta: params.delta, accumulated: text });
    } else if ((method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') && params.delta) {
      thinking += params.delta;
      onChunk?.({ type: 'reasoning', delta: params.delta, accumulated: thinking });
    } else if (method === 'thread/tokenUsage/updated' && params.tokenUsage) {
      // Codex app-server emits multiple thread/tokenUsage/updated notifications
      // per step. When cumulative `total` is provided, take the monotonic delta
      // from the previous step's total; otherwise take the latest `last`
      // snapshot rather than summing duplicate notifications.
      const total = params.tokenUsage.total;
      const last = params.tokenUsage.last;
      if (total && Number.isFinite(total.inputTokens)) {
        latestTotal = {
          input: total.inputTokens || 0,
          cached: total.cachedInputTokens || 0,
          output: total.outputTokens || 0,
          reasoning: total.reasoningOutputTokens || 0,
        };
        totals.seen = true;
        totals.input = Math.max(0, latestTotal.input - baseTotal.input);
        totals.cached = Math.max(0, latestTotal.cached - baseTotal.cached);
        totals.output = Math.max(0, latestTotal.output - baseTotal.output);
        totals.reasoning = Math.max(0, latestTotal.reasoning - baseTotal.reasoning);
      } else if (last) {
        totals.seen = true;
        totals.input = last.inputTokens || 0;
        totals.cached = last.cachedInputTokens || 0;
        totals.output = last.outputTokens || 0;
        totals.reasoning = last.reasoningOutputTokens || 0;
      }
    } else if (method === 'error' && !params.willRetry) {
      lastError = params.error;
    } else if (method === 'turn/completed' && (!session.turnId || params.turn?.id === session.turnId)) {
      session.turnId = null;
      const status = params.turn?.status;
      if (status === 'completed') return build();
      if (status === 'interrupted') throw abortError();
      throw codexError(params.turn?.error || lastError);
    }
  }
}

export class CodexAppServerAdapter extends BaseAdapter {
  /**
   * @param {object} client   the Codex client from LlmService
   * @param {string} model
   * @param {object} [options]  reasoningValue, conversationId; tests: binary, runtimeDir, env
   */
  constructor(client, model, options = {}) {
    super(client, model);
    this.provider = PROVIDER;
    this.options = options;
  }

  deferredToolStyle() { return APP_DEFERRED_STYLE; }

  async call(messages, tools, context = {}) {
    return this.callStream(messages, tools, null, context);
  }

  /** The current value of AGNT's Codex connection. */
  async credentials() {
    const connection = this.client?.agntConnection;
    if (!connection) {
      const token = this.client?.apiKey;
      if (!token) throw providerError('Codex is not connected.', 401);
      return { token, accountId: chatgptAccountId(token) };
    }
    const refreshed = await connection.ensureValidToken();
    const token = connection.getOAuthToken?.() || refreshed;
    if (!token) throw providerError('Codex is not connected.', 401);
    let accountId = null;
    try { accountId = connection.getChatGptAccountId?.() || null; } catch { /* optional */ }
    return { token, accountId: accountId || chatgptAccountId(token) };
  }

  async tryResumePersistedThread({ key, storePath, conversation, account, system, dynamicTools, toolset, onChunk }) {
    if (!storePath) return null;
    const saved = getResumable(key, storePath);
    const savedPlan = saved?.threadId && saved.sync ? planSync(saved.sync, conversation) : { mode: 'fresh' };
    if (savedPlan.mode !== 'turn') {
      if (saved) clearResumable(key, storePath);
      return null;
    }
    onChunk?.({ type: 'status', text: 'Starting Codex…' });
    const session = await this.startSession(account);
    try {
      await session.resumeThread({ threadId: saved.threadId, model: this.model, systemPrompt: system, tools: dynamicTools });
      session.sync = saved.sync;
      session.byAlias = new Map([...(saved.byAlias || []), ...toolset.byAlias]);
      session.knownTools = toolNamesOf(toolset);
      return { session, plan: savedPlan };
    } catch {
      clearResumable(key, storePath);
      await openThread(session, () => session.startThread({ model: this.model, systemPrompt: system, tools: dynamicTools }));
      session.byAlias = toolset.byAlias;
      session.knownTools = toolNamesOf(toolset);
      return { session, plan: { mode: 'fresh' } };
    }
  }

  persistResumableThread(key, storePath, session) {
    if (!storePath || !session.threadId) return;
    const makeHandle = () => ({
      threadId: session.threadId,
      sync: session.sync,
      byAlias: [...(session.byAlias || [])],
    });
    rememberResumable(key, makeHandle(), storePath);
    session.resumableHandle = () => (session.threadId && session.sync
      ? { handle: makeHandle(), storePath }
      : null);
  }

  async callStream(messages, tools, onChunk, context = {}) {
    const { token, accountId } = await this.credentials();
    const { system, conversation } = splitSystem(messages);
    const toolset = buildToolset(tools, { maxNameLength: 64, reservedName: RESERVED_TOOL_NAME });
    const dynamicTools = toolset.tools.map((tool) => ({ type: 'function', name: tool.alias, description: tool.description || tool.alias, inputSchema: tool.inputSchema }));
    const effort = EFFORTS.has(this.options.reasoningValue) ? this.options.reasoningValue : null;
    const conversationId = context?.conversationId || this.options.conversationId || null;
    const account = fingerprintOf(accountId || token, 16);
    const key = conversationId
      ? `codex:${account}:conversation:${conversationId}`
      : `codex:${account}:call:${fingerprintOf(`${system.slice(0, 4000)}\n${conversation[0] ? skeletonOf(conversation[0]) : ''}`)}`;
    const images = contextImages(context).map((image) => ({ type: 'image', source: { type: 'base64', media_type: image.type, data: image.data } }));

    const runtimeDir = this.options.runtimeDir || PathManager.getDataPath('codex-runtime');
    const storePath = conversationId ? path.join(runtimeDir, 'codex-resumable.json') : null;

    return withSessionLock(key, async () => {
      let session = takeSession(key);
      let plan = session ? planSync(session.sync, conversation) : { mode: 'fresh' };
      if (session && plan.mode === 'fresh') {
        session.kill();
        session = null;
        if (storePath) clearResumable(key, storePath);
      }

      // A tool AGNT loads mid-conversation keeps the thread's listed tools as they
      // were (and so its cached prefix): it is handed over through use_tool.
      if (session && plan.mode === 'turn' && (session.systemPrompt !== system || toolsWithdrawn(toolset, session.knownTools))) {
        const { threadId, sync, byAlias } = session;
        await session.closeAndWait();
        onChunk?.({ type: 'status', text: 'Starting Codex…' });
        session = await this.startSession(account);
        await openThread(session, () => session.resumeThread({ threadId, model: this.model, systemPrompt: system, tools: dynamicTools }));
        session.sync = sync;
        session.byAlias = new Map([...byAlias, ...toolset.byAlias]);
        session.knownTools = toolNamesOf(toolset);
      } else if (session) {
        session.byAlias = new Map([...session.byAlias, ...toolset.byAlias]);
      }

      if (!session) {
        const restored = await this.tryResumePersistedThread({ key, storePath, conversation, account, system, dynamicTools, toolset, onChunk });
        if (restored) {
          session = restored.session;
          plan = restored.plan;
        }
      }

      if (!session) {
        onChunk?.({ type: 'status', text: 'Starting Codex…' });
        session = await this.startSession(account);
        await openThread(session, () => session.startThread({ model: this.model, systemPrompt: system, tools: dynamicTools }));
        session.byAlias = toolset.byAlias;
        session.knownTools = toolNamesOf(toolset);
        plan = { mode: 'fresh' };
      }

      const added = newToolsNote(toolset, session.knownTools);
      for (const name of added.names) session.knownTools.add(name);
      const noteBlocks = added.note ? [{ type: 'text', text: added.note }] : [];
      const observation = computerObservation(context, 'anthropic');
      if (plan.mode !== 'results') onChunk?.({ type: 'status', text: 'Codex is working…' });
      // A running thread already holds the earlier turns; a fresh replay holds
      // only what fitted in its text.
      let heldFrom = 0;
      try {
        if (plan.mode === 'fresh') {
          const fresh = buildFreshSession(conversation);
          heldFrom = fresh.heldFrom;
          await session.startTurn(codexInput([...fresh.blocks, ...images, ...(observation?.blocks || [])]), { model: this.model, effort });
        } else if (plan.mode === 'turn') await session.startTurn(codexInput([...noteBlocks, ...turnContent(plan.messages), ...images, ...(observation?.blocks || [])]), { model: this.model, effort });
        else {
          if (plan.steer) {
            await session.steer(plan.steer);
            onChunk?.({ type: 'steer_accepted' });
          }
          const target = observationTarget(plan.results, observation);
          const asItem = (block) => (block.type === 'image'
            ? { type: 'inputImage', imageUrl: `data:${block.source.media_type};base64,${block.source.data}` }
            : { type: 'inputText', text: block.text });
          plan.results.forEach((result, index) => {
            const last = index === plan.results.length - 1;
            const extra = result.id === target ? observation.blocks.map(asItem) : [];
            const text = [result.content, last ? plan.note : '', last ? added.note : ''].filter(Boolean).join('\n\n');
            session.deliver(result.id, text, result.isError, extra);
          });
        }
      } catch (error) {
        session.kill();
        throw requestError(error);
      }

      let step;
      try {
        step = await readStep(session, onChunk, context?.abortSignal);
      } catch (error) {
        if (error.name === 'AbortError') await session.interrupt();
        session.kill();
        throw error;
      }
      session.sync = heldAfterStep({
        conversation,
        responseMessage: step.responseMessage,
        toolCalls: step.toolCalls,
        heldFrom,
      });
      this.persistResumableThread(key, storePath, session);
      if (conversationId || step.toolCalls.length) returnSession(key, session);
      else session.close();
      return step;
    });
  }

  formatToolResults(toolExecutionResults) {
    return toolExecutionResults.map((result) => ({
      role: 'tool',
      tool_call_id: result.tool_call_id,
      name: result.name,
      content: typeof result.content === 'string' ? result.content : JSON.stringify(result.content ?? ''),
      ...(result[TOOL_LOAD_FIELD] ? { [TOOL_LOAD_FIELD]: result[TOOL_LOAD_FIELD] } : {}),
    }));
  }

  async startSession(account) {
    const runtimeDir = this.options.runtimeDir || PathManager.getDataPath('codex-runtime');
    for (let attempt = 1; ; attempt += 1) {
      const session = new CodexSession({
        binary: this.options.binary || resolveCodexBinary(),
        credentials: () => this.credentials(),
        workDir: path.join(runtimeDir, 'work'),
        homeDir: path.join(runtimeDir, 'home', account),
        model: this.model,
        env: this.options.env,
      });
      try {
        await session.start();
        return session;
      } catch (error) {
        session.kill();
        if (error.status) throw error;
        const detail = `${error.message}${session.stderr ? ` (${session.stderr.trim().split('\n').pop()})` : ''}`;
        if (STATE_BUSY.test(detail) && attempt < START_ATTEMPTS) {
          await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
          continue;
        }
        throw providerError(`Codex could not start: ${detail}`, 503);
      }
    }
  }
}
