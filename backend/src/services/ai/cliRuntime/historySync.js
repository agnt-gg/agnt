/**
 * Keeps a long-running Claude Code session in step with the message history
 * AGNT's agent loop sends on every model call.
 *
 * The loop resends the whole conversation each round and rewrites old turns
 * as it goes (cache markers, shortened tool results, text-only history on the
 * next user turn). A session already holds the real turns, so it only needs
 * what is new. These functions work out what that is, or that the history has
 * moved on in a way a running session cannot follow and a new one must start.
 */
import { createHash } from 'node:crypto';
import { USER_STEER_HEADER } from '../../../utils/shared/turnContinuity.js';
import { stripMemoryDigest } from '../../../utils/shared/memoryDigest.js';
import { stripOmittedRoundsNote } from '../../../utils/omittedRoundsNote.js';

const digest = (text) => createHash('sha256').update(String(text)).digest('hex').slice(0, 16);

const TEXT_BLOCK_TYPES = new Set(['text', 'input_text', 'output_text']);

/** The plain text of message content, in any of AGNT's shapes. */
export function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && TEXT_BLOCK_TYPES.has(block.type) && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function resultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((block) => (block?.type === 'text' ? block.text : JSON.stringify(block))).join('\n');
  return content == null ? '' : JSON.stringify(content);
}

function parseArguments(raw) {
  if (raw && typeof raw === 'object') return raw;
  try { return raw ? JSON.parse(raw) : {}; } catch { return {}; }
}

/** The system prompt and the rest of the conversation. */
export function splitSystem(messages) {
  const system = [];
  const conversation = [];
  for (const message of messages || []) (message?.role === 'system' ? system : conversation).push(message);
  return { system: system.map((message) => textOf(message.content)).filter(Boolean).join('\n\n'), conversation };
}

/** Tool results a message carries, in the Anthropic or OpenAI shape. */
export function toolResultsOf(message) {
  if (!message) return [];
  if (message.role === 'tool') return [{ id: message.tool_call_id, content: resultText(message.content), isError: false }];
  if (message.role !== 'user' || !Array.isArray(message.content)) return [];
  return message.content
    .filter((block) => block?.type === 'tool_result')
    .map((block) => ({ id: block.tool_use_id, content: resultText(block.content), isError: block.is_error === true }));
}

/** Tool calls an assistant message makes, in either shape. */
export function toolCallsOf(message) {
  if (message?.role !== 'assistant') return [];
  const calls = [];
  for (const call of message.tool_calls || []) calls.push({ id: call.id, name: call.function?.name, input: parseArguments(call.function?.arguments) });
  if (Array.isArray(message.content)) {
    for (const block of message.content) if (block?.type === 'tool_use') calls.push({ id: block.id, name: block.name, input: block.input || {} });
  }
  return calls;
}

/** Text a user message carries besides tool results. */
export function userTextOf(message) {
  if (message?.role !== 'user') return '';
  if (!Array.isArray(message.content)) return textOf(message.content);
  return textOf(message.content.filter((block) => block?.type !== 'tool_result'));
}

/** Images a user message carries, as Anthropic image blocks. */
export function imagesOf(message) {
  if (message?.role !== 'user' || !Array.isArray(message.content)) return [];
  return message.content.filter((block) => block?.type === 'image' && block.source);
}

/**
 * An identity for one message that survives the rewrites AGNT makes to old
 * turns: tool turns are known by their call ids, text turns by their text
 * (without the task-memory packet, which is not stored with the message, or
 * the note context management adds when it leaves out earlier tool rounds).
 */
export function skeletonOf(message) {
  const results = toolResultsOf(message);
  if (results.length) return `R:${results.map((result) => result.id).join(',')}`;
  const calls = toolCallsOf(message);
  if (calls.length) return `A:${calls.map((call) => call.id).join(',')}`;
  return `${message?.role === 'assistant' ? 'T' : 'U'}:${digest(stripOmittedRoundsNote(stripMemoryDigest(textOf(message?.content))).trim())}`;
}

const isUserText = (skeleton) => skeleton.startsWith('U:');

function startsWith(list, prefix) {
  if (prefix.length > list.length) return false;
  for (let index = 0; index < prefix.length; index += 1) if (list[index] !== prefix[index]) return false;
  return true;
}

function endsWith(list, suffix) {
  if (suffix.length === 0 || suffix.length > list.length) return false;
  const offset = list.length - suffix.length;
  for (let index = 0; index < suffix.length; index += 1) if (list[offset + index] !== suffix[index]) return false;
  return true;
}

/**
 * What the session has seen that the incoming history still carries. AGNT's
 * context management leaves older messages out of what it sends (the oldest
 * turns, and older tool rounds behind the turn's request); the session
 * already holds them. So when the incoming history opens with messages the
 * session holds, in order, up to and including the last one it holds, that
 * opening is the held part and the rest is new.
 */
function heldPrefix(held, incoming) {
  if (startsWith(incoming, held)) return held;
  let at = 0;
  for (let count = 0; count < incoming.length; count += 1) {
    while (at < held.length && held[at] !== incoming[count]) at += 1;
    if (at === held.length) return held;
    if (at === held.length - 1) return incoming.slice(0, count + 1);
    at += 1;
  }
  return held;
}

/**
 * What to do with a session given the conversation AGNT sent.
 *
 * @param {{ skeletons: string[], outstanding: string[] } | null} state  what the session has seen
 * @returns {{ mode: 'fresh' }
 *   | { mode: 'results', results: {id,content,isError}[], note: string }
 *   | { mode: 'turn', messages: object[] }}
 */
export function planSync(state, conversation) {
  if (!state || state.skeletons.length === 0 || conversation.length === 0) return { mode: 'fresh' };
  const incoming = conversation.map(skeletonOf);
  const held = heldPrefix(state.skeletons, incoming);

  // The same rounds this session produced, plus what is new.
  if (startsWith(incoming, held)) {
    const delta = conversation.slice(held.length);
    if (delta.length === 0 || delta.some((message) => message.role === 'assistant')) return { mode: 'fresh' };
    if (state.outstanding.length) {
      const results = delta.flatMap(toolResultsOf);
      const answered = new Set(results.map((result) => result.id));
      if (!state.outstanding.every((id) => answered.has(id))) return { mode: 'fresh' };
      const last = delta.at(-1);
      const prefix = USER_STEER_HEADER + '\n';
      const steer = last.role === 'user' && typeof last.content === 'string' && last.content.startsWith(prefix)
        ? last.content.slice(prefix.length) : '';
      const note = (steer ? delta.slice(0, -1) : delta).map(userTextOf).filter((text) => text.trim()).join('\n\n');
      return { mode: 'results', results: results.filter((result) => state.outstanding.includes(result.id)), note, ...(steer ? { steer } : {}) };
    }
    if (delta.some((message) => toolResultsOf(message).length)) return { mode: 'fresh' };
    return { mode: 'turn', messages: delta };
  }

  // A new user turn, with earlier turns reduced to their text: the session
  // already holds them, so it matches when the user's own messages agree.
  if (state.outstanding.length) return { mode: 'fresh' };
  let trailing = conversation.length;
  while (trailing > 0 && conversation[trailing - 1].role === 'user' && toolResultsOf(conversation[trailing - 1]).length === 0) trailing -= 1;
  if (trailing === conversation.length) return { mode: 'fresh' };
  const earlierUsers = incoming.slice(0, trailing).filter(isUserText);
  const sessionUsers = state.skeletons.filter(isUserText);
  if (!endsWith(sessionUsers, earlierUsers)) return { mode: 'fresh' };
  return { mode: 'turn', messages: conversation.slice(trailing) };
}

const clipMiddle = (text, max) => (text.length <= max ? text : `${text.slice(0, max)}\n[${text.length - max} more characters]`);

/**
 * The first message for a new session: the conversation so far as text, then
 * the latest user message as itself (with its images), and how much of the
 * conversation that text carries.
 *
 * `heldFrom` is the index of the first message the text carries whole. A long
 * history is cut to `maxChars`, and what falls before the cut never reaches
 * the session, so the caller must not record it as held. A shortened tool
 * result stays held: the message is there, and replaying it would shorten it
 * the same way, so re-sending recovers nothing.
 */
export function buildFreshSession(conversation, { maxToolChars = 4_000, maxChars = 150_000 } = {}) {
  const last = conversation[conversation.length - 1];
  const endsWithUser = last?.role === 'user' && toolResultsOf(last).length === 0;
  const prior = endsWithUser ? conversation.slice(0, -1) : conversation;
  const finalText = endsWithUser ? userTextOf(last) : '';
  const images = endsWithUser ? imagesOf(last) : [];
  if (prior.length === 0) return { blocks: [...images, { type: 'text', text: finalText || ' ' }], heldFrom: 0 };

  const names = new Map();
  const linesFor = (message) => {
    for (const call of toolCallsOf(message)) names.set(call.id, call.name);
    const results = toolResultsOf(message);
    if (results.length) {
      const lines = results.map((result) => `Result of ${names.get(result.id) || 'a tool'}${result.isError ? ' (error)' : ''}: ${clipMiddle(result.content, maxToolChars)}`);
      const note = userTextOf(message);
      if (note.trim()) lines.push(`User: ${note}`);
      return lines;
    }
    const lines = [];
    const text = message.role === 'user' ? userTextOf(message) : textOf(message.content);
    if (text.trim()) lines.push(`${message.role === 'assistant' ? 'Assistant' : 'User'}: ${text}`);
    for (const call of toolCallsOf(message)) lines.push(`Assistant called ${call.name} with ${JSON.stringify(call.input)}`);
    return lines;
  };

  const carried = prior
    .map((message, index) => ({ from: index, text: linesFor(message).join('\n\n') }))
    .filter((entry) => entry.text);

  let history = carried.map((entry) => entry.text).join('\n\n');
  let heldFrom = 0;
  if (history.length > maxChars) {
    const cutAt = history.length - maxChars;
    // Only a message that starts at or after the cut survives whole.
    heldFrom = prior.length;
    let at = 0;
    for (const entry of carried) {
      if (at >= cutAt) { heldFrom = entry.from; break; }
      at += entry.text.length + 2;
    }
    history = `[earlier conversation omitted]\n\n${history.slice(cutAt)}`;
  }

  const tail = endsWithUser ? `\n\nThe user's new message follows.` : '\n\nContinue from where this left off.';
  const blocks = [{ type: 'text', text: `<conversation_so_far>\n${history}\n</conversation_so_far>${tail}` }];
  if (endsWithUser) blocks.push(...images, { type: 'text', text: finalText || ' ' });
  return { blocks, heldFrom };
}

/** The content of {@link buildFreshSession}, for callers that hold nothing. */
export const freshSessionContent = (conversation, options) => buildFreshSession(conversation, options).blocks;

/**
 * What a session holds once a step is done, for the next call's planSync.
 *
 * Only what the session was actually sent is recorded. Messages a fresh replay
 * left outside its cut are left out here too, so the next call replays them
 * instead of sending one new message to a session that never received them.
 */
export function heldAfterStep({ conversation, responseMessage, toolCalls = [], heldFrom = 0 }) {
  return {
    skeletons: [...conversation.slice(heldFrom).map(skeletonOf), skeletonOf(responseMessage)],
    outstanding: toolCalls.map((call) => call.id),
  };
}

/** Content for a new user turn in a running session. */
export function turnContent(messages) {
  const blocks = [];
  for (const message of messages) {
    blocks.push(...imagesOf(message));
    const text = userTextOf(message);
    if (text.trim()) blocks.push({ type: 'text', text });
  }
  return blocks.length ? blocks : [{ type: 'text', text: ' ' }];
}
