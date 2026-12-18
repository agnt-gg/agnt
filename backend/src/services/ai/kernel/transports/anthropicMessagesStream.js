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


export function injectAnthropicVisionImages(messages, context, model) {
  let currentMessages = messages;
    // Handle vision images - inject into the last user message if model supports vision
    if (context.imageData && context.imageData.length > 0) {
      const provider = context.provider || 'anthropic';

      // Check if this model supports vision (uses metadata variant fallback so
      // claude-code routing through Anthropic adapter resolves to anthropic metadata).
      const supportsVision = ProviderRegistry.supportsVision(provider, model);

      if (supportsVision) {
        currentMessages = JSON.parse(JSON.stringify(messages)); // Deep clone

        // Inject into the last user message that is NOT a tool_result carrier.
        // Overwriting a tool_result-carrying user message orphans the preceding
        // assistant tool_use blocks and causes Anthropic 400 errors
        // ("tool_use ids were found without tool_result blocks immediately after").
        const targetIdx = findLastInjectableUserIndex(currentMessages);
        if (targetIdx !== -1) {
          const originalContent = currentMessages[targetIdx].content;
          const contentBlocks = [
            {
              type: 'text',
              text: typeof originalContent === 'string' ? originalContent : JSON.stringify(originalContent),
            },
          ];
          // Anthropic hard limits: 5 MB per image (base64-decoded), JPEG/PNG/GIF/WebP only.
          // Skip-and-narrate so the model can apologize accurately instead of 400-ing.
          // https://platform.claude.com/docs/en/build-with-claude/vision
          const ANTHROPIC_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
          const ANTHROPIC_SUPPORTED_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
          const skipNotes = [];
          let injectedCount = 0;
          context.imageData.forEach((img) => {
            const name = img.filename || 'image';
            if (img.unsupported || !ANTHROPIC_SUPPORTED_TYPES.has(img.type)) {
              skipNotes.push(`[Image "${name}" (${img.type}) was not sent: Claude only accepts JPEG/PNG/GIF/WebP.]`);
              return;
            }
            // base64 length * 3/4 ≈ decoded byte count (close enough; padding noise is < 3 bytes)
            const decodedBytes = Math.floor((img.data?.length || 0) * 3 / 4);
            if (decodedBytes > ANTHROPIC_MAX_IMAGE_BYTES) {
              const mb = (decodedBytes / 1024 / 1024).toFixed(2);
              skipNotes.push(`[Image "${name}" was not sent: ${mb} MB exceeds Claude's 5 MB per-image limit. Please resize it under 5 MB.]`);
              return;
            }
            contentBlocks.push({
              type: 'image',
              source: {
                type: 'base64',
                media_type: img.type,
                data: img.data,
              },
            });
            injectedCount++;
          });
          if (skipNotes.length > 0) {
            // Surface skip reasons inline so the model can explain them to the user.
            contentBlocks[0].text = `${contentBlocks[0].text}\n\n${skipNotes.join('\n')}`;
            console.warn(`[Anthropic Vision] Skipped ${skipNotes.length} image(s); see notes appended to user message.`);
          }
          currentMessages[targetIdx].content = contentBlocks;
          console.log(`[Anthropic Vision] Added ${injectedCount}/${context.imageData.length} image(s) to user message at index ${targetIdx}`);
        } else {
          console.warn('[Anthropic Vision] No injectable user message found (all user messages carry tool_result blocks); skipping image injection to avoid orphaning tool_use IDs.');
        }
      } else {
        console.warn(`[Vision Check] Model '${model}' does not support vision. Images will be ignored.`);
        console.warn(`[Vision Check] Supported vision models for ${provider}: ${ProviderRegistry.getVisionModels(provider).join(', ')}`);
        console.warn(`[Vision Check] Consider using the 'analyze_image' tool or switching to a vision-capable model.`);
      }
    }

    currentMessages = appendComputerImages(currentMessages, context.computerImages, 'anthropic', ProviderRegistry.supportsVision(context.provider || 'anthropic', model));

    // Labeled so the in-catch `continue streamingAttemptLoop` below skips the
    // inner pause_turn-resume `while` and restarts the whole attempt cleanly.
  return currentMessages;
}

export function buildAnthropicStreamRequestParams(adapter, currentMessages, tools, context, { nonStream = false } = {}) {
        const systemPrompt = currentMessages.find((m) => m.role === 'system')?.content || '';

        // Normalize OpenAI-format history messages (role:"tool", tool_calls) to Anthropic format
        const normalizedMessages = adapter._normalizeHistoryMessages(
          currentMessages.filter((m) => m.role !== 'system'),
          new Set((tools || []).map((t) => t.function?.name).filter(Boolean)),
        );

        // CRITICAL: Clean up any _inputJsonString fields from message history before sending to Anthropic
        // This can happen if messages are reused across retries or if deletion failed
        const conversationMessages = normalizedMessages.map((msg) => {
          if (msg.role === 'assistant' && Array.isArray(msg.content)) {
            return {
              ...msg,
              content: msg.content.map((block) => {
                // CRITICAL: Always create new block objects to prevent reference leaks
                if (block.type === 'tool_use') {
                  // Remove _inputJsonString if it exists
                  const { _inputJsonString, ...cleanBlock } = block;
                  if (_inputJsonString) {
                    console.warn(`[Anthropic] Cleaned _inputJsonString from tool_use block in message history (tool: ${block.name})`);
                  }
                  return cleanBlock;
                }
                // For non-tool_use blocks, create a shallow copy to prevent mutations
                return { ...block };
              }),
            };
          }
          // For non-assistant messages, create a shallow copy to prevent reference issues
          return { ...msg, content: Array.isArray(msg.content) ? [...msg.content] : msg.content };
        });

        // Defensive check: Verify no _inputJsonString fields remain
        for (let i = 0; i < conversationMessages.length; i++) {
          const msg = conversationMessages[i];
          if (msg.role === 'assistant' && Array.isArray(msg.content)) {
            for (let j = 0; j < msg.content.length; j++) {
              const block = msg.content[j];
              if (block.type === 'tool_use' && '_inputJsonString' in block) {
                console.error(`[Anthropic] ERROR: _inputJsonString still present in messages.${i}.content.${j} after cleanup!`);
                console.error(`[Anthropic] Block:`, JSON.stringify(block, null, 2));
                // Force delete it
                delete block._inputJsonString;
              }
            }
          }
        }

        // PRD-083 §7a: Pre-slim oversized tool_result content for Fable/Mythos
        // before sending. The universal orchestrator-level compactor misses
        // results that are under its 50k char threshold but, because of
        // Fable's 30%-larger tokenizer, still land at ~10k+ tokens — the
        // size at which Fable returns an empty 2-token response. Idempotent
        // across pause_turn resumes and retries (the stub is ≤2000 chars,
        // so a slimmed block is never re-slimmed).
        let fableSlimSummary = { slimmedCount: 0, originalBytes: 0, slimmedBytes: 0 };
        if (isFableOrMythosModel(adapter.model)) {
          fableSlimSummary = slimLargeToolResultsForFableMythos(conversationMessages);
          if (fableSlimSummary.slimmedCount > 0) {
            console.warn(
              `[Anthropic] Fable/Mythos tool_result slim — ${fableSlimSummary.slimmedCount} block(s), ` +
              `${fableSlimSummary.originalBytes} → ${fableSlimSummary.slimmedBytes} chars (PRD-083 §7a)`,
            );
          }
        }

        // PRD-083 §6: Pre-call diagnostic — log the input shape that the
        // post-call empty-response detector pairs against. With both lines
        // we can identify the trigger from one repro.
        logAnthropicPreCall(adapter.model, adapter.provider, conversationMessages, fableSlimSummary);

        // Build system parameter with cache_control for prompt caching.
        // Anthropic allows max 4 cache_control breakpoints total across
        // system + tools + messages. Budget them carefully.
        // One-shot calls (suggestion, title, single-shot eval/workflow) set
        // cacheMode: 'none' because no follow-up turn will ever read the cache
        // write back, avoiding the 1.25x-2.0x cache-write surcharge.
        const cacheDisabled = context?.cacheMode === 'none' || adapter.options?.cacheMode === 'none';
        let systemParam;
        let usedBreakpoints = 0;
        if (adapter.provider === 'claude-code') {
          // claude-code: signing block + identity + system prompt
          // The signing block goes FIRST — the custom fetch in LlmService
          // computes the hash over the serialized body and applies it before
          // the request is sent.
          const firstUserMsg = extractFirstUserMessage(conversationMessages);
          const signingBlock = buildSigningBlock(firstUserMsg);
          const systemBlocks = [
            signingBlock,
            { type: 'text', text: "You are Claude Code, Anthropic's official CLI for Claude." },
          ];
          if (systemPrompt) {
            systemBlocks.push({
              type: 'text',
              text: typeof systemPrompt === 'string' ? systemPrompt : JSON.stringify(systemPrompt),
              ...(cacheDisabled ? {} : { cache_control: { type: 'ephemeral', ttl: '1h' } }),
            });
          } else if (!cacheDisabled) {
            systemBlocks[1].cache_control = { type: 'ephemeral', ttl: '1h' };
          }
          systemParam = systemBlocks;
          usedBreakpoints = cacheDisabled ? 0 : 1;
        } else {
          systemParam = [
            {
              type: 'text',
              text: typeof systemPrompt === 'string' ? systemPrompt : JSON.stringify(systemPrompt),
              ...(cacheDisabled ? {} : { cache_control: { type: 'ephemeral', ttl: '1h' } }),
            },
          ];
          usedBreakpoints = cacheDisabled ? 0 : 1;
        }

        // Breakpoint on last tool — 1h because the tools array grows
        // monotonically within a conversation (additive-only in chatConfigs).
        const anthropicTools = adapter._transformToolsToAnthropic(tools);
        if (!cacheDisabled && adapter._markToolCacheBreakpoint(anthropicTools)) usedBreakpoints++;

        // Remaining breakpoints for rolling messages (max 4 total).
        // _applyRollingCacheBreakpoints handles the hybrid 1h-prefix + 5m-latest split.
        if (cacheDisabled) {
          adapter._stripCacheMarkers(conversationMessages);
        } else {
          const messageBreakpoints = Math.max(0, 4 - usedBreakpoints);
          adapter._applyRollingCacheBreakpoints(conversationMessages, messageBreakpoints);
        }

        const abortSignal = context.abortSignal;
        const requestParams = nonStream
          ? {
              model: adapter.model,
              messages: conversationMessages,
              tools: anthropicTools,
              max_tokens: adapter._getMaxTokensForModel(),
              ...(systemParam ? { system: systemParam } : {}),
            }
          : {
              model: adapter.model,
              system: systemParam,
              messages: conversationMessages,
              tools: anthropicTools,
              max_tokens: adapter._getMaxTokensForModel(), // Model-specific max tokens
            };

        const reasoningConfig = buildAnthropicReasoningConfig(adapter.model, adapter.reasoningValue);
        if (reasoningConfig?.thinking) {
          requestParams.thinking = reasoningConfig.thinking;
        }
        if (reasoningConfig?.outputConfig) {
          requestParams.output_config = reasoningConfig.outputConfig;
        }

  return { conversationMessages, anthropicTools, abortSignal, requestParams };
}

export async function finalizeAnthropicStreamAttempt(adapter, state) {
  let {
    contentBlocks, truncatedToolCalls, accumulatedContent, accumulatedToolCalls,
    anthropicStopReason, anthropicStopDetails, anthropicUsage, resumeCount, MAX_PAUSE_TURN_RESUMES,
    attempt, fallbackAttempted, currentMessages, REFUSAL_FALLBACK_MODEL, onChunk,
  } = state;

        // ---- Truncated tool-call gate -----------------------------------
        //
        // Two ways a tool call can fail to survive the stream:
        //
        //   1. `content_block_stop` arrived but the accumulated argument JSON
        //      was incomplete (recorded above in `truncatedToolCalls`).
        //   2. `content_block_stop` never arrived at all — the block is still
        //      holding `_inputJsonString`. Previously these vanished in
        //      silence: the model believed it had called a tool, the
        //      orchestrator saw zero tool calls, and the turn simply stopped.
        //
        // Both are transient generation failures, and both are retryable. The
        // OpenAI-like adapter already retries its equivalent case; Anthropic
        // did not. Retrying costs one request and usually succeeds — in
        // production the model spontaneously reissued these calls ~20s later
        // and they went through.
        for (const block of contentBlocks) {
          if (block && block.type === 'tool_use' && block._inputJsonString !== undefined) {
            const raw = block._inputJsonString;
            delete block._inputJsonString;
            console.error(
              `[Anthropic] UNCLOSED tool call "${block.name}" — stream ended without content_block_stop ` +
              `(${raw.length} chars of arguments received, stop_reason=${anthropicStopReason || 'null'})`,
            );
            truncatedToolCalls.push({
              toolCall: { id: block.id, type: 'function', function: { name: block.name, arguments: raw } },
              issues: [
                `Tool call was never closed by the provider (stop_reason=${anthropicStopReason || 'null'}); ` +
                `${raw.length} chars of argument JSON received.`,
              ],
              unclosed: true,
            });
          }
        }

        if (truncatedToolCalls.length > 0 && attempt < adapter.maxRetries) {
          console.warn(
            `[Anthropic] ${truncatedToolCalls.length} truncated tool call(s) ` +
            `(stop_reason=${anthropicStopReason || 'null'}) — retrying ` +
            `(attempt ${attempt + 1}/${adapter.maxRetries + 1})`,
          );
          await adapter.sleep(adapter.calculateDelay(attempt));
          return { action: 'continue', attempt, fallbackAttempted, currentMessages };
        }

        if (truncatedToolCalls.length > 0) {
          console.error(
            `[Anthropic] ${truncatedToolCalls.length} tool call(s) still truncated after ` +
            `${adapter.maxRetries + 1} attempts — surfacing to the orchestrator as invalid ` +
            `rather than executing them with empty arguments`,
          );
        }

        // Log successful retry if this wasn't the first attempt
        if (attempt > 0) {
          console.log(`Anthropic streaming call succeeded on attempt ${attempt + 1}/${adapter.maxRetries + 1}`);
        }

        // CRITICAL: Final cleanup of _inputJsonString from all contentBlocks before returning
        // This ensures no _inputJsonString fields make it into the conversation history
        // Drop tool_use blocks whose arguments were truncated. Leaving one in
        // the assistant message would create an orphan: a `tool_use` with no
        // matching `tool_result` on the next turn, which Anthropic rejects
        // outright ("unexpected tool_use_id"). `.filter(Boolean)` also closes
        // the sparse-array holes left by indexed block assignment, which would
        // otherwise serialize as `null` content entries.
        const truncatedToolUseIds = new Set(truncatedToolCalls.map((t) => t.toolCall.id));
        const cleanedContentBlocks = contentBlocks
          .filter((block) => Boolean(block) && !(block.type === 'tool_use' && truncatedToolUseIds.has(block.id)))
          .map((block) => {
          // CRITICAL: Always create new block objects to prevent _inputJsonString from leaking
          if (block.type === 'tool_use') {
            // Remove _inputJsonString if it exists (it shouldn't at this point, but be defensive)
            const { _inputJsonString, ...cleanBlock } = block;
            return cleanBlock;
          }
          // For non-tool_use blocks, create a shallow copy
          return { ...block };
        });

        // Construct response message in Anthropic format
        // CLASS INVARIANT: a tool call the model cannot be SHOWN to have
        // made must never be executed.
        //
        // `cleanedContentBlocks` above removes the tool_use block of any
        // call judged unusable. If the matching entry survived in
        // `accumulatedToolCalls`, the two halves of this return value
        // contradict each other - and the orchestrator believes the
        // toolCalls half. It executes the tool and appends a tool_result
        // whose tool_use is absent from the assistant message. The outbound
        // sanitizer strips that orphan, the carrier user message empties
        // out, and the request ends on an assistant turn: a hard 400 on
        // prefill-less models (opus 5) and a SILENT loss of the tool result
        // on every other one.
        //
        // Reconciling here makes that desync unrepresentable, whatever
        // future path removes a block.
        accumulatedToolCalls = BaseAdapter._reconcileToolCallsWithContent(
          accumulatedToolCalls,
          cleanedContentBlocks,
          'anthropic',
        );

        const responseMessage = {
          role: 'assistant',
          content: cleanedContentBlocks.length > 0 ? cleanedContentBlocks : [{ type: 'text', text: accumulatedContent }],
        };

        const { message: normalizedMessage, wasEmpty } = BaseAdapter._normalizeAssistantResponse(responseMessage);
        // PRD-083 §7d (extended): Anthropic can set `stop_reason: refusal`
        // WITHOUT emitting a refusal content block — the only signal is the
        // stop_reason. When that happens our empty-response handler kicks in,
        // but the user sees the generic "API Error" string which is wrong:
        // the model didn't error, it refused. Detect the refusal stop_reason
        // and surface a clear message so the user understands what happened
        // and what to do about it.
        const wasRefusal = anthropicStopReason === 'refusal';
        if (wasEmpty) {
          console.warn('[Anthropic Stream] Provider returned empty response (no content, no tool calls) — padded for history safety');
          // Phase 1 diagnostic — PRD-082. On empty responses, log the data we
          // need to disambiguate root cause without restarting the chat:
          //   stop_reason         — end_turn vs pause_turn vs refusal vs max_tokens
          //   block tally         — was the response all thinking? truly nothing?
          //   thinkingSigLen      — did we capture a full signature?
          //   resumeCount         — did we already exhaust pause_turn resumes?
          const blockSummary = contentBlocks.reduce((acc, b) => {
            if (!b) return acc;
            acc[b.type] = (acc[b.type] || 0) + 1;
            return acc;
          }, {});
          const thinkingBlock = contentBlocks.find((b) => b?.type === 'thinking');
          console.warn(
            `[Anthropic Stream] Empty response detail — model=${adapter.model} ` +
            `provider=${adapter.provider} ` +
            `stop_reason=${anthropicStopReason || 'null'} ` +
            `stop_details=${anthropicStopDetails ? JSON.stringify(anthropicStopDetails) : 'null'} ` +
            `blocks=${JSON.stringify(blockSummary)} ` +
            `thinkingSigLen=${(thinkingBlock?.signature || '').length} ` +
            `output_tokens=${anthropicUsage.output_tokens || 0} ` +
            `resumeCount=${resumeCount}/${MAX_PAUSE_TURN_RESUMES}`,
          );
        }

        // If the model refused (with or without explicit content), inject a
        // user-facing message so the chat bubble shows real text instead of
        // the generic "API Error: Provider returned empty response".
        //
        // Per Anthropic docs: refusals on Fable 5 / Mythos 5 are not errors —
        // they're successful HTTP 200 responses where the pre-output safety
        // classifier declined the turn. stop_details carries the classifier
        // category (cyber/bio/frontier_llm/reasoning_extraction) and a
        // human-readable explanation when Anthropic categorized the refusal.
        // Both fields can legitimately be null. Pre-output refusals are not
        // billed; mid-stream refusals bill only what was emitted before the
        // refusal block.
        //
        // CRITICAL: stream via onChunk(type: 'content') so the message goes
        // through the SAME SSE/socket path the model's normal text would
        // have used — landing in APPEND_MESSAGE_CONTENT during the live
        // stream, before message_end fires. The `recoveredFromError` /
        // post-stream content_delta path was racing badly with message_end
        // in some chat types (orchestrator chat) and never reaching the
        // bubble. Routing through onChunk avoids that race entirely.
        //
        // We don't set recoveredFromError on the return: from the
        // orchestrator's point of view this is now a normal successful
        // response whose text happens to be a refusal explanation.
        //
        // Recommended next step per Anthropic: on stop_reason:refusal, fall
        // back to a different model (e.g. Opus 5.5) with thinking blocks
        // stripped from the history — never retry the same model. Left as
        // a follow-up.
        if (wasRefusal) {
          const category = anthropicStopDetails?.category;
          const explanation = anthropicStopDetails?.explanation;

          // One-shot operational log so refusals show up as their own metric
          // rather than getting buried in the empty-response detail line.
          console.warn(
            `[Anthropic Refusal] model=${adapter.model} provider=${adapter.provider} ` +
            `category=${category || 'null'} ` +
            `explanation=${explanation ? JSON.stringify(explanation) : 'null'} ` +
            `output_tokens=${anthropicUsage.output_tokens || 0}`,
          );

          // Auto-fallback to Opus 5.5 on Fable/Mythos refusal. Per Anthropic
          // docs: "Re-sending a refused request to the same model usually
          // earns another refusal" — fall back to a different model with
          // thinking blocks stripped from history first. One-shot per call
          // (fallbackAttempted gates re-entry) — if Opus also refuses, fall
          // through to the user-facing refusal message below.
          const canFallback =
            isFableOrMythosModel(adapter.model) &&
            !fallbackAttempted &&
            adapter.model.toLowerCase() !== REFUSAL_FALLBACK_MODEL.toLowerCase();
          if (canFallback) {
            fallbackAttempted = true;
            const originalModel = adapter.model;
            console.warn(
              `[Anthropic Fallback] ${originalModel} refused (category=${category || 'null'}) — ` +
              `retrying same request on ${REFUSAL_FALLBACK_MODEL} with thinking blocks stripped`,
            );
            // Strip thinking blocks (carries cryptographic signatures only
            // valid on the original model). Mutates `currentMessages` so
            // the next streamingAttemptLoop iteration rebuilds the request
            // with the cleaned history.
            currentMessages = stripThinkingBlocksFromHistory(currentMessages);
            adapter.model = REFUSAL_FALLBACK_MODEL;
            // Tell the user what's happening so the bubble shows progress
            // rather than going silent during the second roundtrip.
            if (onChunk) {
              const notice =
                `⚠️ ${originalModel} declined this turn` +
                `${category ? ` (${category})` : ''}. ` +
                `Falling back to ${REFUSAL_FALLBACK_MODEL}…\n\n`;
              onChunk({ type: 'content', delta: notice, accumulated: notice });
            }
            // Don't burn a retry slot — the for loop will increment attempt
            // back to where it was. Restart the attempt with the new model.
            return { action: 'continue', attempt: attempt - 1, fallbackAttempted, currentMessages };
          }

          // No fallback available (already attempted, or model isn't Fable/Mythos,
          // or model IS the fallback model). Surface the refusal to the user.
          const categoryLabel = category ? ` (${category})` : '';
          const explanationLine = explanation
            ? `\n\n**Anthropic's explanation:** ${explanation}`
            : '';
          const fallbackNote = fallbackAttempted
            ? `\n\nFallback to ${REFUSAL_FALLBACK_MODEL} also refused.`
            : '';
          const refusalText =
            `⚠️ The model declined to respond to that turn` +
            `${categoryLabel}. This is a model-side safety classifier decision, ` +
            `not an API error.${explanationLine}${fallbackNote}\n\n` +
            `Re-sending the same prompt to the same model will almost always earn ` +
            `another refusal. Try: switching to a different model, switching ` +
            `to the Anthropic provider (not Claude Code), or rephrasing the request.`;
          // accumulatedContent may already hold partial text the model
          // emitted before refusing — preserve it and append the refusal
          // explanation as a clearly-separated suffix.
          const prefix = accumulatedContent ? `${accumulatedContent}\n\n` : '';
          const streamDelta = `${prefix ? '\n\n' : ''}${refusalText}`;
          if (onChunk) {
            onChunk({
              type: 'content',
              delta: streamDelta,
              accumulated: `${prefix}${refusalText}`,
            });
          }
          const refusalMessage = {
            role: 'assistant',
            content: [{ type: 'text', text: `${prefix}${refusalText}` }],
          };
          // CRITICAL: must return toolCalls: [] on refusal. If Fable started
          // emitting a tool_use block before refusing, accumulatedToolCalls
          // would carry that tool_use's id. But the assistant message we're
          // returning is plain refusal text — there is no matching tool_use
          // in its content. Returning the tool calls anyway would cause the
          // orchestrator to execute the tool and append a tool_result whose
          // tool_use_id has no matching tool_use in the preceding assistant
          // message — Anthropic 400 ("unexpected tool_use_id found in
          // tool_result blocks") on the next call. Drop them entirely.
          return { action: 'return', value: {
            responseMessage: refusalMessage,
            toolCalls: [],
            usage: anthropicUsage.input_tokens || anthropicUsage.output_tokens ? anthropicUsage : undefined,
          } };
        }

        return { action: 'return', value: {
          responseMessage: normalizedMessage,
          toolCalls: accumulatedToolCalls,
          // Surfacing this field is what activates the orchestrator's existing
          // validation-feedback recovery pipeline (OrchestratorService ~1786).
          // That pipeline was written generically but only ever received data
          // from OpenAiLikeAdapter, so for Anthropic it was dead code.
          invalidToolCalls: truncatedToolCalls.length > 0 ? truncatedToolCalls : undefined,
          usage: anthropicUsage.input_tokens || anthropicUsage.output_tokens ? anthropicUsage : undefined,
          ...(wasEmpty ? { recoveredFromError: true, recoveredError: 'Provider returned empty response' } : {}),
        } };
}
