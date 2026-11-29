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

class OpenAIResponsesAdapter extends BaseAdapter {
  constructor(client, model, options = {}) {
    super(client, model);
    this.reasoningValue = options.reasoningValue || 'default';
    this.promptCachePolicy = openAIPromptCachePolicy(model);
    // Provider + conversation identity, for BaseAdapter._cacheAffinity. This
    // hierarchy did not carry them before, which is why the Codex cache hint
    // had nowhere to attach.
    this.provider = options.provider || 'openai';
    this.conversationId = options.conversationId || null;
    this.maxRetries = 3;
    this.baseDelay = 1000;
    this.retryableStatusCodes = new Set([429, 500, 502, 503, 504, 529]);

    // Models that support reasoning (o-series)
    this.reasoningModels = new Set(['o1', 'o1-mini', 'o1-preview', 'o3', 'o3-mini', 'o3-preview', 'gpt-5', 'gpt-5.1-codex-max']);

    // Self-healing kill switch for `reasoning.summary`. Some organizations are
    // not cleared to receive reasoning summaries; if the API rejects the field
    // we flip this and retry without it rather than failing the turn.
    this._reasoningSummaryDisabled = false;
  }

  /**
   * GPT-5.x defaults to concise final answers. Keep this model-gated so older
   * Responses models do not receive a field they may not support.
   */
  _defaultTextConfig() {
    return /^gpt-5(?:$|[.-])/i.test(this.model) ? { verbosity: 'low' } : null;
  }

  /**
   * Sleep for a given number of milliseconds
   */
  sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Calculate delay with exponential backoff and jitter
   */
  calculateDelay(attempt) {
    const exponentialDelay = this.baseDelay * Math.pow(2, attempt);
    const jitter = Math.random() * 0.1 * exponentialDelay;
    return Math.min(exponentialDelay + jitter, 30000);
  }

  /**
   * Check if an error is retryable
   */  isRetryableError(error) {
    if (error.status && this.retryableStatusCodes.has(error.status)) {
      return true;
    }
    // Transient network / SDK-wrapped connection errors — shared BaseAdapter
    // helper (also covers ConnectionResponsesAdapter via its super call).
    if (this._isTransientNetworkError(error)) {
      return true;
    }
    return false;
  }

  /**
   * Check if the current model supports reasoning
   */
  supportsReasoning() {
    const modelLower = this.model.toLowerCase();
    return this.reasoningModels.has(this.model) || /^o\d/.test(modelLower) || isOpenAIGen5OrLater(modelLower);
  }

  /**
   * Transform OpenAI Chat Completions messages to Responses API input format.
   * When imageData is provided, append input_image blocks to the last
   * injectable user message so vision-capable models (gpt-5.x, gpt-4o, o-series,
   * gpt-5.x-codex) can actually see uploaded images. Without this the
   * Responses API call would silently drop them — the parent chat-completions
   * adapter has its own image injection but this code path bypassed it.
   * https://developers.openai.com/api/docs/guides/images-vision
   */
  /**
   * Normalize Responses-API usage into the Chat-Completions shape the rest of
   * AGNT accounts in.
   *
   * Chat Completions reports cached prompt reads as
   *   usage.prompt_tokens_details.cached_tokens
   * The Responses API — used by gpt-5.x AND every Codex model — reports the
   * identical number as
   *   usage.input_tokens_details.cached_tokens
   * OrchestratorService.accumulateUsage() only read the former, so every cache
   * hit on this transport was accumulated as zero and prompt-cache health was
   * invisible on exactly the provider where it mattered most. Mirror the field
   * instead of teaching every consumer both shapes.
   */
  _normalizeResponsesUsage(usage) {
    if (!usage) return undefined;
    const cached = usage.input_tokens_details?.cached_tokens
      ?? usage.prompt_tokens_details?.cached_tokens;
    if (cached === undefined || cached === null) return usage;
    return {
      ...usage,
      prompt_tokens_details: { ...(usage.prompt_tokens_details || {}), cached_tokens: cached },
    };
  }

  /** 'responses' when this model accepts `additional_tools` input items. See deferredTools.js. */
  deferredToolStyle() {
    return responsesSupportsDeferredTools(this.model) ? 'responses' : null;
  }

  /** Loaded tools, shaped exactly like this transport's top-level tools. */
  _loadedToolDefinitions(schemas) {
    return this._transformToolsToResponses(schemas) || [];
  }

  _transformMessagesToInput(messages, imageData = null, computerImages = null) {
    // Extract system message as instructions
    const systemMessage = messages.find((m) => m.role === 'system');
    const instructions = systemMessage?.content || '';

    // Transform conversation messages to input items
    const conversationMessages = messages.filter((m) => m.role !== 'system');

    const inputItems = conversationMessages.map((msg) => {
      // Handle tool results
      if (msg.role === 'tool') {
        const output = {
          type: 'function_call_output',
          call_id: msg.tool_call_id,
          output: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? ''),
        };
        // A discover_tools load: the loaded definitions follow the output as an
        // additional_tools item, at the same point on every request. The tool
        // array never changes, so the cached prefix survives the discovery.
        const load = msg[TOOL_LOAD_FIELD];
        if (load?.schemas?.length && this.deferredToolStyle()) {
          return [output, { type: 'additional_tools', role: 'developer', tools: this._loadedToolDefinitions(load.schemas) }];
        }
        return output;
      }

      // Responses API stateless mode needs prior output items replayed
      // verbatim-ish, especially encrypted reasoning items before tool results.
      if (msg.role === 'assistant' && Array.isArray(msg._responsesOutputItems) && msg._responsesOutputItems.length > 0) {
        return this._sanitizeResponsesOutputItemsForInput(msg._responsesOutputItems);
      }

      // Handle assistant messages with tool calls
      if (msg.role === 'assistant' && msg.tool_calls && msg.tool_calls.length > 0) {
        const items = [];

        // Add text content if present
        if (msg.content) {
          items.push({
            type: 'message',
            role: 'assistant',
            content: this._toResponsesContent(msg.content, 'output_text'),
          });
        }

        // Add function calls
        msg.tool_calls.forEach((tc) => {
          items.push({
            type: 'function_call',
            call_id: tc.id,
            name: tc.function.name,
            arguments: tc.function.arguments,
          });
        });

        return items;
      }

      // Handle regular user/assistant messages
      const role = msg.role === 'assistant' ? 'assistant' : 'user';
      const contentType = msg.role === 'assistant' ? 'output_text' : 'input_text';

      return {
        type: 'message',
        role: role,
        content: this._toResponsesContent(msg.content, contentType),
      };
    });

    // Flatten any nested arrays (from assistant messages with tool calls)
    const flattenedInput = inputItems.flat();

    // Inject input_image blocks into the last user message when imageData is present.
    // Match the chat-completions adapter's "skip tool_result carriers" behavior so we
    // don't clobber a tool_result-bearing user item.
    if (Array.isArray(imageData) && imageData.length > 0) {
      let targetIdx = -1;
      for (let i = flattenedInput.length - 1; i >= 0; i--) {
        const item = flattenedInput[i];
        if (item && item.type === 'message' && item.role === 'user') {
          targetIdx = i;
          break;
        }
      }
      if (targetIdx !== -1) {
        const targetItem = flattenedInput[targetIdx];
        const newContent = Array.isArray(targetItem.content) ? [...targetItem.content] : [];
        let appended = 0;
        imageData.forEach((img) => {
          if (img.unsupported || !img.type || !img.data) return;
          newContent.push({
            type: 'input_image',
            image_url: `data:${img.type};base64,${img.data}`,
          });
          appended++;
        });
        if (appended > 0) {
          flattenedInput[targetIdx] = { ...targetItem, content: newContent };
          console.log(`[OpenAI Responses Vision] Added ${appended}/${imageData.length} input_image block(s) to last user message`);
        } else {
          console.warn('[OpenAI Responses Vision] All images marked unsupported or empty; nothing injected.');
        }
      } else {
        console.warn('[OpenAI Responses Vision] No injectable user message found; skipping image injection.');
      }
    }

    const visualMessages = appendComputerImages([], computerImages, 'openai', ProviderRegistry.supportsVision('openai', this.model));
    for (const message of visualMessages) {
      flattenedInput.push({ type:'message', role:'user', content: typeof message.content === 'string' ? [{type:'input_text',text:message.content}] : message.content.map(part => part.type === 'text' ? {type:'input_text',text:part.text} : {type:'input_image',image_url:part.image_url.url}) });
    }
    return { instructions, input: flattenedInput };
  }

  /**
   * Message content as Responses content parts. `text` MUST be a string: an
   * OpenAI parts array (user text + image_url) is valid input on every other
   * transport, and passing it through verbatim is what produced
   * "Invalid type for 'input[0].content[0].text': expected a string".
   */
  _toResponsesContent(content, textType) {
    if (!Array.isArray(content)) {
      return [{ type: textType, text: typeof content === 'string' ? content : (content == null ? '' : JSON.stringify(content)) }];
    }
    const parts = content.map((part) => {
      if (part?.type === 'image_url' && textType === 'input_text') {
        const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
        return url ? { type: 'input_image', image_url: url } : null;
      }
      if (typeof part?.text === 'string') return { type: textType, text: part.text };
      return part == null ? null : { type: textType, text: JSON.stringify(part) };
    }).filter(Boolean);
    return parts.length > 0 ? parts : [{ type: textType, text: '' }];
  }

  _sanitizeResponsesOutputItemsForInput(outputItems) {
    if (!Array.isArray(outputItems)) return [];

    return outputItems
      .map((item) => {
        if (!item || typeof item !== 'object') return null;

        if (item.type === 'reasoning') {
          return {
            type: 'reasoning',
            id: item.id,
            summary: Array.isArray(item.summary) ? item.summary : [],
            ...(item.encrypted_content ? { encrypted_content: item.encrypted_content } : {}),
            ...(item.status ? { status: item.status } : {}),
          };
        }

        if (item.type === 'function_call') {
          return {
            type: 'function_call',
            call_id: item.call_id,
            name: item.name || '',
            arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments || {}),
            ...(item.id ? { id: item.id } : {}),
            ...(item.status ? { status: item.status } : {}),
          };
        }

        if (item.type === 'message' && item.role === 'assistant') {
          const content = Array.isArray(item.content)
            ? item.content
                .filter((part) => part && part.type === 'output_text')
                .map((part) => ({
                  type: 'output_text',
                  text: part.text || '',
                  ...(Array.isArray(part.annotations) ? { annotations: part.annotations } : {}),
                }))
            : [];

          if (content.length === 0) return null;
          return {
            type: 'message',
            role: 'assistant',
            content,
            ...(item.id ? { id: item.id } : {}),
            ...(item.status ? { status: item.status } : {}),
          };
        }

        return null;
      })
      .filter(Boolean);
  }

  _extractReplayableOutputItems(output) {
    if (!Array.isArray(output)) return undefined;
    const replayable = this._sanitizeResponsesOutputItemsForInput(output);
    return replayable.length > 0 ? replayable : undefined;
  }

  /**
   * Recursively sanitize a JSON Schema so the Responses API accepts it.
   * - Ensures every "type": "array" has an "items" field.
   * - Strips non-standard keys the Responses API rejects.
   */
  _sanitizeSchema(schema, isRoot = false) {
    if (!schema || typeof schema !== 'object') {
      return isRoot ? { type: 'object', properties: {} } : { type: 'string' };
    }

    if (Array.isArray(schema)) {
      // A schema itself must be an object. Treat a non-standard schema array as
      // alternatives and keep the first usable schema rather than forwarding an
      // invalid array to the Responses API.
      return schema.length > 0
        ? this._sanitizeSchema(schema[0], isRoot)
        : (isRoot ? { type: 'object', properties: {} } : { type: 'string' });
    }

    const result = { ...schema };
    const validTypes = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
    const uiTypeMap = {
      text: 'string',
      textarea: 'string',
      password: 'string',
      email: 'string',
      url: 'string',
      date: 'string',
      datetime: 'string',
      select: 'string',
      radio: 'string',
      checkbox: 'boolean',
      toggle: 'boolean',
      range: 'number',
      json: 'object',
      list: 'array',
    };

    const normalizeType = (type) => {
      if (Array.isArray(type)) {
        // Codex Responses rejects AGNT-generated union arrays in some tool
        // schemas. Preserve the first valid scalar type deterministically.
        const firstValid = type.find((entry) => validTypes.has(entry));
        return firstValid || 'string';
      }
      if (validTypes.has(type)) return type;
      if (typeof type === 'string' && uiTypeMap[type.toLowerCase()]) {
        return uiTypeMap[type.toLowerCase()];
      }
      return null;
    };

    const normalizedType = normalizeType(result.type);
    if (normalizedType) {
      result.type = normalizedType;
    } else if (isRoot || (result.properties && typeof result.properties === 'object')) {
      result.type = 'object';
    } else if (result.items) {
      result.type = 'array';
    } else {
      result.type = 'string';
    }

    // The function parameters root must always be an object schema.
    if (isRoot) result.type = 'object';

    if (result.type === 'object' && (!result.properties || typeof result.properties !== 'object' || Array.isArray(result.properties))) {
      result.properties = {};
    }

    // Array type must have a valid items schema.
    if (result.type === 'array' && !result.items) {
      result.items = { type: 'string' };
    }

    if (result.items) {
      result.items = this._sanitizeSchema(result.items, false);
    }

    if (result.properties) {
      const sanitized = {};
      for (const [key, value] of Object.entries(result.properties)) {
        sanitized[key] = this._sanitizeSchema(value, false);
      }
      result.properties = sanitized;
    }

    if (result.additionalProperties && typeof result.additionalProperties === 'object') {
      result.additionalProperties = this._sanitizeSchema(result.additionalProperties, false);
    }

    return result;
  }

  /**
   * Transform OpenAI tools format to Responses API format
   */
  _transformToolsToResponses(tools) {
    if (!tools || tools.length === 0) return undefined;

    return tools.map((tool) => ({
      type: 'function',
      name: tool.function.name,
      description: tool.function.description || '',
      // Responses/Codex require every function parameter schema to be a valid
      // root object under JSON Schema. Normalize AGNT UI-oriented schemas here.
      parameters: this._sanitizeSchema(tool.function.parameters, true),
    }));
  }

  /**
   * Extract tool calls from Responses API output
   */
  _extractToolCalls(output) {
    const toolCalls = [];

    if (!output || !Array.isArray(output)) return toolCalls;

    output.forEach((item, index) => {
      if (item.type === 'function_call') {
        toolCalls.push({
          id: item.call_id || item.id || `responses-tool-${Date.now()}-${index}`,
          type: 'function',
          function: {
            name: item.name,
            arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments || {}),
          },
        });
      }
    });

    return toolCalls;
  }

  /**
   * Extract text content from Responses API output
   */
  _extractTextContent(output) {
    if (!output || !Array.isArray(output)) return '';

    let textContent = '';

    output.forEach((item) => {
      if (item.type === 'message' && item.role === 'assistant') {
        if (item.content && Array.isArray(item.content)) {
          item.content.forEach((contentItem) => {
            if (contentItem.type === 'output_text' && contentItem.text) {
              textContent += contentItem.text;
            }
          });
        }
      }
    });

    return textContent;
  }

  /**
   * Reasoning-summary streaming.
   *
   * Reasoning models (gpt-5.x-codex, o-series) deliberately emit almost nothing
   * on `output_text` while they work — their interim narration arrives ONLY on
   * the `response.reasoning_summary_*` channel. We already ask for it via
   * `reasoning.summary`, but the stream loops had no branch for those events,
   * so every mid-task update was read off the wire and dropped. The visible
   * symptom: a long run of tool calls in total silence followed by one big
   * summary at the end, while other providers appear to narrate as they go.
   *
   * Forwarding these as `type: 'reasoning'` puts them on the same path the
   * Anthropic adapter uses for `thinking_delta` — OrchestratorService turns it
   * into a `reasoning_delta` SSE event and the UI appends it live.
   *
   * Summary text is deliberately NOT merged into `accumulatedContent`: it is
   * narration, not the assistant's answer, and must never enter replayed history.
   */
  _createReasoningSummaryState() {
    return { accumulated: '', partText: '' };
  }

  /**
   * @returns {boolean} true when the event belonged to the reasoning-summary
   *   channel and was fully handled here (caller should skip its own chain).
   */
  _handleReasoningSummaryEvent(event, state, onChunk) {
    const type = event?.type;
    if (
      type !== 'response.reasoning_summary_part.added' &&
      type !== 'response.reasoning_summary_text.delta' &&
      type !== 'response.reasoning_summary_text.done'
    ) {
      return false;
    }
    if (!state) return true;

    const emit = (delta) => {
      if (!delta) return;
      state.accumulated += delta;
      if (onChunk) {
        onChunk({ type: 'reasoning', delta, accumulated: state.accumulated });
      }
    };

    if (type === 'response.reasoning_summary_part.added') {
      // One response can carry several summary parts. Without a separator they
      // render as a single run-on paragraph.
      if (state.accumulated) emit('\n\n');
      state.partText = '';
      return true;
    }

    if (type === 'response.reasoning_summary_text.delta') {
      const delta = typeof event.delta === 'string' ? event.delta : '';
      state.partText += delta;
      emit(delta);
      return true;
    }

    // `...text.done` is normally a no-op — the deltas already carried the whole
    // part. Backfill only for backends that emit the terminal event alone, and
    // only when it cleanly extends what we already streamed; otherwise we would
    // duplicate the entire part.
    const full = typeof event.text === 'string' ? event.text : '';
    if (full && full.length > state.partText.length && full.startsWith(state.partText)) {
      emit(full.slice(state.partText.length));
      state.partText = full;
    }
    return true;
  }

  /**
   * Attach `summary: 'auto'` so the provider actually emits the narration the
   * stream loops now consume. Honors the self-healing kill switch.
   */
  _withReasoningSummary(reasoningConfig) {
    if (!reasoningConfig || this._reasoningSummaryDisabled) return reasoningConfig;
    return { ...reasoningConfig, summary: 'auto' };
  }

  /**
   * Detect a rejection that is specifically about the `summary` field, so the
   * caller can drop it and retry instead of failing the whole turn. Deliberately
   * narrow: it must mention summaries AND read like a capability rejection.
   */
  _isReasoningSummaryUnsupportedError(error) {
    if (this._reasoningSummaryDisabled) return false;
    const status = error?.status;
    if (status && status !== 400 && status !== 403 && status !== 422) return false;
    const haystack = [
      error?.message,
      error?.param,
      error?.error?.message,
      error?.error?.param,
      error?.response?.data?.error?.message,
      error?.response?.data?.error?.param,
    ]
      .filter((part) => typeof part === 'string')
      .join(' ')
      .toLowerCase();
    if (!haystack.includes('summar')) return false;
    return /unsupported|not supported|does not support|unknown parameter|unrecognized|invalid|must be verified|verified organization|not allowed|no access/.test(
      haystack,
    );
  }

  async call(messages, tools, context = {}) {
    let lastError;
    messages = BaseAdapter._sanitizeOutboundAsOpenAI(messages, 'openai-responses');

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        // context.imageData -> input_image blocks. Non-streaming call() previously
        // dropped images while callStream() injected them, so the analyze_image
        // tool (which uses call()) silently sent a prompt with no picture attached.
        const { instructions, input } = this._transformMessagesToInput(messages, context.imageData, context.computerImages);
        const responsesTools = this._transformToolsToResponses(tools);

        const requestParams = {
          model: this.model,
          input: input,
          store: false, // Don't store responses by default
          ...(this.promptCachePolicy || {}),
        };

        if (this.supportsReasoning()) {
          requestParams.include = ['reasoning.encrypted_content'];
        }

        // Add instructions if present
        if (instructions) {
          requestParams.instructions = instructions;
        }

        // Add tools if present
        if (responsesTools && responsesTools.length > 0) {
          requestParams.tools = responsesTools;
        }

        if (this.supportsReasoning()) {
          requestParams.reasoning = this._withReasoningSummary(
            buildResponsesReasoningConfig(this.model, this.reasoningValue) || { effort: 'medium' },
          );
        }

        const textConfig = this._defaultTextConfig();
        if (textConfig) requestParams.text = textConfig;

        console.log(`[OpenAI Responses] Calling model '${this.model}' with Responses API`);
        console.log(`[OpenAI Responses] Input items: ${input.length}, Tools: ${responsesTools?.length || 0}`);

        const affinity = this._cacheAffinity();
        if (affinity?.body) Object.assign(requestParams, affinity.body);
        const response = await this.client.responses.create(
          requestParams,
          affinity?.headers ? { headers: affinity.headers } : undefined,
        );

        // Extract content and tool calls from response
        const textContent = this._extractTextContent(response.output);
        const toolCalls = this._extractToolCalls(response.output);

        if (attempt > 0) {
          console.log(`OpenAI Responses call succeeded on attempt ${attempt + 1}/${this.maxRetries + 1}`);
        }

        const responseMessage = {
          role: 'assistant',
          content: textContent ?? null,
          tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
          _responsesOutputItems: this._extractReplayableOutputItems(response.output),
        };

        const { message: normalizedMessage, wasEmpty } = BaseAdapter._normalizeAssistantResponse(responseMessage);
        if (wasEmpty) {
          console.warn('[OpenAI Responses] Provider returned empty response (no content, no tool calls) — padded for history safety');
        }

        return {
          responseMessage: normalizedMessage,
          toolCalls: toolCalls,
          _responsesApiId: response.id, // Store for potential conversation continuation
          usage: this._normalizeResponsesUsage(response.usage),
          ...(wasEmpty ? { recoveredFromError: true, recoveredError: 'Provider returned empty response' } : {}),
        };
      } catch (error) {
        lastError = error;

        // Only the `summary` field was rejected — drop it and retry immediately
        // without consuming the transient-error retry budget. The turn still
        // works, just without live narration.
        if (this._isReasoningSummaryUnsupportedError(error)) {
          this._reasoningSummaryDisabled = true;
          console.warn(`[OpenAI Responses] Model '${this.model}' rejected reasoning.summary; retrying without live narration`);
          attempt--;
          continue;
        }

        if (attempt === this.maxRetries || !this.isRetryableError(error)) {
          console.error(`OpenAI Responses call failed after ${attempt + 1} attempts, but NEVER STOPPING:`, {
            status: error.status,
            message: error.message,
          });

          const userFriendlyError = parseApiErrorMessage(error);

          return {
            responseMessage: {
              role: 'assistant',
              content: `⚠️ **OpenAI Responses API Error:** ${userFriendlyError}\n\nThis model (${this.model}) uses OpenAI's new Responses API. Please check your API configuration or try a different model.`,
              tool_calls: [],
            },
            toolCalls: [],
            recoveredFromError: true,
            recoveredError: error.message || 'Unknown error',
          };
        }

        const delay = this.calculateDelay(attempt);
        console.warn(`OpenAI Responses call failed (attempt ${attempt + 1}/${this.maxRetries + 1}), retrying in ${Math.round(delay)}ms:`, {
          status: error.status,
          message: error.message,
        });

        await this.sleep(delay);
      }
    }

    return {
      responseMessage: {
        role: 'assistant',
        content: "I encountered an unexpected error with the OpenAI Responses API, but I'm still here to help. Please try your request again.",
        tool_calls: [],
      },
      toolCalls: [],
      recoveredFromError: true,
    };
  }

  /**
   * Makes a streaming call to the OpenAI Responses API
   */
  async callStream(messages, tools, onChunk, context = {}) {
    let lastError;
    messages = BaseAdapter._sanitizeOutboundAsOpenAI(messages, 'openai-responses');

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      let accumulatedContent = '';
      const toolCallAssembler = new ResponsesToolCallAssembler('responses-tool');
      const accumulatedToolCalls = toolCallAssembler.toolCalls;
      let streamUsage = null;
      let replayableOutputItems = undefined;
      const reasoningState = this._createReasoningSummaryState();

      try {
        // Gate vision injection on the model's vision capability; non-vision models
        // shouldn't receive input_image blocks (Responses API will 400).
        // supportsVision() uses getModelMetadata's variant fallback so future
        // gpt-5.x / o-series models work without manual list maintenance.
        const visionOk = ProviderRegistry.supportsVision('openai', this.model);
        const imageDataForInput = (Array.isArray(context.imageData) && context.imageData.length > 0 && visionOk)
          ? context.imageData
          : null;
        if (Array.isArray(context.imageData) && context.imageData.length > 0 && !visionOk) {
          console.warn(`[Vision Check] OpenAI model '${this.model}' does not support vision; ignoring ${context.imageData.length} image(s).`);
        }
        const { instructions, input } = this._transformMessagesToInput(messages, imageDataForInput, context.computerImages);
        const responsesTools = this._transformToolsToResponses(tools);

        const requestParams = {
          model: this.model,
          input: input,
          stream: true,
          store: false,
          ...(this.promptCachePolicy || {}),
        };

        if (this.supportsReasoning()) {
          requestParams.include = ['reasoning.encrypted_content'];
        }

        if (instructions) {
          requestParams.instructions = instructions;
        }

        if (responsesTools && responsesTools.length > 0) {
          requestParams.tools = responsesTools;
        }

        if (this.supportsReasoning()) {
          requestParams.reasoning = this._withReasoningSummary(
            buildResponsesReasoningConfig(this.model, this.reasoningValue) || { effort: 'medium' },
          );
        }

        const textConfig = this._defaultTextConfig();
        if (textConfig) requestParams.text = textConfig;

        console.log(`[OpenAI Responses] Streaming call to model '${this.model}'`);

        const abortSignal = context.abortSignal;
        const affinity = this._cacheAffinity();
        if (affinity?.body) Object.assign(requestParams, affinity.body);
        const stream = await this.client.responses.create(
          requestParams,
          affinity?.headers ? { headers: affinity.headers } : undefined,
        );

        // Handle streaming events
        for await (const event of stream) {
          if (abortSignal?.aborted) {
            console.log('[OpenAI Responses Stream] Aborted by client disconnect');
            break;
          }

          // Interim narration (reasoning summaries) is checked first so it can
          // never be swallowed by a later branch in the chain.
          if (this._handleReasoningSummaryEvent(event, reasoningState, onChunk)) {
            continue;
          }

          // Handle different event types from Responses API
          if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
            const index = toolCallAssembler.onOutputItem(event);
            // Announce immediately so the UI shows a pending pill before
            // arg deltas start arriving — otherwise the pill only appears
            // once the first arg token streams in.
            if (index !== -1 && onChunk && accumulatedToolCalls[index].function.name) {
              onChunk({ type: 'tool_call_delta', index, toolCall: accumulatedToolCalls[index] });
            }
          } else if (event.type === 'response.output_text.delta') {
            // Text content delta
            const delta = event.delta || '';
            accumulatedContent += delta;

            if (onChunk) {
              onChunk({
                type: 'content',
                delta: delta,
                accumulated: accumulatedContent,
              });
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
            // The final output is authoritative for every call, not only for
            // calls the stream never announced (agnt-gg/agnt#163).
            if (event.response && event.response.output) {
              toolCallAssembler.onCompletedOutput(event.response.output);
              replayableOutputItems = this._extractReplayableOutputItems(event.response.output);
            }
            // Capture usage from completed response
            if (event.response && event.response.usage) {
              streamUsage = event.response.usage;
            }
          }
        }

        if (attempt > 0) {
          console.log(`OpenAI Responses streaming call succeeded on attempt ${attempt + 1}/${this.maxRetries + 1}`);
        }

        const responseMessage = {
          role: 'assistant',
          content: accumulatedContent ?? null,
          tool_calls: accumulatedToolCalls.length > 0 ? accumulatedToolCalls : undefined,
          _responsesOutputItems: replayableOutputItems,
        };

        const { message: normalizedMessage, wasEmpty } = BaseAdapter._normalizeAssistantResponse(responseMessage);
        if (wasEmpty) {
          console.warn('[OpenAI Responses Stream] Provider returned empty response (no content, no tool calls) — padded for history safety');
        }

        return {
          responseMessage: normalizedMessage,
          toolCalls: accumulatedToolCalls,
          usage: this._normalizeResponsesUsage(streamUsage),
          ...(wasEmpty ? { recoveredFromError: true, recoveredError: 'Provider returned empty response' } : {}),
        };
      } catch (error) {
        lastError = error;

        // Only the `summary` field was rejected — drop it and retry immediately
        // without consuming the transient-error retry budget.
        if (this._isReasoningSummaryUnsupportedError(error)) {
          this._reasoningSummaryDisabled = true;
          console.warn(`[OpenAI Responses] Model '${this.model}' rejected reasoning.summary; retrying without live narration`);
          attempt--;
          continue;
        }

        if (attempt === this.maxRetries || !this.isRetryableError(error)) {
          console.error(`OpenAI Responses streaming call failed after ${attempt + 1} attempts, but NEVER STOPPING:`, {
            status: error.status,
            message: error.message,
          });

          const userFriendlyError = parseApiErrorMessage(error);

          return {
            responseMessage: {
              role: 'assistant',
              content: `⚠️ **OpenAI Responses API Error:** ${userFriendlyError}\n\nThis model (${this.model}) uses OpenAI's new Responses API. Please check your API configuration or try a different model.`,
              tool_calls: [],
            },
            toolCalls: [],
            recoveredFromError: true,
            recoveredError: error.message || 'Unknown error',
          };
        }

        const delay = this.calculateDelay(attempt);
        console.warn(`OpenAI Responses streaming call failed (attempt ${attempt + 1}/${this.maxRetries + 1}), retrying in ${Math.round(delay)}ms`);
        await this.sleep(delay);
      }
    }

    return {
      responseMessage: {
        role: 'assistant',
        content: "I encountered an unexpected error with the OpenAI Responses API, but I'm still here to help. Please try your request again.",
        tool_calls: [],
      },
      toolCalls: [],
      recoveredFromError: true,
    };
  }

  formatToolResults(toolExecutionResults) {
    // Transform tool results to Responses API format
    // Tool results are sent as function_call_output items in the next request
    return toolExecutionResults.map((result) => ({
      role: 'tool',
      tool_call_id: result.tool_call_id,
      content: result.content,
      name: result.name,
      ...(result[TOOL_LOAD_FIELD] ? { [TOOL_LOAD_FIELD]: result[TOOL_LOAD_FIELD] } : {}),
    }));
  }
}

export { OpenAIResponsesAdapter };
