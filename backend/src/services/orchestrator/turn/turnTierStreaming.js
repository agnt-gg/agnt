import { accountModelPair } from '../../ai/accountModel.js';
import { emitDomainEvent, registerPort } from '../../../utils/runtimePorts.js';
import { createChatTransport } from '../chatTransport.js';
import { fromAgntGatewayUsage } from '../agntGatewayUsage.js';
import { admitConversationWork } from '../conversationWorkRegistry.js';
import { capToolResult, toolResultCapFor } from '../toolResultCap.js';
import { ageToolResults } from '../toolResultAging.js';
import { userMessageText } from '../taskMemory.js';
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { executeTool } from '../tools.js';
import ConversationLogModel from '../../../models/ConversationLogModel.js';
import AgentExecutionModel from '../../../models/AgentExecutionModel.js';
import { createLlmClient } from '../../ai/LlmService.js';
import { createLlmAdapter, requiresResponsesApi } from '../llmAdapters.js';
import { buildProviderChain, runWithFallback, createCustomProviderIdResolver } from '../ProviderFallback.js';
import { resolveRoutingMode, parseRoutingPolicy } from '../routingMode.js';
import { buildRoutedChain } from '../DynamicRouter.js';
import { composeChain } from '../chainComposer.js';
import { scheduleAutoTitle } from '../conversationTitler.js';
import { generateSuggestions, fallbackSuggestions } from '../suggestions.js';
import { providerHealth } from '../../ai/providerHealth.js';
import { unansweredReason, isDeliberateStop } from '../../ai/runOutcome.js';
import CustomOpenAIProviderService from '../../ai/CustomOpenAIProviderService.js';
import { computeCacheSavings } from '../../../utils/cacheSavings.js';
import { recordLlmCall } from '../../execution/LedgerRecorder.js';
import { updateEstimateCalibration, computeResidualDrift } from '../../../utils/contextManager.js';
import { isSubscriptionProvider, providerSupportsTools } from '../../ai/providerConfigs.js';
import { manageContext, getContextBudget, estimateToolTokens, estimateTokens } from '../../../utils/contextManager.js';
import { isLocalProvider, getLocalToolBudget, assertLocalInstructionsPreserved } from '../../localModels/inference.js';
import { capToolsToBudget, computeToolBudget, getToolCountLimit } from '../toolSelector.js';
import { buildContextManifest, TOKEN_UNIT_RAW } from '../contextManifest.js';
import { createCacheRoundTracker, buildCacheTelemetry } from '../cacheRoundTracker.js';
import {
  chooseToolLoadingMode, buildDeferredCatalog, prepareTierRequest, attachToolLoad, TOOL_LOAD_FIELD,
} from '../deferredTools.js';
import { buildEconomics } from '../../../utils/contextEconomics.js';
import { promptCacheTtlMs, promptCacheBestEffort } from '../../../utils/promptCacheTtl.js';
import { readOpenAiShapedCacheUsage } from '../../../utils/usageCacheFields.js';
import {
  getCalibration,
  recordCalibration,
  loadCalibrations,
} from '../calibrationStore.js';
import { detectChatType, getChatConfig } from '../chatConfigs.js';
import { stripProviderIncompatibleTools } from '../providerToolCompat.js';
import { pickPageContext } from '../pageContext.js';
import { markTurnContent } from '../turnRegister.js';
import { turnContextBlocks, carriedHistory, prependTurnContext, reassertTurnContext } from '../turnContext.js';
import { buildPageContextBlock } from '../system-prompts/buildUnifiedPrompt.js';
import { findBlockingMissingParams, formatMissingParamsError } from '../toolArgGuard.js';
import {
  foldBlocksIntoLastToolResult,
  USER_STEER_HEADER,
  isNonTerminalStatus,
  continuationGuardsApply,
  CONTINUATION_NUDGE_TEXT,
  MAX_CONTINUATION_NUDGES,
} from '../turnContinuity.js';
import log from '../../../utils/logger.js';
import OpenAI from 'openai';
import AuthManager from '../../auth/AuthManager.js';
import StreamEngine from '../../../stream/StreamEngine.js';
import db from '../../../models/database/index.js';
import { getRawTextFromPDFBuffer, getRawTextFromDocxBuffer } from '../../../stream/utils.js';
import { broadcastToUser, RealtimeEvents } from '../../../utils/realtimeSync.js';
import { startRun, publish as publishToRun, endRun, normalizeClientMessageId } from '../activeRuns.js';
import { resolveRuntimeOptions, createLineFramer, MINIMAL_STREAM_EVENTS } from '../runtimeOptions.js';
import { createOpenToolCallLedger, wrapSendEventWithLedger } from '../openToolCalls.js';
import { mapOrderedComputerCalls } from '../../computerUse/operationQueue.js';
import { captureComputerImages } from '../../computerUse/observationImages.js';
import { createEagerToolRuns } from '../eagerToolRuns.js';
import { persistTurnTranscript } from '../persistTurnTranscript.js';
import { isGlobalFrontendEvent } from '../globalFrontendEvents.js';
import * as ProviderRegistry from '../../ai/ProviderRegistry.js';
import asyncToolQueue from '../../AsyncToolQueue.js';
import conversationManager from '../../ConversationManager.js';
import { loadConversationState, saveConversationState, serializeConversationState, reviveConversationState, loadStoredTranscript } from '../conversationStateStore.js';
import { rehydrateHistory, canRehydrateFor } from '../historyRehydration.js';
import autonomousMessageService from '../../AutonomousMessageService.js';
import { shouldTriggerAutonomousFollowup } from '../autonomousFollowupConfig.js';
import UserModel from '../../../models/UserModel.js';
import AgentModel from '../../../models/AgentModel.js';
import ConversationSettingsModel from '../../../models/ConversationSettingsModel.js';
import { resolveTurnProvider } from '../resolveTurnProvider.js';
import SkillModel from '../../../models/SkillModel.js';
import { buildSkillsContext } from '../../SkillService.js';
import { createSession as createUnfirehoseSession, wrapSendEvent as wrapUnfirehoseSendEvent, isEnabled as isUnfirehoseEnabled, deriveProjectSlug as deriveUnfirehoseProjectSlug } from '../../unfirehose/UnfirehoseLogger.js';
import { saveBase64Image } from '../../ImageStorage.js';
import { rememberDataRef } from '../dataRefStore.js';
import pathManager from '../../../utils/PathManager.js';
import {
  sanitizeOrphanToolCalls,
  sanitizeUnexpectedToolResults,
  sanitizeEmptyAssistantMessages,
  safePushAssistantMessage,
  extractDisplayText,
  scrubEmptyPlaceholder,
} from '../messageSanitizers.js';



import { __failoverMemory, pendingSteers, stashSteer, drainSteer, clearSteer, applySteerAsUserTurn, openSteerContinuation, extractAndReplaceImages, sanitizeMessageHistory, generateDataSummary, offloadLargeData, compactMessageHistory, resolveUploadsDir, sanitizeFilename, detectImageMediaType, processUploadedFiles } from './turnSteerAndMedia.js';

export async function runTurnTierStreaming(turn) {
  const { userId, authToken, chatType, runtime, reasoningEnabled, reasoningValue, providerChain, streamAbortController, conversationId, sendEvent, allToolCallsForLogging, conversationContext, cacheRounds, agentExecutionPromise, primaryTierInitError, contextResult, __manifestTokens, accumulateUsage, announceToolCallChunk, imageData, toolSchemas, modelSupportsVision, requestHasPin, __routing, __dynamicRouting, workspaceHasAiOverride } = turn;
const onStreamChunk = (chunk) => {
        // Handle streaming chunks
        if (chunk.type === 'content') {
          sendEvent('content_delta', {
            assistantMessageId: turn.assistantMessageId,
            delta: chunk.delta,
            accumulated: chunk.accumulated,
          });
        } else if (chunk.type === 'reasoning') {
          sendEvent('reasoning_delta', {
            assistantMessageId: turn.assistantMessageId,
            delta: chunk.delta,
            accumulated: chunk.accumulated,
          });
        } else {
          announceToolCallChunk(chunk);
        }
    };

    // Every streaming LLM call in this turn (round 0, validation retry, tool
    // loop, empty-response follow-up) goes through the same failover chain.
    // A mid-turn 529 used to skip the chain: adapters exhausted retries, returned
    // recoveredFromError, and the tool loop streamed the error card. Each tier
    // rebuilds client+adapter; on failover we re-point the OUTER client/adapter/
    // normalizedProvider/model so later rounds stay on the tier that worked.
    const runTierStream = async (tier, messages, tools, onChunk) => {
      if (tier.primary && !turn.adapter) {
        // The primary client could not be built (see primaryTierInitError
        // above). Throwing HERE — inside runWithFallback — is what turns a
        // missing credential into a normal failover instead of a silently
        // empty "completed" turn.
        throw primaryTierInitError
          || new Error(`Could not initialise provider ${turn.normalizedProvider}`);
      }
      if (!tier.primary) {
        // Rebuild client+adapter for the fallback tier.
        turn.normalizedProvider = String(tier.provider).toLowerCase();
        // Resolve the tier's model. buildProviderChain already fills tier.model
        // with the provider's default when none was configured, so a null here
        // means "provider default" — do NOT carry the PRIMARY provider's model
        // across to a different provider (it would be an invalid model id).
        turn.model = tier.model || (await import('../../ai/ProviderRegistry.js')).getTextModels(turn.normalizedProvider)?.[0] || tier.model;
        turn.client = await createLlmClient(turn.normalizedProvider, userId, { conversationId, authToken });
        turn.adapter = await createLlmAdapter(turn.normalizedProvider, turn.client, turn.model, { reasoningEnabled, reasoningValue, conversationId });
        conversationContext.llmClient = turn.client;
        // Keep the shared conversation context in sync so tools that resolve
        // provider/model from context (analyze_image, custom tool execution,
        // etc.) use the tier that actually served the turn — not the primary.
        conversationContext.provider = turn.normalizedProvider;
        conversationContext.normalizedProvider = turn.normalizedProvider;
        conversationContext.model = turn.model;
        if (turn.normalizedProvider === 'openai' || turn.normalizedProvider === 'openai-codex') {
          conversationContext.openai = turn.client;
        }
      }
      // Rendered for THIS tier's transport (deferredTools.js), then stamped
      // after failover re-pointing so the fingerprint names the real target.
      messages = ageToolResults(messages, conversationContext, { summarize: generateDataSummary, cacheCold: cacheRounds.isColdFor(turn.normalizedProvider, turn.model) });
      const wire = prepareTierRequest(turn.adapter.deferredToolStyle?.() || null, { tools, messages, catalog: conversationContext._deferredToolCatalog });
      cacheRounds.stamp({ provider: turn.normalizedProvider, model: turn.model, messages: wire.messages, tools: wire.fingerprintTools, evictedUnits: conversationContext._evictedUnits || 0 });
      return turn.adapter.callStream(
        wire.messages,
        wire.tools,
        onChunk,
        conversationContext // Pass context for vision image handling
      );
    };

    const onProviderFallback = ({ from, to, reason }) => {
      console.warn(`[Chat] Provider failover: ${from.provider}/${from.model || '?'} → ${to.provider}/${to.model || '?'} (${reason})`);
      if (conversationId) {
        __failoverMemory.set(conversationId, { provider: to.provider, model: to.model });
      }
      sendEvent('provider_fallback', {
        from: { provider: from.provider, model: from.model },
        to: { provider: to.provider, model: to.model },
        reason,
        tier: to.tier,
      });
      __emitManifestForServedProvider(to.provider, to.model);
    };

    /**
     * THE single place this turn executes the provider chain.
     *
     * Round 0, the validation retry, every tool-loop round and the no-text
     * follow-up all go through here rather than reaching for the executor
     * themselves. That is what keeps cancellation, rollover and the no-persist
     * rule implemented — and provable — once instead of four times, which is
     * the property dynamicRouting.invariants.test.js pins by counting this
     * call site. Adding a stream that bypasses this wrapper would fork the
     * failover semantics; toolLoopFailover.test.js guards against that too, by
     * asserting runTierStream holds the only raw adapter.callStream in the file.
     *
     * The `await` is not incidental: this is the audited frame, and keeping it
     * on the stack means a rejection from deep inside a tier still reports
     * through here rather than losing the async boundary.
     */
    const streamAcrossChain = async (preparedMessages, tools, onChunk) => {
      if (turn.localContextBudget) assertLocalInstructionsPreserved(turn.messages, preparedMessages);
      return await runWithFallback({
        chain: providerChain,
        // The user's Stop is not a provider failure. Every stream in the turn
        // goes through this one call, so the guard covers all of them.
        shouldStop: () => streamAbortController.signal.aborted,
        // Every attempt teaches the router which providers are working for
        // this user right now (providerHealth), so the NEXT routed choice
        // avoids a provider that just failed instead of rediscovering it.
        health: providerHealth.forUser(userId),
        runOne: (tier) => runTierStream(tier, preparedMessages, tools, onChunk),
        onFallback: onProviderFallback,
      });
    };

    /**
     * INVARIANT I3 — report the provider that SERVED, not the one requested.
     *
     * The manifest is built before the request goes out, from the requested
     * provider. When the chain fails over, everything provider-dependent in it
     * becomes a statement about a provider that never ran: measured 2026-08-09,
     * a request for anthropic that Codex actually served still displayed
     * Anthropic's 1h TTL and 0.1x cached rate. Observed on three separate
     * providers, so it is the rule rather than an edge case.
     *
     * Token counts and the itemised inventory are provider-independent and
     * unchanged, so only the economics/TTL/best-effort fields are recomputed
     * and the existing context_manifest event is re-sent. The frontend already
     * handles that event; a later one simply supersedes the earlier.
     */
    const __emitManifestForServedProvider = (servedProvider, servedModel) => {
      if (!turn.__lastManifest) return;
      try {
        const corrected = {
          ...turn.__lastManifest,
          cacheTtlMs: promptCacheTtlMs(servedProvider, servedModel),
          cacheBestEffort: promptCacheBestEffort(servedProvider),
          economics: buildEconomics({
            provider: servedProvider,
            model: servedModel,
            systemTokens: __manifestTokens.systemTokens,
            toolTokens: __manifestTokens.toolTokens,
          }),
          servedProvider,
          servedModel,
        };
        turn.__lastManifest = corrected;
        sendEvent('context_manifest', corrected);
      } catch (err) {
        // Never let an observability correction break a chat turn.
        console.warn('[ContextManifest] Failed to re-emit for served provider:', err.message);
      }
    };

    const { result: _r0, tier: _r0Tier } = await streamAcrossChain(
      contextResult.messages,
      turn.finalToolSchemas,
      onStreamChunk,
    );

    // Recovery banner (Option 2): if this turn ran on the PRIMARY provider and
    // an earlier turn in this conversation had failed over, the default is back.
    // Emit once and clear the memory so it only fires on the transition.
    if (conversationId && _r0Tier && _r0Tier.primary && !_r0?.recoveredFromError && __failoverMemory.has(conversationId)) {
      __failoverMemory.delete(conversationId);
      console.log(`[Chat] Provider recovered: back on ${turn.normalizedProvider}/${turn.model || '?'}`);
      sendEvent('provider_recovered', {
        backTo: { provider: turn.normalizedProvider, model: turn.model },
      });
    }

    let { toolCallError, invalidToolCalls, toolsSkipped, toolsSkippedReason, recoveredFromError, recoveredError, usage: initialUsage } = _r0;
    turn.responseMessage = _r0.responseMessage;
    turn.toolCalls = _r0.toolCalls;
    accumulateUsage(initialUsage);
    // Fold this round's REAL prompt size (provider-reported) into the
    // estimate calibration used by every subsequent manageContext call.
    // Leftover error after the correction we actually applied. Must be
    // measured BEFORE the fold below, which overwrites that correction.
    {
      const residual = computeResidualDrift(
        conversationContext._estimateCalibration, initialUsage, contextResult.totalRequestTokens);
      if (residual != null) {
        conversationContext._residualDrift =
          conversationContext._residualDrift == null
            ? residual
            : conversationContext._residualDrift * 0.5 + residual * 0.5;
      }
    }
    conversationContext._estimateCalibration = updateEstimateCalibration(
      conversationContext._estimateCalibration,
      initialUsage,
      contextResult.totalRequestTokens
    );
    if (conversationContext._estimateCalibration > 0) {
      recordCalibration(turn.normalizedProvider, turn.model, conversationContext._estimateCalibration);
    }

    // Handle API errors that the adapter recovered from (401, 429, etc.)
    // Also catches the wasEmpty branch — adapters mark empty responses with
    // recoveredFromError so the user gets *something* in the bubble. We
    // scrub the structural placeholder here so it doesn't render.
    // A turn stopped on purpose also comes back empty; that is not an error.
    if (recoveredFromError && !isDeliberateStop(streamAbortController.signal)) {
      console.warn(
        `[OrchestratorService] LLM adapter recovered from error ` +
        `(provider=${turn.normalizedProvider} model=${turn.model} chatType=${chatType}): ${recoveredError}`
      );
      if (runtime.model.fallback === 'none' || isLocalProvider(turn.normalizedProvider)) {
        // No failover was allowed, so this IS the outcome. Report it as an
        // error the caller can branch on, not as prose in the answer stream.
        turn.streamErrorForLogging = { message: recoveredError || 'Provider request failed', details: String(recoveredError || '') };
        sendEvent('error', { error: recoveredError || 'Provider request failed', provider: turn.normalizedProvider, model: turn.model, recoverable: false });
      } else {
        // Shown as the reply below, but the run did not succeed.
        turn.unansweredTurnError = unansweredReason(_r0);
      }
      const extracted = runtime.model.fallback === 'none' || isLocalProvider(turn.normalizedProvider) ? '' : extractDisplayText(turn.responseMessage?.content);
      const scrubbed = scrubEmptyPlaceholder(extracted);
      if (scrubbed) {
        sendEvent('content_delta', {
          assistantMessageId: turn.assistantMessageId,
          delta: scrubbed,
          accumulated: scrubbed,
        });
      } else {
        console.warn(
          `[Empty Response] provider=${turn.normalizedProvider} model=${turn.model} ` +
          `round=0 chatType=${chatType} recoveredError="${recoveredError || 'unknown'}" ` +
          `→ suppressing empty/error placeholder from chat stream`
        );
      }
    }

    // Handle tools being skipped (model doesn't support function calling)
    if (toolsSkipped) {
      console.log(`[OrchestratorService] Tools were skipped: ${toolsSkippedReason}`);
      sendEvent('tools_skipped', {
        assistantMessageId: turn.assistantMessageId,
        reason: toolsSkippedReason,
        message: `⚠️ ${toolsSkippedReason}`,
      });
    }

    // Handle invalid tool calls
    if (invalidToolCalls && invalidToolCalls.length > 0) {
      console.warn('Invalid tool calls detected and filtered out:', invalidToolCalls);
      sendEvent('invalid_tool_calls', {
        assistantMessageId: turn.assistantMessageId,
        invalidToolCalls: invalidToolCalls.map(({ toolCall, issues }) => ({
          toolName: toolCall.function?.name || 'unknown',
          issues: issues,
          attemptedArgs: toolCall.function?.arguments,
        })),
        message: 'Some tool calls were malformed and have been filtered out. The system will continue with valid tool calls only.',
      });

      // Log invalid tool calls for debugging
      allToolCallsForLogging.push({
        type: 'invalid_tool_calls',
        count: invalidToolCalls.length,
        details: invalidToolCalls,
      });
    }

    // Handle tool call errors
    if (toolCallError) {
      console.warn('Tool call error detected, retrying with context:', toolCallError);
      sendEvent('tool_error', {
        error: 'Tool call error: ' + toolCallError.message,
        details: toolCallError.details,
        continuing: true,
        retrying: true,
      });

      if (!turn.toolCalls || turn.toolCalls.length === 0) {
        console.log('Tool call error handled by adapter, continuing with recovery response');
      }
    }

    // Tool-calls-filtered recovery:
    // When the adapter's validation (AJV or JSON-salvage) dropped every tool
    // call the model attempted, and the surviving text is trivially short
    // ("I'll work on it now..."), the tool loop would otherwise exit silently
    // and the user sees Annie stop mid-task. Do one orchestrator-level retry
    // with explicit validation feedback, then surface clearly if still empty.
    const allToolCallsWereInvalid =
      invalidToolCalls && invalidToolCalls.length > 0 && (!turn.toolCalls || turn.toolCalls.length === 0);
    const rawContentStr = typeof turn.responseMessage?.content === 'string'
      ? turn.responseMessage.content
      : Array.isArray(turn.responseMessage?.content)
        ? turn.responseMessage.content.filter((b) => b?.type === 'text').map((b) => b.text || '').join(' ')
        : '';
    const contentIsWeak = rawContentStr.trim().length < 200;

    if (allToolCallsWereInvalid && contentIsWeak && !recoveredFromError) {
      console.warn('[Tool Retry] All tool calls were filtered out and content is minimal — retrying with explicit validation feedback');

      const validationSummary = invalidToolCalls
        .map(({ toolCall, issues }) => {
          const name = toolCall?.function?.name || 'unknown';
          const args = toolCall?.function?.arguments || '(empty)';
          const issueList = Array.isArray(issues) ? issues.join('; ') : String(issues);
          return `- Tool "${name}" failed validation: ${issueList}\n  Attempted args: ${args.substring(0, 300)}${args.length > 300 ? '...' : ''}`;
        })
        .join('\n');

      sendEvent('tool_error', {
        error: 'All tool calls were filtered out by schema validation; retrying with correction guidance.',
        details: { invalidCount: invalidToolCalls.length },
        continuing: true,
        retrying: true,
      });

      // Build retry messages: include the failed assistant turn + a correction nudge
      const retryMessages = [
        ...contextResult.messages,
        turn.responseMessage,
        {
          role: 'user',
          content: `[System: Your previous response generated ${invalidToolCalls.length} tool call(s) that failed schema validation. Specific failures:\n${validationSummary}\n\nPlease retry. Either (a) call the correct tool with parameters that match its schema exactly, or (b) respond with a plain-text answer if no tool is needed. Do not repeat the malformed call.]`,
        },
      ];

      try {
        const { result: retryResponse } = await streamAcrossChain(
          retryMessages,
          turn.finalToolSchemas,
          (chunk) => {
            if (chunk.type === 'content') {
              sendEvent('content_delta', { assistantMessageId: turn.assistantMessageId, delta: chunk.delta, accumulated: chunk.accumulated });
            } else if (chunk.type === 'reasoning') {
              sendEvent('reasoning_delta', { assistantMessageId: turn.assistantMessageId, delta: chunk.delta, accumulated: chunk.accumulated });
            } else {
              announceToolCallChunk(chunk);
            }
          },
        );
        accumulateUsage(retryResponse.usage);

        if (retryResponse.toolCalls && retryResponse.toolCalls.length > 0) {
          console.log(`[Tool Retry] Recovered ${retryResponse.toolCalls.length} valid tool call(s) after validation-feedback retry`);
          turn.responseMessage = retryResponse.responseMessage;
          turn.toolCalls = retryResponse.toolCalls;
          invalidToolCalls = retryResponse.invalidToolCalls;
        } else {
          // Still no valid tool calls — accept the retry's text response if it's
          // more substantial, and surface the failure clearly to the user.
          const retryContentStr = typeof retryResponse.responseMessage?.content === 'string'
            ? retryResponse.responseMessage.content
            : '';
          if (retryContentStr.trim().length > rawContentStr.trim().length) {
            turn.responseMessage = retryResponse.responseMessage;
          }
          sendEvent('tool_error', {
            error: `The model was unable to produce valid tool calls after a correction retry. ${invalidToolCalls.length} attempt(s) failed schema validation. Try rephrasing your request or switching providers.`,
            details: { invalidCount: invalidToolCalls.length },
            continuing: false,
            retrying: false,
          });
        }
      } catch (retryErr) {
        console.error('[Tool Retry] Validation-feedback retry failed:', retryErr.message);
        sendEvent('tool_error', {
          error: `Tool-call retry failed: ${retryErr.message}`,
          continuing: true,
          retrying: false,
        });
      }
    }

    safePushAssistantMessage(turn.messages, turn.responseMessage);

    // Ensure agent execution record is ready before tool loop needs it
    await agentExecutionPromise;

    // Tool execution loop - LLM decides when to stop
    turn.currentRound = 0;
    // Set when mention_agent executes: the floor passes to another
    // participant, so this speaker's turn ENDS — no further LLM rounds, no
    // forced follow-up summary. The frontend dispatches the mentioned
    // agent's turn when it sees the tool_end.
    turn.floorPassed = false;
    // A round that ends on a bare status line ("Continuing.") with no tool
    // call is a pause the model learned from history, not a finish. Bounded so
    // a model that truly has nothing more to do cannot be nudged forever.
    turn.continuationNudges = 0;

    // Gate on an EXPLICIT cancel, not on transport health. A closed socket used
    // to stop the tool loop here, which is why refreshing mid-run killed the
    // work outright instead of merely hiding it.
    
  Object.assign(turn, { onStreamChunk, runTierStream, onProviderFallback, streamAcrossChain, __emitManifestForServedProvider, toolCallError, invalidToolCalls, toolsSkipped, toolsSkippedReason, recoveredFromError, recoveredError });
}
