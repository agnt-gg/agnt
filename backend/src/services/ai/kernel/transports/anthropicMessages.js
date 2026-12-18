import { injectAnthropicVisionImages, buildAnthropicStreamRequestParams, finalizeAnthropicStreamAttempt } from './anthropicMessagesStream.js';
import { attachAnthropicHelpers } from './anthropicMessagesHelpers.js';
import { appendComputerImages } from '../../../computerUse/observationImages.js';
/**
 * The Anthropic Messages transport — anthropic and claude-code.
 *
 * The largest single transport, and deliberately so: explicit cache
 * breakpoints, extended thinking, adaptive thinking, the Claude Code billing
 * header, prompt-too-long shrinking and tool-pairing repair all live on this
 * wire and nowhere else. It measures 99.2% cache hit rate with a 17x cost
 * reduction, so it is the reference implementation, not a refactor target.
 */
// ALL OF THIS SHOULD BE IN THIS AI.SERVICE

import axios from 'axios';
import { manageContext } from '../contextManager.js';
import { validateToolCalls, createRetryGuidance } from '../../../../utils/shared/toolValidator.js';
import * as ProviderRegistry from '../../ProviderRegistry.js';
import CustomOpenAIProviderService from '../../CustomOpenAIProviderService.js';
import {
  getModelMetadata,
  getProviderConfig,
  getReasoningControl,
  supportsZaiReasoningEffort,
  // Reasoning predicates are defined ONCE, in providerConfigs, and consumed
  // here to build the wire body. This module used to carry its own copies and
  // two had drifted (Groq gpt-oss / qwen3: config said startsWith, this file
  // said exact-match), which silently no-ops the UI toggle on any newly listed
  // model in the gap. Import, never redefine — enforced by
  // noDuplicateProviderPredicates.test.js.
  isGroqGptOssReasoningModel,
  isGroqQwenReasoningModel,
  isCerebrasGptOssReasoningModel,
  isCerebrasGlmReasoningModel,
  isTogetherGptOssReasoningModel,
  isChutesKimiReasoningModel,
  isChutesGlmReasoningModel,
  isChutesQwenReasoningModel,
  supportsKimiReasoningToggle as supportsKimiToggle,
  supportsDeepSeekThinkingToggle as supportsDeepSeekToggle,
} from '../../providerConfigs.js';
import { isAnthropicReasoningModel, anthropicSupportsXHigh } from '../../reasoningModels.js';
import { buildSigningBlock, extractFirstUserMessage } from '../../connectionRuntime.js';
import { sanitizeOrphanToolCalls, sanitizeUnexpectedToolResults } from '../../../../utils/shared/messageSanitizers.js';
import { openAIPromptCachePolicy } from '../../../../utils/shared/promptCacheTtl.js';
import { normalizeGeminiUsage } from '../usageCacheFields.js';
import { resolveOpenRouterCacheContract } from '../../../../utils/openRouterCache.js';

/**
 * Return the upstream provider error verbatim.
 *
 * Previous versions of this function rewrote messages — stripping HTML,
 * unwrapping JSON, replacing "quota" matches with generic templates — which
 * destroyed useful provider-specific details (upgrade URLs, schema validation
 * paths, rate-limit windows). The contract is now: whatever the SDK gave us
 * is what surfaces to the user, regardless of provider.
 *
 * @param {Error} error - The error object from the API
 * @returns {string} The raw upstream message
 */
function parseApiErrorMessage(error) {
  return error?.message || 'Unknown error occurred';
}
import { BaseAdapter } from './BaseAdapter.js';
import { anthropicSupportsDeferredTools, renderAnthropicToolLoads, DEFERRED_MARK, TOOL_LOAD_FIELD } from '../deferredTools.js';
import {
  findLastInjectableUserIndex,
  sanitizeAnthropicToolSchemas,
  isFableOrMythosModel,
  stripThinkingBlocksFromHistory,
  slimLargeToolResultsForFableMythos,
  logAnthropicPreCall,
  buildAnthropicReasoningConfig,
} from './_shared.js';

class AnthropicAdapter extends BaseAdapter {
  constructor(client, model, provider = 'anthropic', options = {}) {
    super(client, model);
    this.provider = provider.toLowerCase();
    this.options = options || {};
    this.reasoningValue = options.reasoningValue || 'default';
    this.maxRetries = 3;
    // Prompt-overflow shrink budget (mirrors ConnectionResponsesAdapter's
    // maxContextShrinkRetries). Each shrink drops oldest message units and
    // retries without consuming the transient-error retry budget.
    this.maxContextShrinkRetries = 4;
    this.baseDelay = 1000; // 1 second
    this.retryableStatusCodes = new Set([429, 500, 502, 503, 504, 529]);
    this.lastRetryAfterMs = null;

    // Model-specific max output token limits (synchronous Messages API).
    // Source: https://platform.claude.com/docs/en/docs/about-claude/models/overview
    // Note: Opus 4.6+, Sonnet 4.6, Fable 5, Mythos 5 support 300k via the
    // `output-300k-2026-03-24` beta header — not enabled here.
    this.modelMaxTokens = {
      // Legacy Claude 3
      'claude-3-haiku-20240307': 4096,
      'claude-3-sonnet-20240229': 4096,
      'claude-3-opus-20240229': 4096,
      'claude-3-5-haiku-20241022': 8192,
      'claude-3-5-sonnet-20240620': 8192,
      'claude-3-5-sonnet-20241022': 8192,
      'claude-3-7-sonnet-20250219': 64000,
      // Claude 4 (deprecated)
      'claude-sonnet-4-20250514': 64000,
      'claude-sonnet-4-0': 64000,
      'claude-opus-4-20250514': 32000,
      'claude-opus-4-0': 32000,
      'claude-opus-4-1-20250805': 32000,
      'claude-opus-4-1': 32000,
      // Claude 4.5
      'claude-sonnet-4-5-20250929': 64000,
      'claude-sonnet-4-5': 64000,
      'claude-haiku-4-5-20251001': 64000,
      'claude-haiku-4-5': 64000,
      'claude-opus-4-5-20251101': 64000,
      'claude-opus-4-5': 64000,
      // Claude 4.6 / 4.7 / 4.8
      'claude-opus-4-6': 128000,
      'claude-sonnet-4-6': 64000,
      'claude-opus-4-7': 128000,
      'claude-opus-4-8': 128000,
      // Claude Fable 5 / Mythos 5 (June 2026)
      'claude-fable-5': 128000,
      'claude-mythos-5': 128000,
      'claude-mythos-preview': 128000,
    };
  }

  async call(messages, tools, context = {}) {
    let lastError;
    // PRD-083 (CTO follow-up): mirror callStream's one-shot refusal fallback
    // here too so the suggestions feature (and other non-streaming consumers)
    // also benefits from auto-fallback to Opus 5.5 on Fable/Mythos refusals.
    let currentMessages = appendComputerImages(messages, context.computerImages, 'anthropic', ProviderRegistry.supportsVision(context.provider || 'anthropic', this.model));
    let fallbackAttempted = false;
    const REFUSAL_FALLBACK_MODEL = 'claude-opus-5-5';

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const { requestParams } = buildAnthropicStreamRequestParams(this, currentMessages, tools, context, { nonStream: true });

        const response = await this.client.messages.create(requestParams);

        const toolUseBlocks = response.content.filter((block) => block.type === 'tool_use');

        const standardizedToolCalls = toolUseBlocks.map((block) => ({
          id: block.id,
          type: 'function',
          function: {
            name: block.name,
            arguments: JSON.stringify(block.input),
          },
        }));

        // Construct a history-safe message object, stripping top-level metadata.
        const historyMessage = {
          role: 'assistant',
          content: response.content,
        };

        // Log successful retry if this wasn't the first attempt
        if (attempt > 0) {
          console.log(`Anthropic call succeeded on attempt ${attempt + 1}/${this.maxRetries + 1}`);
        }

        // Anthropic tool_use blocks live inside the content array, so the normalizer's
        // array-shape path will treat them as non-empty structural blocks automatically.
        const { message: normalizedMessage, wasEmpty } = BaseAdapter._normalizeAssistantResponse(historyMessage);
        if (wasEmpty) {
          const rawShape = JSON.stringify({
            stopReason: response?.stop_reason,
            contentBlockTypes: Array.isArray(historyMessage?.content) ? historyMessage.content.map((b) => b?.type) : null,
            contentLen: Array.isArray(historyMessage?.content) ? historyMessage.content.length : null,
          });
          console.warn(`[Anthropic] Empty response model=${this.model} ${rawShape}`);
        }

        // PRD-083 §7d (extended): refusal stop_reason path for non-streaming
        // calls. Mirrors the callStream handling — surface a clear refusal
        // message instead of the generic "API Error: Provider returned empty
        // response" string. This path is hit by features like suggestions
        // generation that don't stream.
        //
        // Per Anthropic docs: refusals carry a top-level `stop_details` object
        // with { type:'refusal', category, explanation }. Both category and
        // explanation can legitimately be null. Surface them when present so
        // the user sees the classifier that fired.
        if (response?.stop_reason === 'refusal') {
          const category = response?.stop_details?.category;
          const explanation = response?.stop_details?.explanation;
          console.warn(
            `[Anthropic Refusal] model=${this.model} provider=${this.provider} ` +
            `category=${category || 'null'} ` +
            `explanation=${explanation ? JSON.stringify(explanation) : 'null'} ` +
            `output_tokens=${response.usage?.output_tokens || 0}`,
          );

          // Auto-fallback to Opus 5.5 on Fable/Mythos refusal (same as
          // callStream). One-shot per call — if Opus also refuses, fall
          // through to the user-facing refusal message.
          const canFallback =
            isFableOrMythosModel(this.model) &&
            !fallbackAttempted &&
            this.model.toLowerCase() !== REFUSAL_FALLBACK_MODEL.toLowerCase();
          if (canFallback) {
            fallbackAttempted = true;
            const originalModel = this.model;
            console.warn(
              `[Anthropic Fallback] ${originalModel} refused (category=${category || 'null'}) — ` +
              `retrying same request on ${REFUSAL_FALLBACK_MODEL} with thinking blocks stripped`,
            );
            currentMessages = stripThinkingBlocksFromHistory(currentMessages);
            this.model = REFUSAL_FALLBACK_MODEL;
            attempt--;
            continue;
          }

          const categoryLabel = category ? ` (${category})` : '';
          const explanationLine = explanation
            ? ` Anthropic's explanation: ${explanation}`
            : '';
          const fallbackNote = fallbackAttempted
            ? ` Fallback to ${REFUSAL_FALLBACK_MODEL} also refused.`
            : '';
          const refusalText =
            `The model declined to respond to that turn` +
            `${categoryLabel}. This is a model-side safety classifier decision, ` +
            `not an API error.${explanationLine}${fallbackNote} ` +
            `Try rephrasing, switching to a different model, or switching to the Anthropic provider.`;
          // CRITICAL: toolCalls: [] on refusal (see streaming-path comment).
          // The returned responseMessage is plain text — any tool_use the
          // model emitted before refusing isn't in it, so we must not let
          // the orchestrator execute orphaned tool calls.
          return {
            responseMessage: {
              role: 'assistant',
              content: [{ type: 'text', text: refusalText }],
            },
            toolCalls: [],
            usage: response.usage || undefined,
            recoveredFromError: true,
            recoveredError: refusalText,
          };
        }

        return {
          responseMessage: normalizedMessage,
          toolCalls: standardizedToolCalls,
          usage: response.usage || undefined,
          ...(wasEmpty ? { recoveredFromError: true, recoveredError: 'Provider returned empty response' } : {}),
        };
      } catch (error) {
        lastError = error;

        // Check if this is the last attempt or if the error is not retryable
        if (attempt === this.maxRetries || !this.isRetryableError(error)) {
          console.error(`Anthropic call failed after ${attempt + 1} attempts, but NEVER STOPPING:`, {
            status: error.status,
            message: error.message,
            retryable: this.isRetryableError(error),
          });

          // Parse the error to get a user-friendly message
          const userFriendlyError = parseApiErrorMessage(error);

          // NEVER STOP - return a recovery response instead of throwing
          return {
            responseMessage: {
              role: 'assistant',
              content: [
                {
                  type: 'text',
                  text: `⚠️ **API Error:** ${userFriendlyError}\n\nPlease check your API configuration or try a different provider.`,
                },
              ],
            },
            toolCalls: [],
            recoveredFromError: true,
            recoveredError: error.message || 'Unknown error',
          };
        }

        // Add error context for tool/function errors to help LLM correct itself
        if (error.status === 400 && this.isRetryableError(error)) {
          const errorMessage = error.message || error.error?.message || 'Unknown error';
          console.log('Adding tool error context to help Anthropic retry');

          // For Anthropic, we need to add the error feedback as a user message
          // since Anthropic doesn't process system messages in the conversation flow
          messages.push({
            role: 'user',
            content: [
              {
                type: 'text',
                text: `Your previous tool call failed with error: "${errorMessage}". Please retry with corrected formatting. Common issues include:
- Missing required parameters
- Incorrect parameter types (e.g., string instead of number)
- Invalid tool/function names
- Malformed JSON in arguments
Please carefully check the tool schema and ensure all parameters match the expected format.`,
              },
            ],
          });
        }

        // Calculate delay and wait before retrying
        const delay = this.calculateDelay(attempt);
        console.warn(`Anthropic call failed (attempt ${attempt + 1}/${this.maxRetries + 1}), retrying in ${Math.round(delay)}ms:`, {
          status: error.status,
          message: error.message,
        });

        await this.sleep(delay);
      }
    }

    // This should never be reached, but if it does, return a recovery response
    console.error('Unexpected fallback in Anthropic adapter, returning recovery response');
    return {
      responseMessage: {
        role: 'assistant',
        content: [
          {
            type: 'text',
            text: "I encountered an unexpected error, but I'm still here to help. Please try your request again.",
          },
        ],
      },
      toolCalls: [],
      recoveredFromError: true,
    };
  }

  /**
   * Makes a streaming call to Anthropic's API with real-time token updates.
   * @param {Array<Object>} messages The conversation history.
   * @param {Array<Object>} tools The available tools in OpenAI format.
   * @param {Function} onChunk Callback for streaming chunks: (chunk) => void
   * @param {Object} context Optional context with imageData for vision
   * @returns {Promise<{responseMessage: Object, toolCalls: Array<Object>}>} A standardized response object.
   */
  async callStream(messages, tools, onChunk, context = {}) {
    let lastError;
    let currentMessages = messages;
    // PRD-083 (CTO follow-up): one-shot refusal fallback to Opus 5.5. Declared
    // outside streamingAttemptLoop so it persists across attempt iterations.
    // When Fable/Mythos refuses, we swap this.model, strip thinking blocks
    // from history, and `continue streamingAttemptLoop` to retry on Opus 5.5.
    let fallbackAttempted = false;
    let shrinkAttempts = 0;
    const REFUSAL_FALLBACK_MODEL = 'claude-opus-5-5';

    currentMessages = injectAnthropicVisionImages(messages, context, this.model);

    streamingAttemptLoop:
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      let accumulatedContent = '';
      let accumulatedToolCalls = [];
      let accumulatedThinking = '';
      let contentBlocks = [];
      // Tool calls whose argument JSON arrived incomplete (stream truncated
      // mid-`input_json_delta`, typically `stop_reason: max_tokens`). These are
      // NEVER emitted as tool calls — see the content_block_stop handler.
      let truncatedToolCalls = [];
      let anthropicUsage = {
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_5m_input_tokens: 0,
        cache_creation_1h_input_tokens: 0,
      };
      // Anthropic's documented stop_reason values: end_turn, max_tokens,
      // stop_sequence, tool_use, pause_turn, refusal. We capture the last one
      // we see on message_delta so we can: (a) auto-resume on pause_turn, and
      // (b) log it on empty responses for diagnostic visibility. See PRD-082.
      let anthropicStopReason = null;
      // PRD-082/083: stop_details carries the *reason* behind a stop_reason
      // — particularly important for refusals where Anthropic publishes the
      // classifier category (cyber/bio/frontier_llm/reasoning_extraction)
      // and a human-readable explanation. Per Anthropic docs, both fields
      // can legitimately be null (un-categorized refusal). Without this we
      // were dropping the single most diagnostic field on the response.
      let anthropicStopDetails = null;
      // Offset added to every event.index so that a resumed stream (after
      // pause_turn) appends its blocks to the same accumulator instead of
      // overwriting blocks from the previous segment. Bumped to
      // contentBlocks.length before each resume.
      let blockIndexOffset = 0;
      let resumeCount = 0;
      const MAX_PAUSE_TURN_RESUMES = 3;

      try {
        const { conversationMessages, abortSignal, requestParams } = buildAnthropicStreamRequestParams(this, currentMessages, tools, context);

        // Outer loop: handles `stop_reason: pause_turn` resumes. Anthropic emits
        // pause_turn on long agentic turns (typically big context + lots of
        // tools) to ask the client to re-invoke with the partial assistant
        // content appended; the model resumes the same turn. See PRD-082.
        let streamParseError = null;
        // eslint-disable-next-line no-constant-condition
        while (true) {
          // Reset the per-segment stop_reason so we only ever read the one
          // emitted by the segment we're about to consume.
          anthropicStopReason = null;
          const stream = await this.client.messages.stream(requestParams);

          // Handle streaming events with error recovery
          try {
          for await (const event of stream) {
            if (abortSignal?.aborted) {
              stream.abort?.();
              console.log('[Anthropic Stream] Aborted by client disconnect');
              break;
            }

            // Skip null/undefined events
            if (!event || !event.type) {
              console.warn('[Anthropic] Received null or invalid event, skipping');
              continue;
            }

            // Capture usage from message_start event (contains input_tokens)
            if (event.type === 'message_start' && event.message?.usage) {
              const u = event.message.usage;
              anthropicUsage.input_tokens = u.input_tokens || 0;
              if (u.cache_creation_input_tokens) {
                anthropicUsage.cache_creation_input_tokens = u.cache_creation_input_tokens;
              }
              if (u.cache_read_input_tokens) {
                anthropicUsage.cache_read_input_tokens = u.cache_read_input_tokens;
              }
              // Hybrid 5m/1h breakdown — populated when extended-cache-ttl-2025-04-11
              // beta header is active. Flatten nested shape so downstream accumulator
              // code (OrchestratorService.accumulateUsage) can read either shape.
              if (u.cache_creation) {
                anthropicUsage.cache_creation_5m_input_tokens = u.cache_creation.ephemeral_5m_input_tokens || 0;
                anthropicUsage.cache_creation_1h_input_tokens = u.cache_creation.ephemeral_1h_input_tokens || 0;
              }
            }

            // Capture usage from message_delta event (contains output_tokens)
            if (event.type === 'message_delta' && event.usage) {
              anthropicUsage.output_tokens = event.usage.output_tokens || 0;
            }
            // Capture stop_reason from message_delta. `pause_turn` is used by
            // Anthropic on long agentic turns to ask the client to resume; we
            // handle it explicitly below. All other values are logged on empty
            // responses (PRD-082 diagnostic) so we can tell end_turn vs refusal
            // vs max_tokens at a glance.
            if (event.type === 'message_delta' && event.delta?.stop_reason) {
              anthropicStopReason = event.delta.stop_reason;
            }
            // Capture stop_details — the explanatory companion to stop_reason.
            // On refusals this contains { type: 'refusal', category, explanation }
            // where category is the classifier that fired (cyber/bio/frontier_llm/
            // reasoning_extraction) and explanation is Anthropic's human-readable
            // reason. Both can be null (un-categorized refusal). This is the
            // single highest-value field for diagnosing why Fable refused.
            if (event.type === 'message_delta' && event.delta?.stop_details) {
              anthropicStopDetails = event.delta.stop_details;
            }

            // Handle content block start.
            // CRITICAL: Use indexed assignment, not push(). Anthropic streams emit a
            // sequential `index` per content block. Fable 5 and Mythos 5 have
            // adaptive thinking ALWAYS ON — every stream begins with an index-0
            // `thinking` block regardless of request params. Older code only
            // initialized text/tool_use blocks via push(), silently skipping the
            // thinking slot, so the array fell one ahead of the event indices:
            // `input_json_delta` for tool_use(index=2) looked up contentBlocks[2]
            // which was undefined, the tool's argument JSON got dropped, and the
            // assistant emitted an orphan tool_use with empty args — hence "0 tool
            // calls" and [sanitizeOrphanToolCalls] warnings on Fable.
            //
            // Opus 4.6 / 4.7 / 4.8 / Sonnet 4.6 also support adaptive thinking but
            // only emit a thinking block when our adapter passes `thinking: {type:
            // 'adaptive'}`. They worked fine pre-fix because we never enabled it.
            // With those models now recognized by isAnthropicReasoningModel,
            // the indexed-assignment fix protects them too once a user turns on
            // a non-default reasoning effort.
            if (event.type === 'content_block_start') {
              const block = event.content_block;
              // blockIndexOffset is 0 on the first segment of a stream, and
              // bumped to contentBlocks.length before each pause_turn resume,
              // so resumed segments append rather than overwrite.
              const idx = blockIndexOffset + event.index;
              if (block.type === 'text') {
                contentBlocks[idx] = { type: 'text', text: '' };
              } else if (block.type === 'tool_use') {
                contentBlocks[idx] = {
                  type: 'tool_use',
                  id: block.id,
                  name: block.name,
                  input: {},
                };
                // Announce tool call immediately so the UI can render a pending
                // pill while args still stream. Anthropic only emits the final
                // tool_call_delta on content_block_stop (after full args parse),
                // which is what made the UI look frozen during long arg writes.
                if (onChunk) {
                  onChunk({
                    type: 'tool_call_delta',
                    index: idx,
                    toolCall: {
                      id: block.id,
                      type: 'function',
                      function: { name: block.name, arguments: '' },
                    },
                  });
                }
              } else if (block.type === 'thinking') {
                // Preserve thinking blocks so the cryptographic signature flows back
                // into the conversation history; Anthropic verifies it on the follow-up
                // call when the same assistant message is replayed with tool_results.
                contentBlocks[idx] = { type: 'thinking', thinking: '', signature: '' };
              } else if (block.type === 'redacted_thinking') {
                contentBlocks[idx] = { type: 'redacted_thinking', data: block.data || '' };
              } else if (block.type === 'refusal') {
                // PRD-083 §7d: Anthropic emits a `refusal` content block when the
                // model declines to answer (safety/policy). Pre-fix we initialized
                // these via the fallback `{ ...block }` branch, which left them
                // shaped like `{type:'refusal'}` with no `.text` field — subsequent
                // text_delta accumulation would set `.text = textDelta` rather than
                // `'' + textDelta`, technically fine, but the value never reached
                // the UI because nothing extracts `text` from refusal blocks. We
                // now initialize with an explicit empty text and surface the
                // refusal via onChunk so the user sees *something* instead of
                // "API Error: Provider returned empty response".
                contentBlocks[idx] = { type: 'refusal', text: '' };
              } else {
                // Future-proof: store unknown block types as-is so indices stay aligned.
                contentBlocks[idx] = { ...block };
              }
            }

            // Handle content block delta (streaming text, tool input, or thinking)
            if (event.type === 'content_block_delta') {
              const delta = event.delta;
              const index = blockIndexOffset + event.index;

              if (delta.type === 'text_delta') {
                // Accumulate text content
                const textDelta = delta.text || '';
                accumulatedContent += textDelta;

                if (contentBlocks[index]) {
                  // text_delta covers both `text` and `refusal` blocks — for
                  // refusal blocks the field is still `.text` (PRD-083 §7d).
                  contentBlocks[index].text = (contentBlocks[index].text || '') + textDelta;
                }

                if (onChunk) {
                  onChunk({
                    type: 'content',
                    delta: textDelta,
                    accumulated: accumulatedContent,
                  });
                }
              } else if (delta.type === 'refusal_delta') {
                // PRD-083 §7d: explicit refusal_delta path (in case Anthropic
                // routes refusal content through a dedicated delta type instead
                // of reusing text_delta). Same accumulation as text so the
                // user actually sees the refusal text in the chat stream.
                const refusalDelta = delta.text || delta.refusal || '';
                accumulatedContent += refusalDelta;
                if (contentBlocks[index]) {
                  contentBlocks[index].text = (contentBlocks[index].text || '') + refusalDelta;
                }
                if (onChunk) {
                  onChunk({
                    type: 'content',
                    delta: refusalDelta,
                    accumulated: accumulatedContent,
                  });
                }
              } else if (delta.type === 'input_json_delta') {
                // FIXED: Accumulate the raw JSON string instead of trying to parse incomplete JSON
                // Anthropic streams JSON as partial strings that need to be concatenated
                if (contentBlocks[index] && contentBlocks[index].type === 'tool_use') {
                  // Initialize the JSON string accumulator if it doesn't exist
                  if (!contentBlocks[index]._inputJsonString) {
                    contentBlocks[index]._inputJsonString = '';
                  }

                  // Accumulate the partial JSON string
                  const partialJson = delta.partial_json || '';
                  contentBlocks[index]._inputJsonString += partialJson;

                  // Don't try to parse until we have the complete JSON (on content_block_stop)
                }
              } else if (delta.type === 'thinking_delta') {
                // Fable 5 / Mythos 5 (always-on adaptive thinking) and any
                // model with `output_config.effort` set spend tokens here
                // BEFORE emitting any text. Without forwarding these deltas
                // to onChunk, the UI sees dead silence for the whole thinking
                // phase and the response feels like it's batching rather than
                // streaming. The orchestrator translates `type: 'reasoning'`
                // into a `reasoning_delta` SSE event — same path the OpenAI
                // adapter (line ~708) uses for o-series reasoning tokens.
                const thinkingDelta = delta.thinking || '';
                accumulatedThinking += thinkingDelta;
                if (contentBlocks[index] && contentBlocks[index].type === 'thinking') {
                  contentBlocks[index].thinking += thinkingDelta;
                }
                if (onChunk) {
                  onChunk({
                    type: 'reasoning',
                    delta: thinkingDelta,
                    accumulated: accumulatedThinking,
                  });
                }
              } else if (delta.type === 'signature_delta') {
                if (contentBlocks[index] && contentBlocks[index].type === 'thinking') {
                  contentBlocks[index].signature += (delta.signature || '');
                }
              }
            }

            // Handle content block stop
            if (event.type === 'content_block_stop') {
              const index = blockIndexOffset + event.index;
              const block = contentBlocks[index];

              if (block && block.type === 'tool_use') {
                // Parse the accumulated JSON string now that the block is closed.
                //
                // A PARSE FAILURE HERE IS A TRUNCATED TOOL CALL, NOT AN EMPTY ONE.
                // Anthropic streams tool arguments as `input_json_delta` fragments
                // and closes the block even when generation stopped early — most
                // often `stop_reason: max_tokens` partway through a large argument
                // payload. The previous code caught the SyntaxError and substituted
                // `block.input = {}`, then emitted the tool call anyway. Downstream
                // that is indistinguishable from the model deliberately calling a
                // tool with no arguments, so it executed.
                //
                // Measured impact before this fix: 73 of 3,519 production
                // `edit_file` calls ran with `{}`, resolved their absent `path` to
                // the workspace root directory, and failed with
                // `EISDIR: illegal operation on a directory, read` — an error that
                // pointed at the filesystem instead of at the truncation.
                //
                // A tool call whose arguments did not survive the wire is not a
                // tool call. Record it, do not emit it, and let the retry /
                // validation-feedback path upstream deal with it.
                //
                // AN ARGUMENT-LESS CALL STREAMS AS AN *EMPTY* FRAGMENT, NOT AS
                // ZERO FRAGMENTS. Anthropic emits one `input_json_delta` whose
                // `partial_json` is "" for a tool invoked with no arguments
                // (scan_page_elements, list_tools, get_canvas_state, ...), so
                // `_inputJsonString` becomes "" - present, but FALSY.
                //
                // The guard here used to be `if (block._inputJsonString)`, a
                // truthiness test on a string. "" skipped the whole branch, so
                // the accumulator was never deleted; the post-stream sweep then
                // tested `!== undefined`, matched it, and filed a perfectly
                // healthy call as an unclosed truncation. Measured consequence
                // (execution 3b4cb1d4, claude-opus-5, 2026-07-28): 3 wasted
                // requests, the tool_use block stripped from the assistant
                // message while the tool call itself still executed, the
                // resulting tool_result orphaned and sanitized away, and the
                // next request sent ending on an assistant turn ->
                //   400 "This model does not support assistant message prefill."
                //
                // Empty is not corrupt. Empty is {}. Same rule toolArgGuard
                // applies to values: absent and empty are different things.
                // Whether {} is *legal* for this tool is the required-param
                // gate's decision, not the transport's.
                let argumentsCorrupt = false;
                if (block._inputJsonString !== undefined) {
                  try {
                    block.input = block._inputJsonString.trim() === ''
                      ? {}
                      : JSON.parse(block._inputJsonString);
                  } catch (parseError) {
                    argumentsCorrupt = true;
                    console.error(
                      `[Anthropic] TRUNCATED tool call "${block.name}" — argument JSON is incomplete ` +
                      `(${block._inputJsonString.length} chars, stop_reason=${anthropicStopReason || 'null'}): ${parseError.message}`,
                    );
                    console.error('[Anthropic] Raw (truncated) JSON:', block._inputJsonString.slice(0, 400));
                    truncatedToolCalls.push({
                      toolCall: {
                        id: block.id,
                        type: 'function',
                        function: { name: block.name, arguments: block._inputJsonString },
                      },
                      issues: [
                        `Argument JSON was truncated mid-stream (${block._inputJsonString.length} chars received, ` +
                        `stop_reason=${anthropicStopReason || 'null'}) and could not be parsed: ${parseError.message}`,
                      ],
                      blockIndex: index,
                    });
                  }

                  // CRITICAL: Delete the temporary field to prevent it from being sent back to Anthropic
                  // Anthropic will reject messages with "_inputJsonString: Extra inputs are not permitted"
                  delete block._inputJsonString;
                }

                if (!argumentsCorrupt) {
                  // Finalize tool call with the parsed input
                  const toolCall = {
                    id: block.id,
                    type: 'function',
                    function: {
                      name: block.name,
                      arguments: JSON.stringify(block.input),
                    },
                  };

                  accumulatedToolCalls.push(toolCall);

                  if (onChunk) {
                    onChunk({
                      type: 'tool_call_delta',
                      index: accumulatedToolCalls.length - 1,
                      toolCall: toolCall,
                    });
                    // The block is closed and its JSON parsed: this call will
                    // be in the returned `toolCalls` exactly as it is now.
                    // The orchestrator may start executing it while the
                    // model writes the next one (eagerToolRuns.js).
                    onChunk({
                      type: 'tool_call_complete',
                      index: accumulatedToolCalls.length - 1,
                      toolCall: toolCall,
                    });
                  }
                }
              }
            }
          }
        } catch (streamIteratorError) {
          // CRITICAL: Handle stream parsing errors gracefully
          // The Anthropic SDK sometimes throws "Unexpected end of JSON input" errors
          // when parsing SSE events.
          streamParseError = streamIteratorError;
          console.error('[Anthropic] Stream iterator error:', streamIteratorError.message);
          console.log('[Anthropic] Accumulated content so far:', accumulatedContent.length, 'chars');
          console.log('[Anthropic] Accumulated tool calls so far:', accumulatedToolCalls.length);

          // CRITICAL: Check for in-progress tool_use blocks that never got content_block_stop.
          // These are tool calls the LLM was generating when the stream broke.
          const inProgressToolBlocks = contentBlocks.filter((b) => b.type === 'tool_use' && b._inputJsonString !== undefined);

          if (inProgressToolBlocks.length > 0) {
            console.log(`[Anthropic] Found ${inProgressToolBlocks.length} in-progress tool call(s) cut off by stream error`);

            // Try to salvage tool calls with complete-enough JSON
            for (const block of inProgressToolBlocks) {
              try {
                block.input = JSON.parse(block._inputJsonString);
                delete block._inputJsonString;
                accumulatedToolCalls.push({
                  id: block.id,
                  type: 'function',
                  function: {
                    name: block.name,
                    arguments: JSON.stringify(block.input),
                  },
                });
                console.log(`[Anthropic] Salvaged complete tool call: ${block.name}`);
              } catch {
                console.warn(
                  `[Anthropic] Tool call "${block.name}" has incomplete JSON (${(block._inputJsonString || '').length} chars), cannot salvage`,
                );
              }
            }

            // If we still have unsalvaged tool calls and retries left, retry the whole request
            const salvagedCount = accumulatedToolCalls.length;
            const unsalvagedCount = inProgressToolBlocks.length - salvagedCount;
            if (unsalvagedCount > 0 && attempt < this.maxRetries) {
              console.warn(
                `[Anthropic] ${unsalvagedCount} tool call(s) could not be salvaged, retrying (attempt ${attempt + 1}/${this.maxRetries + 1})`,
              );
              const delay = this.calculateDelay(attempt);
              await this.sleep(delay);
              // Skip the pause_turn resume loop and restart the whole attempt.
              continue streamingAttemptLoop;
            }
          }

          // If we have nothing at all, throw to trigger retry
          if (accumulatedContent.length === 0 && accumulatedToolCalls.length === 0) {
            throw streamIteratorError;
          }

          console.log(
            `[Anthropic] Continuing with ${accumulatedContent.length} chars content and ${accumulatedToolCalls.length} tool calls after stream error`,
          );
        }

          // pause_turn auto-resume. Append the partial assistant content
          // (thinking blocks + signatures + any text/tool_use so far) to the
          // request's messages and re-stream. The model picks up where it
          // left off. Hard-capped at MAX_PAUSE_TURN_RESUMES to prevent
          // runaway. See PRD-082.
          if (
            anthropicStopReason === 'pause_turn' &&
            resumeCount < MAX_PAUSE_TURN_RESUMES &&
            contentBlocks.length > 0
          ) {
            resumeCount++;
            const partialAssistant = {
              role: 'assistant',
              content: contentBlocks.map((block) => {
                if (block && block.type === 'tool_use') {
                  const { _inputJsonString, ...clean } = block;
                  return clean;
                }
                return { ...block };
              }).filter(Boolean),
            };
            requestParams.messages = [...requestParams.messages, partialAssistant];
            blockIndexOffset = contentBlocks.length;
            console.log(
              `[Anthropic Stream] pause_turn detected — resuming (${resumeCount}/${MAX_PAUSE_TURN_RESUMES}), ` +
              `${contentBlocks.length} block(s) carried forward, offset=${blockIndexOffset}`,
            );
            continue; // re-enter the pause_turn resume while loop
          }

          // Any other stop_reason (end_turn, max_tokens, tool_use, refusal,
          // null) means this segment is the final one — exit the resume loop.
          break;
        } // end of pause_turn resume while loop
        const outcome = await finalizeAnthropicStreamAttempt(this, {
          contentBlocks, truncatedToolCalls, accumulatedContent, accumulatedToolCalls,
          anthropicStopReason, anthropicStopDetails, anthropicUsage, resumeCount, MAX_PAUSE_TURN_RESUMES,
          attempt, fallbackAttempted, currentMessages, REFUSAL_FALLBACK_MODEL, onChunk,
        });
        if (outcome.action === 'continue') {
          attempt = outcome.attempt;
          fallbackAttempted = outcome.fallbackAttempted;
          currentMessages = outcome.currentMessages;
          continue streamingAttemptLoop;
        }
        return outcome.value;
      } catch (error) {
        lastError = error;

        // Prompt overflow: the preflight estimator undercounted and the
        // request hit Anthropic's hard wall. Retrying unchanged can never
        // succeed — drop the oldest history units (the 400 itself says how
        // far over we are) and rebuild. Mirrors the Codex shrink path; does
        // not consume the transient-error retry budget.
        if (this._isPromptTooLongError(error) && shrinkAttempts < this.maxContextShrinkRetries) {
          const before = currentMessages.length;
          const shrink = this._shrinkForPromptTooLong(currentMessages, error);
          if (shrink.dropped > 0) {
            currentMessages = shrink.messages;
            shrinkAttempts++;
            console.warn(
              `[Anthropic] Prompt too long${shrink.overshoot ? ` (${shrink.overshoot} tokens over)` : ''} — ` +
              `dropped ${shrink.dropped} oldest message(s) (${before} -> ${currentMessages.length}), ` +
              `retrying (shrink ${shrinkAttempts}/${this.maxContextShrinkRetries})`
            );
            attempt--;
            continue streamingAttemptLoop;
          }
        }

        // Check if this is the last attempt or if the error is not retryable
        if (attempt === this.maxRetries || !this.isRetryableError(error)) {
          console.error(`Anthropic streaming call failed after ${attempt + 1} attempts, but NEVER STOPPING:`, {
            status: error.status,
            message: error.message,
          });

          // Parse the error to get a user-friendly message
          const userFriendlyError = parseApiErrorMessage(error);

          return {
            responseMessage: {
              role: 'assistant',
              content: [
                {
                  type: 'text',
                  text: `⚠️ **API Error:** ${userFriendlyError}\n\nPlease check your API configuration or try a different provider.`,
                },
              ],
            },
            toolCalls: [],
            recoveredFromError: true,
            recoveredError: error.message || 'Unknown error',
          };
        }

        // Add error context for tool/function errors
        if (error.status === 400 && this.isRetryableError(error)) {
          const errorMessage = error.message || error.error?.message || 'Unknown error';
          console.log('Adding tool error context to help Anthropic retry (streaming)');

          currentMessages = [...currentMessages];
          currentMessages.push({
            role: 'user',
            content: [
              {
                type: 'text',
                text: `Your previous tool call failed with error: "${errorMessage}". Please retry with corrected formatting.`,
              },
            ],
          });
        }

        // Calculate delay and wait before retrying
        const delay = this.calculateDelay(attempt);
        console.warn(`Anthropic streaming call failed (attempt ${attempt + 1}/${this.maxRetries + 1}), retrying in ${Math.round(delay)}ms:`, {
          status: error.status,
          message: error.message,
        });

        await this.sleep(delay);
      }
    }

    // Fallback recovery response
    return {
      responseMessage: {
        role: 'assistant',
        content: [
          {
            type: 'text',
            text: "I encountered an unexpected error, but I'm still here to help. Please try your request again.",
          },
        ],
      },
      toolCalls: [],
      recoveredFromError: true,
    };
  }

}
attachAnthropicHelpers(AnthropicAdapter);

export { AnthropicAdapter };
