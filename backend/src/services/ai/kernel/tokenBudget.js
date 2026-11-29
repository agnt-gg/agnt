import { getModelMetadata } from '../providerConfigs.js';

// Rough token estimation (1 token ≈ 3.5 characters for more accurate estimation)
const CHARS_PER_TOKEN = 3.5;
// Provider tokenizers count JSON structure, tool-call payloads, multimodal blocks,
// and schema wrappers differently. Bias high so context management triggers before
// the provider's hard limit instead of a few tokens after it.
const TOKEN_ESTIMATE_SAFETY_FACTOR = 1.12;
const MESSAGE_OVERHEAD_TOKENS = 12;

// Dense JSON — tool schemas above all — tokenizes FAR more efficiently than
// prose. Repeated structural keys ("type":"string", "description":, "required":)
// collapse to single BPE tokens, so the prose ratio structurally OVERcounts them.
//
// Measured against o200k_base over the live 295-tool surface (2026-07-25):
//   whole array           4.75 chars/token
//   per-tool p05          4.49
//   worst random subset   4.63   (30 samples, n = 10..295)
//   worst single tool     3.89   (generate_image)
// The shared prose estimator scored the same block at 3.125 chars/token — a
// 1.52x overcount (182,251 vs a real 120,021). That inflation drove
// availableTokens NEGATIVE on every model with a <=200k window, clamped the
// budget to MIN_AVAILABLE_TOKENS, and made Strategy 4 delete the user's
// conversation on chats as short as two turns.
//
// 4.0 keeps ~19% headroom against the measured whole-array ratio, which covers
// cross-tokenizer drift (Anthropic / Llama tokenizers differ from o200k) while
// no longer hallucinating an overflow that does not exist.
const CHARS_PER_TOKEN_JSON_SCHEMA = 4.0;

/**
 * Estimate tokens for a tool-schema array using the dense-JSON ratio.
 *
 * Deliberately NOT estimateTokens(): that applies the prose ratio plus a 1.12
 * safety factor, which is correct for message content and wrong by 1.52x for
 * schemas. Keep the two estimators separate so neither has to compromise.
 */
function estimateToolTokens(tools) {
  if (!tools) return 0;
  let serialized;
  try {
    serialized = JSON.stringify(tools);
  } catch {
    serialized = String(tools);
  }
  if (!serialized) return 0;
  return Math.ceil(serialized.length / CHARS_PER_TOKEN_JSON_SCHEMA);
}

// Fallback token limit when model metadata isn't available
const DEFAULT_TOKEN_LIMIT = 128000;
const RESPONSE_BUFFER = 8000;
// Reasoning models (gpt-5.x, o3/o4, Codex Responses API) routinely spend
// tens of thousands of output tokens on hidden chain-of-thought before
// visible content. The 8k default leaves no headroom and the provider
// rejects the request with "input exceeds context window" once reasoning
// tokens are counted.
const REASONING_RESPONSE_BUFFER = 32_000;

/**
 * Estimate token count for text
 */
function estimateTokens(text) {
  if (!text) return 0;
  if (typeof text === 'object') {
    text = JSON.stringify(text);
  }
  return Math.ceil((text.length / CHARS_PER_TOKEN) * TOKEN_ESTIMATE_SAFETY_FACTOR);
}

function estimateSerializedTokens(value) {
  if (value === undefined || value === null) return 0;
  try {
    return estimateTokens(JSON.stringify(value));
  } catch {
    return estimateTokens(String(value));
  }
}

function estimateContentTokens(content) {
  if (!content) return 0;

  if (typeof content === 'string') {
    return estimateTokens(content);
  }

  if (Array.isArray(content)) {
    return content.reduce((sum, block) => {
      if (!block) return sum;
      if (typeof block === 'string') return sum + estimateTokens(block);

      // Common text-bearing blocks: OpenAI, Anthropic, and Gemini wrappers.
      if (typeof block.text === 'string') return sum + estimateTokens(block.text);
      if (block.content !== undefined) return sum + estimateContentTokens(block.content);

      // Multimodal blocks are easy to undercount because payloads usually live
      // under provider-specific fields instead of `text`.
      if (block.image_url?.url) return sum + estimateTokens(block.image_url.url);
      if (block.source?.data) return sum + estimateTokens(block.source.data);
      if (block.inlineData?.data) return sum + estimateTokens(block.inlineData.data);

      // Tool-use blocks include input JSON under `input`; unknown blocks still
      // cost tokens when serialized into the provider request.
      return sum + estimateSerializedTokens(block);
    }, 0);
  }

  return estimateSerializedTokens(content);
}

/**
 * Family-prefix heuristic table — used as a cold-start fallback when no exact
 * metadata is registered yet (chat fires before /models fetch, or a model
 * that hasn't been added to providerConfigs.modelMetadata).
 *
 * The table is hand-maintained but only needs entries for *families*, not
 * individual models — so it scales with model lineages, not releases.
 *
 * Conservative-by-design when wrong: under-reporting causes premature
 * compression (safe). Over-reporting causes one user request to hit a
 * provider error before the next /models fetch heals it (acceptable).
 */
const FAMILY_CONTEXT_WINDOWS = [
  // OpenAI / Codex
  [/^gpt-5/i, 400_000],
  [/^gpt-4\.1/i, 1_000_000],
  [/^gpt-4o/i, 128_000],
  [/^o[34]/i, 200_000],
  // Anthropic
  [/^claude-opus-4/i, 200_000],
  [/^claude-sonnet-4/i, 200_000],
  [/^claude-haiku-4/i, 200_000],
  // Gemini
  [/^gemini-3/i, 1_048_576],
  [/^gemini-2\.5/i, 1_048_576],
  // xAI / Grok
  [/^grok-4/i, 256_000],
  [/^grok-3/i, 131_072],
  // DeepSeek
  [/^deepseek-(chat|reasoner|v\d)/i, 128_000],
  // Generic Llama / Qwen / Kimi (also covers Chutes-hosted prefixed variants)
  [/^kimi-k2/i, 256_000],
  [/kimi-k2/i, 256_000],
  [/^moonshotai\/kimi-k2/i, 256_000],
  [/llama-?3\.[1-9]/i, 131_072],
  [/qwen3/i, 131_072],
  [/^zai-org\/glm-5/i, 200_000],
  [/^glm-5/i, 200_000],
];

function inferContextWindowFromFamily(modelId) {
  if (!modelId) return null;
  for (const [pattern, ctx] of FAMILY_CONTEXT_WINDOWS) {
    if (pattern.test(modelId)) return ctx;
  }
  return null;
}

/**
 * Output buffer reserved for the model's response. Most providers complete
 * within 8k, but reasoning models (gpt-5.x, o3/o4, Codex Responses) consume
 * far more on hidden chain-of-thought; we reserve more so compression
 * triggers before reasoning tokens push us past the hard limit.
 *
 * The reserve also SCALES with the context window. A flat 8k is 6.25% of a
 * 128k window but only 0.8% of a 1M window — at that scale the estimator's
 * structural undercount of dense JSON/code (see getProviderSafetyMargin)
 * easily exceeds the fixed margin, so the request sails past the budget and
 * the provider rejects it (e.g. Anthropic "1004527 tokens > 1000000"). We
 * reserve at least CONTEXT_RESERVE_FRACTION of the window so headroom grows
 * with the window instead of vanishing.
 */
const CONTEXT_RESERVE_FRACTION = 0.06;
function getResponseBuffer(model, provider, contextWindow = DEFAULT_TOKEN_LIMIT) {
  let base = RESPONSE_BUFFER;
  if (provider === 'openai-codex') {
    base = REASONING_RESPONSE_BUFFER;
  } else if (model && (/^gpt-5/i.test(model) || /^o[34]/i.test(model))) {
    base = REASONING_RESPONSE_BUFFER;
  }
  const scaled = Math.ceil((contextWindow || DEFAULT_TOKEN_LIMIT) * CONTEXT_RESERVE_FRACTION);
  return Math.max(base, scaled);
}

/**
 * Multiplier on the available-input budget. The chars/3.5 * 1.12 estimator
 * assumes a fixed 3.125 chars/token, but real BPE tokenization of the
 * content that dominates an agentic conversation — code, JSON tool outputs,
 * URLs, tool schemas — runs closer to 2.6-3.0 chars/token, so the estimator
 * structurally UNDERcounts. Left uncorrected, the preflight sees ~964k while
 * the provider counts ~1.0M and rejects the request. A sub-1.0 margin pulls
 * the compression trigger below the real ceiling for every provider; Codex
 * stays slightly tighter because its Responses API also replays encrypted
 * reasoning items the estimator can't fully see.
 */
function getProviderSafetyMargin(model, provider) {
  if (provider === 'openai-codex') return 0.93;
  return 0.94;
}

/**
 * Get effective token limit for a model.
 * Resolution order:
 *   1. Exact metadata via getModelMetadata (static + dynamic cache)
 *   2. Family-prefix heuristic (cold-start fallback before /models fetch)
 *   3. DEFAULT_TOKEN_LIMIT (last-resort fallback)
 */
function getTokenLimit(model, provider) {
  const { availableTokens } = getContextBudget(model, provider);
  return availableTokens;
}

/**
 * Resolve the full context budget for a model in one place so callers see
 * a consistent (contextWindow, outputBuffer, availableTokens) triple.
 */
function getContextBudget(model, provider, options = {}) {
  const hasLoadedWindow = Number.isSafeInteger(options.contextWindow) && options.contextWindow > 0;
  let contextWindow = hasLoadedWindow ? options.contextWindow : DEFAULT_TOKEN_LIMIT;
  if (!hasLoadedWindow && provider && model) {
    const meta = getModelMetadata(provider, model);
    if (meta?.contextWindow) {
      contextWindow = meta.contextWindow;
    } else {
      const familyWindow = inferContextWindowFromFamily(model);
      if (familyWindow) {
        console.log(`[Context Manager] Using family-prefix heuristic for ${provider}/${model}: ${familyWindow}`);
        contextWindow = familyWindow;
      }
    }
  }
  const outputBuffer = Number.isSafeInteger(options.outputBuffer) && options.outputBuffer > 0
    ? options.outputBuffer : getResponseBuffer(model, provider, contextWindow);
  const margin = getProviderSafetyMargin(model, provider);
  const availableTokens = Math.floor((contextWindow - outputBuffer) * margin);
  return { contextWindow, outputBuffer, availableTokens };
}

/**
 * Estimate tokens for a message array
 */
function estimateMessagesTokens(messages) {
  if (!Array.isArray(messages)) return 0;

  return messages.reduce((total, message) => {
    if (!message || typeof message !== 'object') return total;

    let messageTokens = estimateContentTokens(message.content);

    // Gemini vision injection uses `parts`; OpenAI/Anthropic use `content`.
    messageTokens += estimateContentTokens(message.parts);

    // Assistant tool call arguments can be huge and were previously invisible
    // to context management even though providers count them in the request.
    messageTokens += estimateSerializedTokens(message.tool_calls);
    messageTokens += estimateSerializedTokens(message.function_call);
    messageTokens += estimateTokens(message.reasoning_content || '');

    // Codex / OpenAI Responses adapters stash replayable output items
    // (encrypted reasoning blobs, function calls, assistant messages) on each
    // assistant message and replay them verbatim to the provider on the next
    // turn. They were previously invisible to context management even though
    // Codex counts every byte against the input window — so the preflight
    // saw, e.g., 60k while Codex saw 250k and rejected with
    // "input exceeds the context window". Count them now so manageContext
    // can shed whole oldest turns (Strategy 3) before the request fails.
    messageTokens += estimateSerializedTokens(message._responsesOutputItems);

    // Add overhead for role, name, tool_call_id, and provider framing.
    messageTokens += MESSAGE_OVERHEAD_TOKENS;
    if (message.name) messageTokens += estimateTokens(message.name);
    if (message.tool_call_id) messageTokens += estimateTokens(message.tool_call_id);

    return total + messageTokens;
  }, 0);
}

/**
 * Truncate content to fit within token limit
 */
function truncateContent(content, maxTokens) {
  if (!content) return content;

  const currentTokens = estimateTokens(content);
  if (currentTokens <= maxTokens) return content;

  // Calculate target character count
  const targetChars = maxTokens * CHARS_PER_TOKEN;

  if (typeof content === 'string') {
    // For strings, truncate and add indicator
    const truncated = content.substring(0, targetChars - 100);
    return truncated + '\n\n[Content truncated due to length - showing first ' + Math.round(truncated.length / 1000) + 'k characters]';
  }

  // For objects, stringify and truncate
  const stringified = JSON.stringify(content);
  if (stringified.length <= targetChars) return content;

  const truncated = stringified.substring(0, targetChars - 100);
  return truncated + '\n[Object truncated due to length]';
}


export {
  CHARS_PER_TOKEN,
  TOKEN_ESTIMATE_SAFETY_FACTOR,
  MESSAGE_OVERHEAD_TOKENS,
  estimateTokens,
  estimateContentTokens,
  estimateToolTokens,
  estimateSerializedTokens,
  getTokenLimit,
  getContextBudget,
  estimateMessagesTokens,
  truncateContent,
};
