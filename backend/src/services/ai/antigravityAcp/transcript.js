/**
 * Translation between OpenAI chat-completions requests (what AGNT's adapters
 * send) and Agent Client Protocol prompts (what `agy acp` accepts).
 *
 * Pure functions only, so the mapping is testable without a running agent.
 */

/** A rebuilt session gets earlier tool output in brief; the model can run the tool again. */
const MAX_HISTORY_TOOL_RESULT_CHARS = 4_000;
/** Rebuilt history keeps the newest turns within this many characters. */
const MAX_HISTORY_CHARS = 150_000;

/** Prefix agy before 1.5.27 put in front of tools served by the MCP server named `agnt`. */
export const RELAY_SERVER_NAME = 'agnt';
export const RELAY_TOOL_PREFIX = `mcp_${RELAY_SERVER_NAME}_`;
/** agy 1.5.27+ calls every MCP tool through this one built-in, naming the server and tool in its input. */
export const MCP_CALL_TOOL = 'call_mcp_tool';
/** agy adds `_<8 hex>` to a server name already in use by another live session. */
const RELAY_SERVER_PATTERN = new RegExp(`^${RELAY_SERVER_NAME}(?:_[0-9a-f]{8})?$`);

/**
 * The AGNT tool a tool call from agy targets, or null when it targets anything else
 * (an agy built-in, or another MCP server).
 * @param {{ name?: string, title?: string, rawInput?: object, args?: object }} toolCall
 * @returns {string|null}
 */
export function relayToolNameOf(toolCall) {
  const name = String(toolCall?.name || '');
  if (name.startsWith(RELAY_TOOL_PREFIX)) return name.slice(RELAY_TOOL_PREFIX.length) || null;
  if (name !== MCP_CALL_TOOL) return null;
  const input = toolCall.rawInput || toolCall.args || {};
  if (!RELAY_SERVER_PATTERN.test(String(input.ServerName || ''))) return null;
  return typeof input.ToolName === 'string' && input.ToolName ? input.ToolName : null;
}

/** A short label for a tool call agy asked to run, for refusals and logs. */
export function toolCallLabel(toolCall) {
  const name = String(toolCall?.name || '');
  if (name === MCP_CALL_TOOL) {
    const input = toolCall.rawInput || toolCall.args || {};
    return `${input.ServerName || '?'}/${input.ToolName || '?'}`;
  }
  return name || String(toolCall?.title || 'a built-in tool');
}

export function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : String(content);
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part?.type === 'text' || typeof part?.text === 'string') return part.text || '';
      if (part?.type === 'image_url') return '[image]';
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

/** data: URL image parts → ACP image content blocks. Remote URLs are not fetched. */
export function imageBlocksOf(content) {
  if (!Array.isArray(content)) return [];
  const blocks = [];
  for (const part of content) {
    const url = part?.type === 'image_url' ? (part.image_url?.url ?? part.image_url) : null;
    const match = typeof url === 'string' ? url.match(/^data:([^;,]+);base64,(.+)$/s) : null;
    if (match) blocks.push({ type: 'image', mimeType: match[1], data: match[2] });
  }
  return blocks;
}

export function splitSystemMessages(messages = []) {
  const system = [];
  const conversation = [];
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    if (message.role === 'system' || message.role === 'developer') system.push(textOf(message.content));
    else conversation.push(message);
  }
  return { systemText: system.filter(Boolean).join('\n\n'), conversation };
}

/**
 * The messages after the last assistant message that requested tools.
 * @returns {{ toolResults: Array<{toolCallId: string, text: string}>, following: object[] }|null}
 *   null when the conversation does not end in tool results.
 */
export function trailingToolResults(conversation = []) {
  let index = conversation.length - 1;
  const following = [];
  while (index >= 0 && conversation[index].role !== 'tool' && conversation[index].role !== 'assistant') {
    following.unshift(conversation[index]);
    index--;
  }
  const toolResults = [];
  while (index >= 0 && conversation[index].role === 'tool') {
    toolResults.unshift({ toolCallId: conversation[index].tool_call_id, text: textOf(conversation[index].content) });
    index--;
  }
  if (toolResults.length === 0) return null;
  const assistant = conversation[index];
  if (!assistant || assistant.role !== 'assistant' || !Array.isArray(assistant.tool_calls)) return null;
  return { toolResults, following };
}

/** OpenAI function tools → MCP tool definitions. */
export function toMcpTools(tools = []) {
  const result = [];
  for (const tool of tools || []) {
    const fn = tool?.type === 'function' ? tool.function : tool?.function || tool;
    if (!fn?.name) continue;
    result.push({
      name: fn.name,
      description: fn.description || '',
      inputSchema: fn.parameters && typeof fn.parameters === 'object' ? fn.parameters : { type: 'object', properties: {} },
    });
  }
  return result;
}

export function buildSystemPrompt(agntSystemText, { deferredToolNames = [] } = {}) {
  const deferredRule = deferredToolNames.length
    ? [`- These tools of yours are not listed directly: ${deferredToolNames.join(', ')}. Run any of them with the use_tool tool (name and arguments); the describe_tool tool shows its parameters first.`]
    : [];
  return [
    'You are the language model inside AGNT, an AI application. You are not acting as a coding agent.',
    "AGNT's instructions below are your primary instructions. They take precedence over any default identity, persona, workflow or formatting guidance you were given.",
    '',
    'Environment rules:',
    `- Your only tools are AGNT's tools, served by the MCP server named ${RELAY_SERVER_NAME}. AGNT runs them and returns their results.`,
    `- When AGNT's instructions name a tool (for example web_search), call that tool on the ${RELAY_SERVER_NAME} server: as ${RELAY_TOOL_PREFIX}web_search when it is listed under that name, otherwise through ${MCP_CALL_TOOL} with that server and ToolName web_search.`,
    `- Built-in file, terminal, browser, search and web tools are not available here. Never call them. ${MCP_CALL_TOOL} is allowed only for the ${RELAY_SERVER_NAME} server.`,
    ...deferredRule,
    '- Do not create plans, task lists, walkthroughs or artifacts unless AGNT asks for them. Answer in the chat.',
    "- Never mention this environment, MCP, or the Antigravity agent. Speak as AGNT's assistant.",
    '',
    '<agnt_instructions>',
    agntSystemText || 'You are a helpful assistant.',
    '</agnt_instructions>',
  ].join('\n');
}

function clip(text, limit) {
  return text.length > limit ? `${text.slice(0, limit)}\n[... ${text.length - limit} more characters]` : text;
}

function renderAssistant(message) {
  const lines = [];
  const text = textOf(message.content);
  if (text) lines.push(text);
  for (const call of message.tool_calls || []) {
    lines.push(`[called tool ${call.function?.name} with ${call.function?.arguments || '{}'}]`);
  }
  return lines.join('\n');
}

/** The newest turns that fit in MAX_HISTORY_CHARS, marking any cut. */
function newestTurns(turns) {
  let total = 0;
  let first = turns.length;
  while (first > 0 && total + turns[first - 1].length <= MAX_HISTORY_CHARS) {
    first--;
    total += turns[first].length + 1;
  }
  if (first === turns.length && turns.length > 0) return ['[earlier conversation omitted]', clip(turns[turns.length - 1], MAX_HISTORY_CHARS)];
  return first > 0 ? ['[earlier conversation omitted]', ...turns.slice(first)] : turns;
}

/**
 * Render a conversation as the first prompt of a fresh agy session: used
 * when no session holds it yet (first turn, after a restart, or after the
 * history changed).
 * @returns {Array<object>} ACP content blocks
 */
export function renderPrompt(conversation = []) {
  const lastUserIndex = conversation.map((m) => m.role).lastIndexOf('user');
  const endsWithUser = lastUserIndex === conversation.length - 1;
  const history = endsWithUser ? conversation.slice(0, lastUserIndex) : conversation;
  const finalUser = endsWithUser ? conversation[lastUserIndex] : null;

  const toolNames = new Map();
  for (const message of conversation) {
    for (const call of message.tool_calls || []) toolNames.set(call.id, call.function?.name);
  }

  const blocks = [];
  if (history.length > 0) {
    const turns = history.map((message) => {
      if (message.role === 'assistant') return `<turn role="assistant">\n${renderAssistant(message)}\n</turn>`;
      if (message.role === 'tool') {
        const name = toolNames.get(message.tool_call_id) || 'tool';
        return `<turn role="tool_result" tool="${name}">\n${clip(textOf(message.content), MAX_HISTORY_TOOL_RESULT_CHARS)}\n</turn>`;
      }
      return `<turn role="user">\n${textOf(message.content)}\n</turn>`;
    });
    blocks.push({
      type: 'text',
      text: [
        'Conversation so far in AGNT (earlier tool calls already ran; do not repeat them unless needed):',
        '<conversation_history>',
        ...newestTurns(turns),
        '</conversation_history>',
        finalUser ? '' : 'Continue from the latest tool results above and finish answering the user.',
      ].join('\n'),
    });
  }
  if (finalUser) {
    const text = textOf(finalUser.content);
    blocks.push({ type: 'text', text: history.length > 0 ? `Latest user message:\n${text}` : text || '(empty message)' });
    blocks.push(...imageBlocksOf(finalUser.content));
  }
  if (blocks.length === 0) blocks.push({ type: 'text', text: '(empty message)' });
  return blocks;
}

/**
 * The prompt for a new turn in a session that already holds the
 * conversation: only the new user messages, with their images.
 * @returns {Array<object>} ACP content blocks
 */
export function renderTurn(messages = []) {
  const blocks = [];
  for (const message of messages) {
    const text = textOf(message.content);
    if (text) blocks.push({ type: 'text', text });
    blocks.push(...imageBlocksOf(message.content));
  }
  return blocks.length > 0 ? blocks : [{ type: 'text', text: '(empty message)' }];
}

/** Text for messages AGNT appended after tool results (for example a user steering note). */
export function renderFollowing(messages = []) {
  return messages.map((message) => textOf(message.content)).filter(Boolean).join('\n\n');
}

/** ACP usage → OpenAI usage. agy's inputTokens excludes cached reads; outputTokens includes thoughts. */
export function toOpenAiUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined;
  const input = Number(usage.inputTokens) || 0;
  const cached = Number(usage.cachedReadTokens) || 0;
  const output = Number(usage.outputTokens) || 0;
  const thoughts = Number(usage.thoughtTokens) || 0;
  return {
    prompt_tokens: input + cached,
    completion_tokens: output,
    total_tokens: input + cached + output,
    prompt_tokens_details: { cached_tokens: cached },
    completion_tokens_details: { reasoning_tokens: thoughts },
  };
}

const THOUGHT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh']);

/**
 * AGNT model id (+ optional reasoning effort) → agy model value and thought level.
 * Accepts base ids ("gemini-4-neon") and level-suffixed ids ("gemini-4-neon-high").
 */
export function resolveModelSelection(modelId, reasoningEffort, availableModels = []) {
  const requested = String(modelId || '').trim();
  const available = new Set(availableModels);
  let model = requested;
  let level = null;
  if (!available.has(requested)) {
    const match = requested.match(/^(.*)-(low|medium|high|xhigh)$/);
    if (match && (available.size === 0 || available.has(match[1]))) {
      model = match[1];
      level = match[2];
    }
  }
  const effort = String(reasoningEffort || '').toLowerCase();
  if (effort === 'max') level = 'xhigh';
  else if (THOUGHT_LEVELS.has(effort)) level = effort;
  return { model, level };
}
