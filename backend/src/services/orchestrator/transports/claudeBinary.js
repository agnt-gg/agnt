/**
 * The `claude-code` provider, served by the Claude Code app itself.
 *
 * To AGNT's agent loop this is an ordinary adapter: each call returns the
 * model's next step, text and tool calls, and AGNT runs the tools (approvals,
 * ledger, fallback all unchanged). Behind it, one Claude Code process per
 * conversation does the model work; its tool calls wait in the tool server
 * until the loop's next call brings AGNT's results.
 */
import path from 'node:path';
import { createHash } from 'node:crypto';
import { BaseAdapter } from './BaseAdapter.js';
import PathManager from '../../../utils/PathManager.js';
import { resolveClaudeBinary } from '../../ai/cliRuntime/claudeBinary.js';
import { ClaudeSession, TOOL_PREFIX } from '../../ai/cliRuntime/claudeSession.js';
import { splitSystem, planSync, skeletonOf, freshSessionContent, turnContent } from '../../ai/cliRuntime/historySync.js';
import { withSessionLock, takeSession, returnSession } from '../../ai/cliRuntime/sessionPool.js';

export const USE_TOOL = 'use_tool';
const MAX_ALIAS = 64 - TOOL_PREFIX.length;
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const STATUS_BY_ERROR = {
  rate_limit: 429, authentication_failed: 401, billing_error: 402, invalid_request: 400,
  server_error: 500, overloaded: 529, max_output_tokens: 400,
};

const digest = (text, length = 12) => createHash('sha256').update(String(text)).digest('hex').slice(0, length);

function toolDefinition(tool) {
  const fn = tool?.function || tool;
  return {
    name: fn?.name,
    description: fn?.description || '',
    inputSchema: fn?.parameters || fn?.input_schema || { type: 'object', properties: {} },
  };
}

/** AGNT's tools as the tool server lists them, with names Claude Code accepts. */
export function buildToolset(tools = []) {
  const entries = [];
  const byAlias = new Map();
  for (const tool of tools) {
    const { name, description, inputSchema } = toolDefinition(tool);
    if (!name) continue;
    const valid = /^[a-zA-Z0-9_-]+$/.test(name) && name.length <= MAX_ALIAS;
    const alias = valid ? name : `${name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, MAX_ALIAS - 13)}_${digest(name)}`;
    if (byAlias.has(alias) || alias === USE_TOOL) continue;
    byAlias.set(alias, name);
    entries.push({ alias, name, description, inputSchema: inputSchema?.type ? inputSchema : { type: 'object', ...inputSchema } });
  }
  if (entries.length) {
    entries.push({
      alias: USE_TOOL,
      name: USE_TOOL,
      description: 'Run one of your tools that is not in this list, for example one you just loaded with discover_tools. Give its exact name and its arguments.',
      inputSchema: { type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object' } }, required: ['name'] },
    });
  }
  return { tools: entries, byAlias, fingerprint: digest(entries.map((entry) => entry.alias).sort().join(','), 16) };
}

function agntToolCall(id, alias, input, byAlias) {
  if (alias === USE_TOOL) {
    return { id, type: 'function', function: { name: String(input?.name || ''), arguments: JSON.stringify(input?.arguments || {}) } };
  }
  return { id, type: 'function', function: { name: byAlias.get(alias) || alias, arguments: JSON.stringify(input || {}) } };
}

function providerError(message, status) {
  const error = new Error(message);
  error.status = status;
  error.provider = 'claude-code';
  return error;
}

function errorFromResult(result, errorKind) {
  const text = String(result?.result || result?.errors?.join?.('; ') || result?.subtype || 'Claude Code reported an error');
  const fromText = /API Error:\s*(\d{3})/.exec(text);
  const status = fromText ? Number(fromText[1]) : (STATUS_BY_ERROR[errorKind] || (result?.subtype === 'error_max_turns' ? 400 : 500));
  return providerError(text, status);
}

function imageBlocks(context) {
  return (context?.imageData || [])
    .filter((image) => image?.data && image?.type && !image.unsupported)
    .map((image) => ({ type: 'image', source: { type: 'base64', media_type: image.type, data: image.data } }));
}

/** Reads one model step: up to the next tool calls, or to the final answer. */
async function readStep(session, onChunk, signal) {
  let text = '';
  let thinking = '';
  let usage = {};
  let stopReason = null;
  let errorKind = null;
  const calls = [];
  const byIndex = new Map();
  const { byAlias } = session.toolset;

  const build = () => {
    const content = [];
    if (text) content.push({ type: 'text', text });
    for (const call of calls) content.push({ type: 'tool_use', id: call.id, name: call.function.name, input: JSON.parse(call.function.arguments) });
    return {
      responseMessage: { role: 'assistant', content: content.length ? content : [{ type: 'text', text: ' ' }] },
      toolCalls: calls,
      usage: usage.input_tokens || usage.output_tokens ? usage : undefined,
    };
  };

  for (;;) {
    const event = await session.next(signal);
    if (event.type === '__exit') {
      const detail = session.stderr.trim().split('\n').slice(-3).join(' ');
      throw providerError(`Claude Code stopped unexpectedly${event.code != null ? ` (exit ${event.code})` : ''}${detail ? `: ${detail}` : ''}`, 503);
    }
    if (event.type === 'assistant' && event.error) { errorKind = event.error; continue; }
    if (event.type === 'result') {
      if (event.is_error || (event.subtype && event.subtype !== 'success')) throw errorFromResult(event, errorKind);
      if (!text && !calls.length && typeof event.result === 'string') text = event.result;
      return build();
    }
    if (event.type !== 'stream_event' || event.parent_tool_use_id) continue;

    const raw = event.event || {};
    switch (raw.type) {
      case 'message_start':
        text = ''; thinking = ''; stopReason = null; byIndex.clear();
        usage = { ...usage, ...(raw.message?.usage || {}) };
        break;
      case 'content_block_start': {
        const block = raw.content_block || {};
        if (block.type === 'tool_use') {
          const entry = { id: block.id, alias: String(block.name || '').replace(TOOL_PREFIX, ''), json: '' };
          byIndex.set(raw.index, entry);
          onChunk?.({ type: 'tool_call_delta', index: calls.length, toolCall: { id: block.id, type: 'function', function: { name: byAlias.get(entry.alias) || entry.alias, arguments: '' } } });
        }
        break;
      }
      case 'content_block_delta': {
        const delta = raw.delta || {};
        if (delta.type === 'text_delta' && delta.text) {
          text += delta.text;
          onChunk?.({ type: 'content', delta: delta.text, accumulated: text });
        } else if (delta.type === 'thinking_delta' && delta.thinking) {
          thinking += delta.thinking;
          onChunk?.({ type: 'reasoning', delta: delta.thinking, accumulated: thinking });
        } else if (delta.type === 'input_json_delta') {
          const entry = byIndex.get(raw.index);
          if (entry) entry.json += delta.partial_json || '';
        }
        break;
      }
      case 'content_block_stop': {
        const entry = byIndex.get(raw.index);
        if (entry) {
          let input = {};
          try { input = entry.json ? JSON.parse(entry.json) : {}; } catch { input = {}; }
          const call = agntToolCall(entry.id, entry.alias, input, byAlias);
          calls.push(call);
          session.expectCalls([{ id: entry.id, alias: entry.alias }]);
          onChunk?.({ type: 'tool_call_delta', index: calls.length - 1, toolCall: call });
          onChunk?.({ type: 'tool_call_complete', index: calls.length - 1, toolCall: call });
        }
        break;
      }
      case 'message_delta':
        stopReason = raw.delta?.stop_reason ?? stopReason;
        usage = { ...usage, ...(raw.usage || {}) };
        break;
      case 'message_stop':
        if (stopReason === 'tool_use' && calls.length) return build();
        break;
      default:
        break;
    }
  }
}

export class ClaudeBinaryAdapter extends BaseAdapter {
  /**
   * @param {object} client   the Claude Code client from LlmService (supplies the sign-in)
   * @param {string} model
   * @param {object} [options]  reasoningValue, conversationId; tests: binary, runtimeDir, env
   */
  constructor(client, model, options = {}) {
    super(client, model);
    this.provider = 'claude-code';
    this.options = options;
  }

  deferredToolStyle() { return null; }

  async call(messages, tools, context = {}) {
    return this.callStream(messages, tools, null, context);
  }

  async callStream(messages, tools, onChunk, context = {}) {
    const token = await this.currentToken();
    const { system, conversation } = splitSystem(messages);
    const toolset = buildToolset(tools);
    const effort = EFFORTS.has(this.options.reasoningValue) ? this.options.reasoningValue : null;
    const conversationId = context?.conversationId || this.options.conversationId || null;
    const key = conversationId
      ? `conversation:${conversationId}`
      : `call:${digest(`${system.slice(0, 4000)}\n${conversation[0] ? skeletonOf(conversation[0]) : ''}`, 24)}`;

    return withSessionLock(key, async () => {
      let session = takeSession(key);
      let plan = session ? planSync(session.sync, conversation) : { mode: 'fresh' };
      const changed = session && (session.model !== this.model || session.token !== token || session.effort !== effort
        || session.systemPrompt !== system || session.toolset.fingerprint !== toolset.fingerprint);

      if (session && plan.mode === 'fresh') { session.kill(); session = null; }
      if (session && changed && plan.mode === 'turn') {
        const { sessionId, sync } = session;
        session.close();
        session = await this.startSession({ system, token, effort, toolset, resumeId: sessionId });
        session.sync = sync;
      }
      if (!session) {
        session = await this.startSession({ system, token, effort, toolset });
        plan = { mode: 'fresh' };
      }

      if (plan.mode === 'fresh') session.send([...freshSessionContent(conversation), ...imageBlocks(context)]);
      else if (plan.mode === 'turn') session.send([...turnContent(plan.messages), ...imageBlocks(context)]);
      else {
        plan.results.forEach((result, index) => {
          const last = index === plan.results.length - 1;
          session.deliver(result.id, last && plan.note ? `${result.content}\n\n${plan.note}` : result.content, result.isError);
        });
      }

      let step;
      try {
        step = await readStep(session, onChunk, context?.abortSignal);
      } catch (error) {
        session.kill();
        throw error;
      }
      session.sync = {
        skeletons: [...conversation.map(skeletonOf), skeletonOf(step.responseMessage)],
        outstanding: step.toolCalls.map((call) => call.id),
      };
      if (conversationId || step.toolCalls.length) returnSession(key, session);
      else session.close();
      return step;
    });
  }

  formatToolResults(toolExecutionResults) {
    return [{
      role: 'user',
      content: toolExecutionResults.map((result) => ({
        type: 'tool_result',
        tool_use_id: result.tool_call_id,
        content: typeof result.content === 'string' ? result.content : JSON.stringify(result.content ?? ''),
      })),
    }];
  }

  async currentToken() {
    const connection = this.client?.agntConnection;
    const token = connection ? await connection.getAccessToken() : this.client?.authToken;
    if (!token) throw providerError('Claude Code is not connected.', 401);
    return token;
  }

  async startSession({ system, token, effort, toolset, resumeId = null }) {
    const runtimeDir = this.options.runtimeDir || PathManager.getDataPath('claude-runtime');
    const session = new ClaudeSession({
      binary: this.options.binary || resolveClaudeBinary(),
      model: this.model,
      systemPrompt: system,
      token,
      effort,
      resumeId,
      workDir: path.join(runtimeDir, 'work'),
      configDir: path.join(runtimeDir, 'config'),
      env: this.options.env,
    });
    session.setToolset(toolset);
    await session.start();
    return session;
  }
}

/** Whether the `claude-code` provider runs through the Claude Code app. */
export function claudeCodeUsesBinary(env = process.env) {
  return String(env.AGNT_CLAUDE_TRANSPORT || '').toLowerCase() === 'binary';
}
