import { getResponsePolicy } from '../../connectionRuntime.js';
import { appendComputerImages } from '../../../computerUse/observationImages.js';
import { ResponsesToolCallAssembler } from './responsesToolCallAssembler.js';
/**
 * The OpenAI Responses transport — openai (gpt-5.x / o-series) and openai-codex.
 *
 * ConnectionResponsesAdapter subclasses it because the ChatGPT backend is a
 * different service wearing the same API: it requires streaming, rejects the
 * public cache-retention controls with 400, needs its own error guidance, and
 * keys cache affinity on a private session_id header.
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
  isOpenAIGen5OrLater,
  isTogetherGptOssReasoningModel,
  isChutesKimiReasoningModel,
  isChutesGlmReasoningModel,
  isChutesQwenReasoningModel,
  supportsKimiReasoningToggle as supportsKimiToggle,
  supportsDeepSeekThinkingToggle as supportsDeepSeekToggle,
} from '../../providerConfigs.js';
import { isAnthropicReasoningModel, anthropicSupportsXHigh } from '../../reasoningModels.js';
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
import { responsesSupportsDeferredTools, TOOL_LOAD_FIELD } from '../deferredTools.js';
import {
  describeConnectionError,
  buildConnectionErrorGuidance,
  buildResponsesReasoningConfig,
} from './_shared.js';

import { OpenAIResponsesAdapter } from './openaiResponses.js';

class ConnectionResponsesAdapter extends OpenAIResponsesAdapter {
  _connectionToolShape(tools) {
    return (tools || []).map((tool) => ({
      ...tool,
      strict: this.connectionPolicy.strict,
    }));
  }

  _loadedToolDefinitions(schemas) {
    return this._connectionToolShape(this._transformToolsToResponses(schemas));
  }

  constructor(client, model, options = {}) {
    super(client, model, options);
    // The ChatGPT Codex backend rejects api.openai.com's public retention
    // controls with HTTP 400. Keep its cache policy implicit; only the public
    // OpenAI Responses adapter may send prompt_cache_options/retention.
    // (Re-verified 2026-08-10, along with prompt_cache_breakpoint → 400 and
    // store:true → 400. The affinity hint this provider CAN use is the
    // session_id header — see BaseAdapter._cacheAffinity.)
    this.connectionPolicy = getResponsePolicy('openai-codex');
    this.promptCachePolicy = this.connectionPolicy.promptCachePolicy;
    // The factory passes options through without a provider key, and this
    // class serves exactly one provider.
    this.provider = this.connectionPolicy.provider;
    // Codex reasoning models — match by prefix so new models work automatically
    this.reasoningModels = new Set();
    // The ChatGPT backend hiccups (transient 5xx with the generic
    // "An error occurred while processing your request" envelope) more often
    // than api.openai.com. Give Codex more retry budget so a brief upstream
    // blip doesn't surface to the user as a hard error.
    this.maxRetries = this.connectionPolicy.maxRetries;
    // Bounded shrink budget for context-window recovery. Each shrink drops
    // one whole oldest turn (assistant + paired tool results, together with
    // its replayable _responsesOutputItems blob). 8 turns is enough to
    // recover from the deepest realistic overrun while preventing runaway
    // loops on a misclassified error.
    this.maxContextShrinkRetries = this.connectionPolicy.maxContextShrinkRetries;
  }

  _getConnectionContextWindow() {
    const meta = getModelMetadata('openai-codex', this.model);
    if (meta?.contextWindow) return meta.contextWindow;
    // Fallback for a model Codex lists before we enumerate it in metadata.
    // 400k is the floor across every gen-5-or-later Codex model that has real
    // metadata (the narrower ones — 5.6-sol at 272k, 5.3-codex-spark at 200k —
    // are enumerated and never reach this line). Matching on the generation
    // rather than on `gpt-5` keeps a brand-new flagship from silently
    // inheriting the 128k legacy floor and truncating long sessions; the
    // bounded shrink-retry above recovers if a future model is narrower.
    if (isOpenAIGen5OrLater(this.model)) return 400_000;
    return 128_000;
  }

  _getConnectionPreflightInputBudget() {
    // Reserve a quarter of the window for the response, because Codex reasoning
    // models routinely spend tens of thousands of output tokens on hidden
    // chain-of-thought before emitting any visible content.
    //
    // The extra serialized-payload margin is 0.95, not the previous 0.86. That
    // 14% pad existed to compensate for a blunt global chars/1.6 estimator; now
    // that _estimateConnectionRequestTokens() measures each component against its
    // own measured ratio — and each of those already carries 12-19% headroom —
    // stacking another 14% on top was double-counting, and it stole ~28k tokens
    // of usable conversation window for nothing.
    const contextWindow = this._getConnectionContextWindow();
    const outputReserve = Math.min(96_000, Math.floor(contextWindow * 0.25));
    return Math.max(16_000, Math.floor((contextWindow - outputReserve) * 0.95));
  }

  /**
   * Per-component chars/token ratios, measured against o200k_base (the gpt-5.x
   * / Codex tokenizer) on real AGNT payloads, 2026-07-25:
   *
   *   tool schemas         4.75   (295-tool live surface; p05 per-tool 4.49)
   *   instructions/prose   3.91
   *   plain message items  ~4.0   (prose plus a thin JSON wrapper)
   *   function args/results 2.58  (escaped code) .. 3.17 (JSON results)
   *   encrypted reasoning  1.46   (random base64)
   *
   * A single global divisor cannot serve a 3.3x spread. The previous chars/1.6
   * was simultaneously wrong in BOTH directions: it overcounted tool schemas by
   * 2.97x — inventing a 375k-token request out of a real 128k one and driving
   * the preflight to delete conversation history to "fix" an overflow that did
   * not exist — while UNDERCOUNTING random base64 by 1.10x, failing at the very
   * job (bounding encrypted reasoning replay) it was introduced for.
   *
   * Each divisor below sits ~12-19% under its measured ratio, so every class is
   * still deliberately overestimated — just not by a factor of three.
   */
  static CODEX_CPT_SCHEMA = 4.0;   // measured 4.75
  static CODEX_CPT_PROSE = 3.5;    // measured 3.91
  static CODEX_CPT_STRUCTURED = 2.5; // measured 2.58 (escaped code, worst case)
  static CODEX_CPT_OPAQUE = 1.3;   // measured 1.46 (random base64)

  /**
   * True for input items whose payload is opaque high-entropy text — encrypted
   * reasoning blobs — which tokenize near 1:1 and must never be estimated with
   * a prose ratio.
   */
  _isOpaqueInputItem(item) {
    if (!item || typeof item !== 'object') return false;
    if (item.type === 'reasoning') return true;
    if (typeof item.encrypted_content === 'string') return true;
    return false;
  }

  /**
   * Cost of the parts of the request that shedding conversation CANNOT reduce.
   */
  _estimateConnectionFixedOverhead(params) {
    if (!params) return 0;
    const C = ConnectionResponsesAdapter;
    let total = 0;
    try {
      total += Math.ceil(JSON.stringify(params.tools || []).length / C.CODEX_CPT_SCHEMA);
    } catch { /* unserializable tools — ignore, the input estimate still applies */ }
    total += Math.ceil(String(params.instructions || '').length / C.CODEX_CPT_PROSE);
    return total;
  }

  _estimateConnectionRequestTokens(params) {
    if (!params) return 0;
    const C = ConnectionResponsesAdapter;
    let total = this._estimateConnectionFixedOverhead(params);

    const input = Array.isArray(params.input) ? params.input : [];
    for (const item of input) {
      let serialized;
      try {
        // Base64 transport bytes are not text tokens. Reserve a conservative
        // image allowance instead of evicting history in proportion to PNG
        // compression entropy. This is budgeting, not billed-token telemetry.
        let imageAllowance = 0;
        serialized = JSON.stringify(item, (key, value) => {
          if (key === 'image_url' && typeof value === 'string' && value.startsWith('data:image/')) {
            imageAllowance += 16384;
            return '[image content]';
          }
          return value;
        });
        total += imageAllowance;
      } catch {
        serialized = String(item);
      }
      if (!serialized) continue;

      const ratio = this._isOpaqueInputItem(item)
        ? C.CODEX_CPT_OPAQUE
        : (item?.type === 'message' ? C.CODEX_CPT_PROSE : C.CODEX_CPT_STRUCTURED);
      total += Math.ceil(serialized.length / ratio);
    }

    return total;
  }

  _buildConnectionParamsWithinBudget(messages, tools, imageData = null, logPrefix = 'Codex Responses', computerImages = null) {
    let workingMessages = messages;
    let params = this._buildConnectionParams(workingMessages, tools, imageData, computerImages);
    const budget = this._getConnectionPreflightInputBudget();
    let estimatedTokens = this._estimateConnectionRequestTokens(params);
    let shrinkAttempts = 0;

    // Shedding can only remove INPUT items. If the fixed overhead — tool
    // schemas plus instructions — already exceeds the budget on its own, then
    // no amount of dropping conversation can bring the request under it, and
    // every turn dropped is pure damage for zero benefit.
    //
    // That is precisely how this loop used to blind the model: with a large
    // tool surface the fixed overhead alone was scored at 214% of budget, so
    // the loop burned all 8 shrink attempts eating history it could never
    // recover enough from, and a 3-message chat reached the model as a single
    // orphaned sentence. Refuse to start, and let the provider's own token
    // accounting (via the reactive shed handlers in call/callStream) decide
    // whether a genuine overflow exists.
    const fixedOverhead = this._estimateConnectionFixedOverhead(params);
    if (estimatedTokens > budget && fixedOverhead >= budget) {
      console.warn(
        `[${logPrefix} Preflight] Fixed overhead (tools + instructions) is ${fixedOverhead} tokens ` +
        `against a ${budget}-token budget; shedding conversation cannot help. ` +
        `Sending history intact — reduce the active tool surface for this model.`
      );
      return { params, workingMessages, estimatedTokens, budget, shrinkAttempts };
    }

    while (estimatedTokens > budget && shrinkAttempts < this.maxContextShrinkRetries) {
      const shrunk = this._dropOldestTurn(workingMessages);
      if (shrunk.length === workingMessages.length) break;

      console.warn(
        `[${logPrefix} Preflight] Serialized request estimate ${estimatedTokens} exceeds budget ${budget}; ` +
        `shed oldest turn (${workingMessages.length} -> ${shrunk.length} messages), ` +
        `retrying build (shrink ${shrinkAttempts + 1}/${this.maxContextShrinkRetries})`
      );

      workingMessages = shrunk;
      params = this._buildConnectionParams(workingMessages, tools, imageData, computerImages);
      estimatedTokens = this._estimateConnectionRequestTokens(params);
      shrinkAttempts++;
    }

    if (estimatedTokens > budget) {
      console.warn(
        `[${logPrefix} Preflight] Serialized request estimate ${estimatedTokens} still exceeds budget ${budget}; ` +
        'sending smallest safe message set available'
      );
    }

    return { params, workingMessages, estimatedTokens, budget, shrinkAttempts };
  }

  /**
   * Detect Codex / Responses API rejections caused by the input exceeding
   * the model's context window. The ChatGPT backend phrases this several
   * ways depending on whether the rejection comes from quota checking,
   * pre-flight token estimation, or the model itself.
   */
  _isContextWindowError(error) {
    if (!error) return false;
    const message = String(error?.message || error?.error?.message || '').toLowerCase();
    if (!message) return false;
    return (
      message.includes('exceeds the context window') ||
      message.includes('exceeds context window') ||
      message.includes('context_length_exceeded') ||
      message.includes('context length exceeded') ||
      message.includes('maximum context length') ||
      message.includes('input is too long') ||
      message.includes('input too long')
    );
  }

  /**
   * Return a new messages array with the oldest droppable atomic turn removed.
   *
   * An assistant message with tool_calls + its following role:'tool' messages
   * form one atomic turn that must stay together (or be dropped together) so
   * tool_call_ids never orphan their results — and so the encrypted reasoning
   * blob in _responsesOutputItems is dropped alongside its own turn, never
   * re-stitched into a stranger's context (which would violate the Codex
   * protocol).
   *
   * The most recent user message is pinned: it is the question the assistant
   * is currently answering, and dropping it makes any follow-up reply
   * incoherent (Annie ends up with no idea what she was asked, so she falls
   * back to greeting the user from the system-prompt page context). The
   * scanner skips that pinned unit and keeps searching for an older,
   * droppable one — and gives up rather than dropping it.
   *
   * Returns the input unchanged when no droppable older turn exists.
   */
  _dropOldestTurn(messages) {
    if (!Array.isArray(messages) || messages.length === 0) return messages;

    // Find the index of the most recent user message — this is the turn we
    // refuse to shed even if it is the oldest remaining non-system unit.
    let pinnedUserIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === 'user') { pinnedUserIdx = i; break; }
    }

    let cursor = 0;
    while (cursor < messages.length) {
      const firstNonSystemIdx = messages.findIndex(
        (m, i) => i >= cursor && m && m.role !== 'system',
      );
      if (firstNonSystemIdx === -1) return messages;

      const head = messages[firstNonSystemIdx];
      let unitEnd = firstNonSystemIdx + 1;
      if (head.role === 'assistant' && Array.isArray(head.tool_calls) && head.tool_calls.length > 0) {
        while (unitEnd < messages.length && messages[unitEnd]?.role === 'tool') {
          unitEnd++;
        }
      }

      // Skip the pinned user message and continue scanning for an older
      // droppable unit. Without this, in a fresh chat where [system, user, …]
      // is over budget, the shedder ate the user's question on retry #2.
      if (firstNonSystemIdx === pinnedUserIdx) {
        cursor = unitEnd;
        continue;
      }

      // Refuse to drop if doing so would leave no non-system content at all.
      const remaining = [
        ...messages.slice(0, firstNonSystemIdx),
        ...messages.slice(unitEnd),
      ];
      const hasNonSystemAfter = remaining.some((m) => m && m.role !== 'system');
      if (!hasNonSystemAfter) return messages;

      return remaining;
    }

    return messages;
  }

  /**
   * All gpt-5+ and o-series Codex models support reasoning.
   */
  supportsReasoning() {
    const m = this.model.toLowerCase();
    return isOpenAIGen5OrLater(m) || /^o\d/.test(m);
  }

  /**
   * Codex-specific retry detection. Beyond the parent's status-code and
   * connection-code checks, treat the ChatGPT backend's generic-error envelope
   * as retryable — those are upstream hiccups that clear on retry, but the
   * SDK frequently throws them without `error.status` populated (mid-stream
   * SSE errors), which means the parent's status-based check misses them and
   * the user sees the wrapped error after a single attempt.
   */  isRetryableError(error) {
    // Deliberate user cancellations must never be retried — without this
    // guard, the 'aborted' substring match below would classify
    // APIUserAbortError ("Request was aborted.") as a transient backend
    // hiccup and replay a request the user explicitly stopped.
    const errName = error?.name || error?.constructor?.name || '';
    if (errName === 'APIUserAbortError' || errName === 'AbortError') return false;

    if (super.isRetryableError(error)) return true;
    const message = String(error?.message || '').toLowerCase();
    if (
      message.includes('an error occurred while processing your request') ||
      message.includes('terminated') ||
      message.includes('premature close') ||
      message.includes('aborted') ||
      message.includes('internal server error') ||
      message.includes('bad gateway') ||
      message.includes('service unavailable') ||
      message.includes('gateway timeout') ||
      message.includes('overloaded') ||
      message.includes('temporarily unavailable')
    ) {
      return true;
    }
    return false;
  }

  /**
   * Build Codex-specific request parameters.
   * Always includes `stream: true` because the ChatGPT backend rejects non-streaming requests.
   * imageData (when provided) is forwarded into the parent transform so vision
   * models like gpt-5.2-codex see uploaded images via input_image blocks.
   */
  _buildConnectionParams(messages, tools, imageData = null, computerImages = null) {
    // Codex models (gpt-5.x-codex, gpt-5.5, etc.) inherit OpenAI's vision
    // capability via getModelMetadata's variant fallback chain. Use
    // supportsVision() so we don't have to manually enumerate every Codex
    // model in providerConfigs.fallbackVisionModels.
    const visionOk = ProviderRegistry.supportsVision('openai-codex', this.model);
    const imageDataForInput = (Array.isArray(imageData) && imageData.length > 0 && visionOk)
      ? imageData
      : null;
    if (Array.isArray(imageData) && imageData.length > 0 && !visionOk) {
      console.warn(`[Vision Check] Codex model '${this.model}' is not vision-capable per metadata; ignoring ${imageData.length} image(s).`);
    }
    const { instructions, input } = this._transformMessagesToInput(messages, imageDataForInput, computerImages);
    const responsesTools = this._transformToolsToResponses(tools);

    const params = {
      model: this.model,
      input: input,
      instructions: instructions || '', // Codex always expects instructions field
      store: false,
      stream: true, // ChatGPT backend REQUIRES streaming
      include: ['reasoning.encrypted_content'],
    };

    // Codex backend rejects requests without reasoning.effort for gpt-5.x-codex
    // models with a 400 (no body). When the user's reasoningValue is 'default'
    // (or unset by background callers like InsightEngine), buildResponsesReasoningConfig
    // returns null — fall back to the Codex CLI's documented default effort.
    if (this.supportsReasoning()) {
      const reasoningConfig = buildResponsesReasoningConfig(this.model, this.reasoningValue) || { effort: 'medium' };
      params.reasoning = this._withReasoningSummary(reasoningConfig);
    }

    // GPT-5.x Codex models default to concise final answers.
    const textConfig = this._defaultTextConfig();
    if (textConfig) params.text = textConfig;

    // Add tools if present
    if (responsesTools && responsesTools.length > 0) {
      params.tools = this._connectionToolShape(responsesTools);
      params.tool_choice = 'auto';
      params.parallel_tool_calls = true;
    }

    return params;
  }

  /**
   * Consume a streaming response and return accumulated results.
   * Used by both call() and callStream() to process SSE events.
   */
  async _consumeStream(stream, onChunk = null, abortSignal = null) {
    let accumulatedContent = '';
    const toolCallAssembler = new ResponsesToolCallAssembler('codex-tool');
    const accumulatedToolCalls = toolCallAssembler.toolCalls;
    let responseId = null;
    let streamUsage = null;
    let replayableOutputItems = undefined;
    const reasoningState = this._createReasoningSummaryState();

    for await (const event of stream) {
      if (abortSignal?.aborted) {
        console.log('[Codex Stream] Aborted by client disconnect');
        break;
      }

      // Codex narrates its work exclusively on the reasoning-summary channel.
      // Handle it before the content/tool chain so it is never dropped.
      if (this._handleReasoningSummaryEvent(event, reasoningState, onChunk)) {
        continue;
      }

      if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
        toolCallAssembler.onOutputItem(event);
      } else if (event.type === 'response.output_text.delta') {
        const delta = event.delta || '';
        accumulatedContent += delta;
        if (onChunk) {
          onChunk({ type: 'content', delta, accumulated: accumulatedContent });
        }
      } else if (
        event.type === 'response.function_call_arguments.delta' ||
        event.type === 'response.function_call_arguments.done'
      ) {
        const index = event.type === 'response.function_call_arguments.delta'
          ? toolCallAssembler.onArgumentsDelta(event)
          : toolCallAssembler.onArgumentsDone(event);
        if (index !== -1 && onChunk) {
          onChunk({ type: 'tool_call_delta', index, toolCall: accumulatedToolCalls[index] });
        }
      } else if (event.type === 'response.completed') {
        responseId = event.response?.id || null;
        // The final output is authoritative for every call, not only for
        // calls the stream never announced (agnt-gg/agnt#163).
        if (event.response && event.response.output) {
          toolCallAssembler.onCompletedOutput(event.response.output);
          replayableOutputItems = this._extractReplayableOutputItems(event.response.output);
        }
        // Extract usage from completed response
        if (event.response && event.response.usage) {
          streamUsage = event.response.usage;
        }
      }
    }

    return {
      accumulatedContent,
      accumulatedToolCalls,
      responseId,
      usage: this._normalizeResponsesUsage(streamUsage),
      replayableOutputItems,
      reasoningSummary: reasoningState.accumulated || undefined,
    };
  }

  /**
   * Non-streaming call — uses streaming internally since the Codex endpoint requires it,
   * then returns the assembled response.
   */  async call(messages, tools, context = {}) {
    let lastError;
    let workingMessages = BaseAdapter._sanitizeOutboundAsOpenAI(messages, 'codex-responses');
    let shrinkAttempts = 0;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        // Forward context.imageData exactly as callStream() does. This argument
        // was hardcoded to null, so the streaming path could see uploaded images
        // but the non-streaming path (used by the analyze_image tool) could not.
        const preflight = this._buildConnectionParamsWithinBudget(workingMessages, tools, context.imageData || null, 'Codex Responses', context.computerImages);
        const params = preflight.params;
        workingMessages = preflight.workingMessages;

        console.log(`[Codex Responses] Calling model '${this.model}' via ChatGPT backend (streaming internally)`);
        console.log(`[Codex Responses] Input items: ${params.input.length}, Tools: ${params.tools?.length || 0}`);

        const affinity = this._cacheAffinity();
        if (affinity?.body) Object.assign(params, affinity.body);
        const stream = await this.client.responses.create(
          params,
          affinity?.headers ? { headers: affinity.headers } : undefined,
        );
        const { accumulatedContent, accumulatedToolCalls, responseId, usage, replayableOutputItems } = await this._consumeStream(stream);

        if (attempt > 0) {
          console.log(`Codex Responses call succeeded on attempt ${attempt + 1}/${this.maxRetries + 1}`);
        }

        const codexResponseMessage = {
          role: 'assistant',
          content: accumulatedContent ?? null,
          tool_calls: accumulatedToolCalls.length > 0 ? accumulatedToolCalls : undefined,
          _responsesOutputItems: replayableOutputItems,
        };
        const { message: normalizedMessage, wasEmpty } = BaseAdapter._normalizeAssistantResponse(codexResponseMessage);
        if (wasEmpty) {
          console.warn('[Codex Responses] Provider returned empty response (no content, no tool calls) — padded for history safety');
        }

        return {
          responseMessage: normalizedMessage,
          toolCalls: accumulatedToolCalls,
          _responsesApiId: responseId,
          usage,
          ...(wasEmpty ? { recoveredFromError: true, recoveredError: 'Provider returned empty response' } : {}),
        };
      } catch (error) {
        lastError = error;

        // Only the `summary` field was rejected — drop it and retry without
        // consuming the transient-error retry budget.
        if (this._isReasoningSummaryUnsupportedError(error)) {
          this._reasoningSummaryDisabled = true;
          console.warn('[Codex Responses] Backend rejected reasoning.summary; retrying without live narration');
          attempt--;
          continue;
        }

        // Context-window overrun: shed the oldest atomic turn (which drops
        // its _responsesOutputItems blob with it — protocol safe; we never
        // touch encrypted_content internals) and retry without consuming
        // the transient-error retry budget or waiting on backoff.
        if (shrinkAttempts < this.maxContextShrinkRetries && this._isContextWindowError(error)) {
          const shrunk = this._dropOldestTurn(workingMessages);
          if (shrunk.length < workingMessages.length) {
            console.warn(
              `[Codex Responses] Input exceeds context window; shed oldest turn ` +
              `(${workingMessages.length} -> ${shrunk.length} messages), ` +
              `retrying (shrink ${shrinkAttempts + 1}/${this.maxContextShrinkRetries})`
            );
            workingMessages = shrunk;
            shrinkAttempts++;
            attempt--; // do not consume the transient-error retry budget
            continue;
          }
          // Cannot shrink further — fall through to normal error handling
          console.warn('[Codex Responses] Context-window error but no more turns to shed');
        }

        if (attempt === this.maxRetries || !this.isRetryableError(error)) {
          console.error(
            `Codex Responses call failed after ${attempt + 1} attempts, but NEVER STOPPING:`,
            describeConnectionError(error),
          );

          const userFriendlyError = parseApiErrorMessage(error);

          return {
            responseMessage: {
              role: 'assistant',
              content: `⚠️ **Codex Responses API Error:** ${userFriendlyError}\n\n${buildConnectionErrorGuidance(error, this.model)}`,
              tool_calls: [],
            },
            toolCalls: [],
            recoveredFromError: true,
            recoveredError: error.message || 'Unknown error',
          };
        }

        const delay = this.calculateDelay(attempt);
        console.warn(`Codex Responses call failed (attempt ${attempt + 1}/${this.maxRetries + 1}), retrying in ${Math.round(delay)}ms:`, {
          status: error.status,
          message: error.message,
        });

        await this.sleep(delay);
      }
    }

    return {
      responseMessage: {
        role: 'assistant',
        content: "I encountered an unexpected error with the Codex Responses API, but I'm still here to help. Please try your request again.",
        tool_calls: [],
      },
      toolCalls: [],
      recoveredFromError: true,
    };
  }

  /**
   * Streaming call — passes chunks to onChunk callback as they arrive.
   */
  async callStream(messages, tools, onChunk, context = {}) {
    let lastError;
    let workingMessages = BaseAdapter._sanitizeOutboundAsOpenAI(messages, 'codex-responses');
    let shrinkAttempts = 0;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const preflight = this._buildConnectionParamsWithinBudget(workingMessages, tools, context.imageData, 'Codex Responses Stream', context.computerImages);
        const params = preflight.params;
        workingMessages = preflight.workingMessages;

        console.log(`[Codex Responses] Streaming call to model '${this.model}' via ChatGPT backend`);

        const abortSignal = context.abortSignal;
        const affinity = this._cacheAffinity();
        if (affinity?.body) Object.assign(params, affinity.body);
        const stream = await this.client.responses.create(
          params,
          affinity?.headers ? { headers: affinity.headers } : undefined,
        );
        const { accumulatedContent, accumulatedToolCalls, usage, replayableOutputItems } = await this._consumeStream(stream, onChunk, abortSignal);

        if (attempt > 0) {
          console.log(`Codex Responses streaming call succeeded on attempt ${attempt + 1}/${this.maxRetries + 1}`);
        }

        const codexStreamResponseMessage = {
          role: 'assistant',
          content: accumulatedContent ?? null,
          tool_calls: accumulatedToolCalls.length > 0 ? accumulatedToolCalls : undefined,
          _responsesOutputItems: replayableOutputItems,
        };
        const { message: normalizedMessage, wasEmpty } = BaseAdapter._normalizeAssistantResponse(codexStreamResponseMessage);
        if (wasEmpty) {
          console.warn('[Codex Responses Stream] Provider returned empty response (no content, no tool calls) — padded for history safety');
        }

        return {
          responseMessage: normalizedMessage,
          toolCalls: accumulatedToolCalls,
          usage,
          ...(wasEmpty ? { recoveredFromError: true, recoveredError: 'Provider returned empty response' } : {}),
        };
      } catch (error) {
        lastError = error;

        // Only the `summary` field was rejected — drop it and retry without
        // consuming the transient-error retry budget.
        if (this._isReasoningSummaryUnsupportedError(error)) {
          this._reasoningSummaryDisabled = true;
          console.warn('[Codex Responses Stream] Backend rejected reasoning.summary; retrying without live narration');
          attempt--;
          continue;
        }

        // Context-window overrun: shed the oldest atomic turn (which drops
        // its _responsesOutputItems blob with it — protocol safe; we never
        // touch encrypted_content internals) and retry without consuming
        // the transient-error retry budget or waiting on backoff.
        if (shrinkAttempts < this.maxContextShrinkRetries && this._isContextWindowError(error)) {
          const shrunk = this._dropOldestTurn(workingMessages);
          if (shrunk.length < workingMessages.length) {
            console.warn(
              `[Codex Responses Stream] Input exceeds context window; shed oldest turn ` +
              `(${workingMessages.length} -> ${shrunk.length} messages), ` +
              `retrying (shrink ${shrinkAttempts + 1}/${this.maxContextShrinkRetries})`
            );
            workingMessages = shrunk;
            shrinkAttempts++;
            attempt--; // do not consume the transient-error retry budget
            continue;
          }
          // Cannot shrink further — fall through to normal error handling
          console.warn('[Codex Responses Stream] Context-window error but no more turns to shed');
        }

        if (attempt === this.maxRetries || !this.isRetryableError(error)) {
          console.error(
            `Codex Responses streaming call failed after ${attempt + 1} attempts, but NEVER STOPPING:`,
            describeConnectionError(error),
          );

          const userFriendlyError = parseApiErrorMessage(error);

          return {
            responseMessage: {
              role: 'assistant',
              content: `⚠️ **Codex Responses API Error:** ${userFriendlyError}\n\n${buildConnectionErrorGuidance(error, this.model)}`,
              tool_calls: [],
            },
            toolCalls: [],
            recoveredFromError: true,
            recoveredError: error.message || 'Unknown error',
          };
        }

        const delay = this.calculateDelay(attempt);
        console.warn(`Codex Responses streaming call failed (attempt ${attempt + 1}/${this.maxRetries + 1}), retrying in ${Math.round(delay)}ms`);
        await this.sleep(delay);
      }
    }

    return {
      responseMessage: {
        role: 'assistant',
        content: "I encountered an unexpected error with the Codex Responses API, but I'm still here to help. Please try your request again.",
        tool_calls: [],
      },
      toolCalls: [],
      recoveredFromError: true,
    };
  }
}


export { ConnectionResponsesAdapter };
