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


class AnthropicHelpers {
  /**
   * Get the maximum output tokens for the current model.
   * Ordered most-specific-first to avoid mis-classifying newer variants
   * (e.g. `opus-4-6` must not fall into the generic `opus-4` legacy bucket).
   */
  _getMaxTokensForModel() {
    if (this.modelMaxTokens[this.model]) {
      return this.modelMaxTokens[this.model];
    }

    const m = this.model.toLowerCase();

    // Fable / Mythos family (any version) — 128k
    if (m.includes('fable') || m.includes('mythos')) {
      return 128000;
    }

    // Generation 5+ (future flagships: opus-5, sonnet-5, haiku-5, opus-10, …) — 128k
    if (/(opus|sonnet|haiku)-([5-9]|\d{2,})(\b|-|$)/.test(m)) {
      return 128000;
    }

    // Opus 4.6+ (Opus 4.6 / 4.7 / 4.8 / 4.9 / 4.10 …) — 128k extended output
    if (/opus-4-([6-9]|\d{2,})/.test(m)) {
      return 128000;
    }

    // Opus 4.2 – 4.5 — 64k
    if (/opus-4-[2-5]/.test(m)) {
      return 64000;
    }

    // Opus 4.0 / 4.1 (deprecated) — 32k. Matches `opus-4`, `opus-4-0`, `opus-4-1`.
    if (/opus-4(-[01])?(\b|-|$)/.test(m)) {
      return 32000;
    }

    // Sonnet 4.x — 64k (covers 4.0 / 4.5 / 4.6 / future 4.x)
    if (/sonnet-4/.test(m)) {
      return 64000;
    }

    // Haiku 4.x — 64k
    if (/haiku-4/.test(m)) {
      return 64000;
    }

    // Claude 3.7 — 64k
    if (m.includes('3-7') || m.includes('3.7')) {
      return 64000;
    }

    // Claude 3.5 — 8k
    if (m.includes('3-5') || m.includes('3.5')) {
      return 8192;
    }

    // Claude 3.x legacy — 4k
    if (/claude-3(-|$)/.test(m)) {
      return 4096;
    }

    // Unknown model — assume current flagship ceiling (128k). Anthropic's API
    // requires max_tokens, so we can't omit it; defaulting low would silently
    // truncate long responses from new models we haven't catalogued yet.
    console.warn(`[Anthropic] Unknown model '${this.model}', defaulting max_tokens to 128000 (current flagship ceiling)`);
    return 128000;
  }

  /**
   * Sleep for a given number of milliseconds
   */
  sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Calculate delay with exponential backoff and jitter. Anthropic's explicit
   * Retry-After floor wins when present, capped with the existing 30s ceiling.
   */
  calculateDelay(attempt) {
    const exponentialDelay = this.baseDelay * Math.pow(2, attempt);
    const jitter = Math.random() * 0.1 * exponentialDelay; // 10% jitter
    return Math.min(Math.max(exponentialDelay + jitter, this.lastRetryAfterMs || 0), 30000);
  }

  _captureRetryAfter(error) {
    const raw = error?.headers?.get?.('retry-after') ?? error?.headers?.['retry-after'];
    const seconds = Number(raw);
    this.lastRetryAfterMs = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
  }

  /**
   * Check if an error is retryable
   */
  isRetryableError(error) {
    this._captureRetryAfter(error);
    if (error.status && this.retryableStatusCodes.has(error.status)) {
      return true;
    }    // Transient network / SDK-wrapped connection errors (e.g. the Anthropic
    // SDK's APIConnectionError: status=undefined, message='Connection error.').
    // Without this, a mid-stream network hiccup killed the retry loop — and
    // the refusal→fallback-model call — on the first attempt.
    if (this._isTransientNetworkError(error)) {
      return true;
    }

    // Retry 400 errors that are tool/function-related (same as OpenAI adapter)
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
        console.log('Treating 400 tool/function error as retryable (Anthropic)');
        return true;
      }
    }

    return false;
  }

  /** 'anthropic' when this provider+model accepts defer_loading and tool_reference. See deferredTools.js. */
  deferredToolStyle() {
    return (this.provider === 'anthropic' || this.provider === 'claude-code') && anthropicSupportsDeferredTools(this.model)
      ? 'anthropic'
      : null;
  }

  _transformToolsToAnthropic(tools) {
    if (!tools || tools.length === 0) return [];
    // Repair any schema violations Anthropic's draft-2020-12 validator rejects
    // BEFORE mapping. One bad tool schema 400s the whole request otherwise.
    const safeTools = sanitizeAnthropicToolSchemas(tools);
    // Marked by name, not by object: the sanitizer may return copies.
    const deferred = this.deferredToolStyle()
      ? new Set(tools.filter((t) => t?.[DEFERRED_MARK]).map((t) => t.function?.name))
      : new Set();
    return safeTools.map((tool) => ({
      name: tool.function.name,
      description: tool.function.description,
      input_schema: tool.function.parameters,
      ...(deferred.has(tool.function.name) ? { defer_loading: true } : {}),
    }));
  }

  /**
   * The tool cache breakpoint goes on the LAST RESIDENT tool. A deferred tool
   * may not carry one (400), and deferred definitions are outside the cached
   * prefix anyway. With no deferred tools this is the last tool, as before.
   */
  _markToolCacheBreakpoint(anthropicTools) {
    for (let i = anthropicTools.length - 1; i >= 0; i--) {
      if (!anthropicTools[i].defer_loading) {
        anthropicTools[i].cache_control = { type: 'ephemeral', ttl: '1h' };
        return true;
      }
    }
    return false;
  }

  /**
   * Convert OpenAI-format history messages to Anthropic format.
   * - assistant messages with tool_calls → content array with tool_use blocks
   * - role:"tool" messages → role:"user" with tool_result content blocks
   * - Merge consecutive same-role messages (Anthropic requires alternating)
   */
  _normalizeHistoryMessages(messages, availableToolNames = null) {
    // Both AnthropicAdapter entry points (call + callStream) funnel through
    // here immediately before the request body is built, so this single hook
    // guards every outbound Anthropic payload. Running BEFORE the conversion
    // below is deliberate: the sanitizer emits whichever shape matches the
    // input (role:'tool' for OpenAI-style tool_calls, user/tool_result for
    // Anthropic blocks), and the conversion + consecutive-role merge that
    // follow normalize any injected message into the correct final form.
    messages = BaseAdapter._sanitizeOutbound(messages, 'anthropic');
    // Legacy "(Continuing.)" bridges and the model's imitations of them were
    // only ever produced on this transport; scrub them here so the merge
    // below absorbs the same-role neighbours the drop leaves behind.
    messages = BaseAdapter._scrubImitableStatusTurns(messages, 'anthropic');

    const converted = [];

    for (const msg of messages) {
      if (msg.role === 'assistant' && msg.tool_calls && msg.tool_calls.length > 0 && !Array.isArray(msg.content)) {
        // Convert OpenAI-format tool_calls to Anthropic tool_use content blocks
        const content = [];
        if (msg.content) {
          content.push({ type: 'text', text: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content) });
        }
        for (const tc of msg.tool_calls) {
          let input = {};
          try {
            input = typeof tc.function?.arguments === 'string' ? JSON.parse(tc.function.arguments) : tc.function?.arguments || {};
          } catch {
            input = { raw: tc.function?.arguments };
          }
          content.push({ type: 'tool_use', id: tc.id, name: tc.function?.name || 'unknown', input });
        }
        converted.push({ role: 'assistant', content });
      } else if (msg.role === 'tool') {
        // Convert OpenAI-format tool result to Anthropic tool_result content block
        converted.push({
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: msg.tool_call_id,
            content: msg.content || '',
            ...(msg[TOOL_LOAD_FIELD] ? { [TOOL_LOAD_FIELD]: msg[TOOL_LOAD_FIELD] } : {}),
          }],
        });
      } else {
        converted.push(msg);
      }
    }

    // Merge consecutive same-role messages (Anthropic requires alternating user/assistant)
    //
    // KNOWN ANTI-PATTERN (PRD-082 follow-up): when a user adds a follow-up
    // text message immediately after a tool_result-bearing user message
    // (no assistant turn between them), this merge produces a user message
    // shaped like [tool_result, tool_result, ..., text]. Anthropic's
    // documentation explicitly warns against this: "Never add text blocks
    // immediately after tool results — this teaches Claude to expect user
    // input after every tool use" and is a documented cause of empty 2-3
    // token end_turn responses (the *original* PRD-082 symptom, distinct
    // from the Fable refusal symptom in PRD-083).
    //
    // Anthropic also requires alternating user/assistant, so the merged
    // message cannot simply be split - that needs a fabricated assistant
    // turn, and the model imitated the one we used ("(Continuing.)"),
    // ending real tool rounds on a bare status line.
    //
    // FIXED: the merge below still runs (it has to - Anthropic rejects
    // consecutive same-role messages), and a repair pass then folds any
    // content trailing the last tool_result INTO that tool_result behind a
    // user-input label. Both constraints hold and nothing synthetic enters
    // the assistant side of the transcript. See
    // BaseAdapter._foldTextAfterToolResults and turnContinuity.js.
    const merged = [];
    for (const msg of converted) {
      const last = merged[merged.length - 1];
      if (last && last.role === msg.role) {
        const lastContent = Array.isArray(last.content) ? last.content : [{ type: 'text', text: String(last.content || '') }];
        const msgContent = Array.isArray(msg.content) ? msg.content : [{ type: 'text', text: String(msg.content || '') }];
        last.content = [...lastContent, ...msgContent];
      } else {
        merged.push({ ...msg });
      }
    }

    // Recorded tool loads become tool_reference blocks when this request can
    // expand them, and are stripped otherwise. Never reaches the wire as-is.
    const rendered = renderAnthropicToolLoads(merged, this.deferredToolStyle() ? availableToolNames : null);
    return BaseAdapter._foldTextAfterToolResults(rendered);
  }

  /**
   * Anthropic's hard context rejection. Distinct from other 400s: the request
   * is structurally valid, it is simply bigger than the window, so the ONLY
   * correct recovery is sending less — never a blind retry.
   */
  _isPromptTooLongError(error) {
    return error?.status === 400 && /prompt is too long/i.test(error?.message || '');
  }

  /**
   * Drop the oldest message units until enough is gone to clear the wall.
   *
   * The 400 message tells us exactly how far over we are ("N tokens > M
   * maximum"), so the drop target is derived from the provider's own count,
   * not the estimator that just missed. Chars are converted at a deliberately
   * conservative 3.0 chars/token: denser content drops MORE than the target,
   * and if it still misses, the next 400 recomputes from its own numbers.
   *
   * Pairing-safe: after removing a leading message, any now-leading user
   * messages carrying tool_result blocks are swept too, so no tool_result
   * ever arrives without its tool_use ("unexpected tool_use_id" 400).
   * Returns a NEW array — the caller's canonical history (persisted to
   * conversation_logs by the orchestrator) is never mutated.
   */
  _shrinkForPromptTooLong(messagesArr, error) {
    const m = /prompt is too long:\s*(\d+)\s*tokens\s*>\s*(\d+)\s*maximum/i.exec(error?.message || '');
    const realTokens = m ? parseInt(m[1], 10) : null;
    const maxTokens = m ? parseInt(m[2], 10) : null;
    const overshoot = realTokens && maxTokens ? realTokens - maxTokens : null;
    const targetDropTokens = overshoot
      ? Math.ceil(overshoot * 1.25) + 2000
      : Math.ceil(((maxTokens || 200000)) * 0.15);
    const targetDropChars = targetDropTokens * 3.0;

    const kept = [...messagesArr];
    const isSystem = (msg) => msg?.role === 'system';
    const hasToolResult = (msg) =>
      Array.isArray(msg?.content) && msg.content.some((b) => b?.type === 'tool_result');
    const sizeOf = (msg) => {
      try { return JSON.stringify(msg).length; } catch { return 0; }
    };
    const nonSystemCount = () => kept.filter((msg) => !isSystem(msg)).length;
    const firstNonSystemIdx = () => kept.findIndex((msg) => !isSystem(msg));

    let droppedChars = 0;
    let dropped = 0;
    // Always keep the last 2 non-system messages — the live exchange.
    while (droppedChars < targetDropChars && nonSystemCount() > 2) {
      const idx = firstNonSystemIdx();
      if (idx === -1) break;
      droppedChars += sizeOf(kept[idx]);
      kept.splice(idx, 1);
      dropped++;
      // Sweep orphaned tool_results now at the front.
      let next = firstNonSystemIdx();
      while (next !== -1 && hasToolResult(kept[next]) && nonSystemCount() > 2) {
        droppedChars += sizeOf(kept[next]);
        kept.splice(next, 1);
        dropped++;
        next = firstNonSystemIdx();
      }
    }
    // The keep-last-2 floor can stop the loop with a tool_result stranded at
    // the front (its tool_use was in the dropped region). An orphaned
    // tool_result guarantees another 400, so validity beats the floor here:
    // sweep leading tool_results as long as one non-system message survives.
    let front = firstNonSystemIdx();
    while (front !== -1 && hasToolResult(kept[front]) && nonSystemCount() > 1) {
      droppedChars += sizeOf(kept[front]);
      kept.splice(front, 1);
      dropped++;
      front = firstNonSystemIdx();
    }
    return { messages: kept, dropped, droppedChars, overshoot };
  }

  formatToolResults(toolExecutionResults) {
    const toolResultBlocks = toolExecutionResults.map((result) => ({
      type: 'tool_result',
      tool_use_id: result.tool_call_id,
      content: result.content,
      // A discover_tools load, rendered per request by _normalizeHistoryMessages.
      ...(result[TOOL_LOAD_FIELD] ? { [TOOL_LOAD_FIELD]: result[TOOL_LOAD_FIELD] } : {}),
      // Anthropic can also handle an error state
      // is_error: result.is_error || false
    }));

    // Anthropic expects tool results to be sent in a 'user' role message.
    return [
      {
        role: 'user',
        content: toolResultBlocks,
      },
    ];
  }
}

export function attachAnthropicHelpers(TargetClass) {
  for (const name of Object.getOwnPropertyNames(AnthropicHelpers.prototype)) {
    if (name === 'constructor') continue;
    TargetClass.prototype[name] = AnthropicHelpers.prototype[name];
  }
}
