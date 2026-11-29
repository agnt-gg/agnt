import { appendComputerImages } from '../../../computerUse/observationImages.js';
/**
 * The OpenAI-compatible Chat Completions transport.
 *
 * FOURTEEN of the twenty providers speak it: groq, deepseek, openrouter,
 * togetherai, grokai, minimax, zai, kimi, kimi-code, chutes, cursor-cli,
 * grok-build, local and any user-defined custom endpoint.
 *
 * CerebrasAdapter subclasses it because Cerebras is Chat-Completions-shaped
 * but has its own rate-limit semantics and streaming quirks.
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
  providerSupportsTools,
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
import { isLocalProvider, localContextError } from '../../../localModels/inference.js';
import { createLocalThinkingParser } from './localThinking.js';
import { agntServiceNotice } from './agntServiceNotice.js';
import { isUsageCapError } from '../../usageCap.js';
import {
  findLastInjectableUserIndex,
  sanitizeKimiToolSchemas,
} from './_shared.js';


class OpenAiLikeHelpers {

  /**
   * Return a copy of `messages` carrying OpenRouter cache breakpoints, or the
   * original array when this model caches automatically.
   *
   * Three breakpoints, under Anthropic's cap of four:
   *   1. the last system message — AGNT's system prompt plus tool definitions,
   *      the largest and most stable block in the request, and the one that
   *      produced the measured 94.8% saving;
   *   2. + 3. the rolling pair from _applyRollingCacheBreakpoints, so prior
   *      turns survive long tool pauses.
   *
   * Returns a COPY. The array handed to an adapter is the orchestrator's live
   * message ledger, and _applyCacheMarker rewrites string content into content
   * blocks in place. Mutating it here would leak provider-specific request
   * shape back into conversation state that other providers, the token
   * estimator, and the persisted transcript all read.
   */
  _shapeCacheBreakpoints(messages) {
    const contract = this.cacheContract;
    if (!contract || contract.mode !== 'explicit') return messages;
    if (!Array.isArray(messages) || messages.length === 0) return messages;

    const marker = contract.marker;
    if (!marker) return messages;

    const shaped = messages.map((msg) => ({
      ...msg,
      content: Array.isArray(msg.content) ? msg.content.map((b) => ({ ...b })) : msg.content,
    }));

    // Strips stale markers, then marks the rolling pair.
    this._applyRollingCacheBreakpoints(shaped, 2, marker);

    // Then the stable prefix. Must come AFTER the rolling call, which strips.
    for (let i = shaped.length - 1; i >= 0; i--) {
      if (shaped[i].role === 'system') {
        this._applyCacheMarker(shaped[i], { ...marker });
        break;
      }
    }

    return shaped;
  }

  /**
   * Request fields that identify this conversation to OpenRouter.
   *
   * OpenRouter pins a conversation to one upstream endpoint so the prefix that
   * endpoint cached stays reachable. Without an explicit key it derives
   * identity by hashing the opening messages, and per its own docs only
   * establishes stickiness AFTER it has already observed cache usage — so the
   * first hop of a conversation can land on a different upstream and start
   * cold. `session_id` is the documented sticky-routing key and makes that
   * deterministic from request one.
   *
   * Capped at 256 chars per the API contract; AGNT conversation ids are UUIDs,
   * so the slice is a guard against a future id format, not a live concern.
   */
  /**
   * Drop tools for a model its catalogue says cannot take them, then apply
   * provider-specific schema fixes (only Kimi/Kimi Code need sanitising).
   *
   * The drop used to apply to Chutes alone. Catalogues that publish tool
   * support per model (Chutes, and OpenRouter — 67 of 464 live models reject
   * `tools`, measured 2026-09-30) make it knowable for any provider, and the
   * vendor otherwise fails the whole request. Only an explicit false drops
   * tools; unknown sends them as before.
   *
   * A PER-MODEL rule for providers that take tools. Providers that take none
   * at all (the print-CLI connectors) are gated upstream by
   * providerSupportsTools and their requests are left exactly as they were.
   */
  _prepareTools(tools) {
    const metadata = providerSupportsTools(this.provider) ? getModelMetadata(this.provider, this.model) : null;
    if (metadata?.supportsTools === false) {
      console.warn(`[${this.provider}] Model '${this.model}' does not support tool calling; sending request without tools.`);
      return [];
    }

    if (this.provider === 'kimi' || this.provider === 'kimi-code') {
      return sanitizeKimiToolSchemas(tools);
    }
    return tools;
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
    const jitter = Math.random() * 0.1 * exponentialDelay; // 10% jitter
    return Math.min(exponentialDelay + jitter, 30000); // Cap at 30 seconds
  }

  /**
   * Check if an error is retryable
   */
  isRetryableError(error) {
    if (error.status && this.retryableStatusCodes.has(error.status)) {
      return true;
    }    // Transient network / SDK-wrapped connection errors (code-based,
    // message-based, and APIConnectionError shapes) — shared BaseAdapter helper.
    if (this._isTransientNetworkError(error)) {
      return true;
    }

    // Retry 400 errors that are tool/function-related
    if (error.status === 400) {
      const message = error.message?.toLowerCase() || '';
      const errorDetails = error.error?.message?.toLowerCase() || '';
      if (
        message.includes('function') ||
        message.includes('tool') ||
        errorDetails.includes('function') ||
        errorDetails.includes('tool') ||
        message.includes('failed to call') ||
        errorDetails.includes('failed to call')
      ) {
        console.log('Treating 400 tool/function error as retryable');
        return true;
      }
    }

    return false;
  }

  /**
   * Check if error is due to token limit
   */
  isTokenLimitError(error) {
    if (error.status === 400) {
      const message = error.message?.toLowerCase() || '';
      return (
        message.includes('reduce the length') || message.includes('too long') || message.includes('token limit') || message.includes('context length')
      );
    }
    return false;
  }

  async _preflightLocal(request) {
    if (!isLocalProvider(this.provider)) return;
    const { localInference } = await import('../../../localModels/index.js');
    await localInference.preflight(this.model, request, this.provider);
  }

  formatToolResults(toolExecutionResults) {
    // The orchestrator already produces results in the OpenAI-compatible format.
    return toolExecutionResults;
  }
}

export function attachOpenAiLikeHelpers(TargetClass) {
  for (const name of Object.getOwnPropertyNames(OpenAiLikeHelpers.prototype)) {
    if (name === 'constructor') continue;
    TargetClass.prototype[name] = OpenAiLikeHelpers.prototype[name];
  }
}
