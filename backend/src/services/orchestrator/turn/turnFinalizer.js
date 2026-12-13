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
import { unansweredReason, isDeliberateStop, chatTurnStatus } from '../../ai/runOutcome.js';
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
import { recordTurnForReflex } from './turnReflex.js';

export function handleTurnError(turn, error) {
  const { userId, authToken, chatType, transport, signal, originalMessages, message, agentId, runtime, resolvedProvider, resolvedModel, streamAbortController, abortFromSupervisor, detachCancelOnClose, runtimeTimeout, isNewConversation, conversationId, sendEvent, allToolCallsForLogging, executionStartTime, conversationContext, tokenAccumulator, cacheRounds, activeRun, framedDeltas, lineFramer, openToolCalls, latestUserMessage, savedFiles, agentExecutionPromise, toolExecutionDetails, rawSendEvent } = turn;
console.error(`Error in universal chat handler (${chatType}), but CONTINUING PROCESSING:`, error);
    turn.streamErrorForLogging = { message: error.message, details: error.toString() };

    let errorMessage = 'I encountered an error but will continue processing your request.';
    if (error.response && error.response.data) {
      errorMessage = error.response.data.error ? error.response.data.error.message : errorMessage;
    } else if (error.message) {
      errorMessage = error.message;
    }

    if (error.constructor.name === 'BadRequestError' || (error.status && error.status === 400)) {
      errorMessage = 'The LLM generated an invalid tool call, but I will continue processing.';
      console.error('BadRequestError details (continuing anyway):', error.error || error);

      turn.finalContentForLogging =
        "I encountered a tool call error, but I'm continuing to process your request. Please let me know if you'd like me to try a different approach.";
    }

    sendEvent('error', {
      error: errorMessage,
      details: error.toString(),
      continuing: true,
      recovery: true,
    });

    if (!turn.finalContentForLogging) {
      turn.finalContentForLogging =
        "I encountered some technical difficulties but I'm still here to help. Please feel free to continue our conversation or try rephrasing your request.";
    }

    sendEvent('final_content', {
      assistantMessageId: `msg-asst-${Date.now()}`,
      content: scrubEmptyPlaceholder(turn.finalContentForLogging),
      recovered_from_error: true,
    });
}

export async function finalizeTurn(turn) {
  const { userId, authToken, chatType, transport, signal, originalMessages, message, agentId, runtime, resolvedProvider, resolvedModel, streamAbortController, abortFromSupervisor, detachCancelOnClose, runtimeTimeout, isNewConversation, conversationId, sendEvent, allToolCallsForLogging, executionStartTime, conversationContext, tokenAccumulator, cacheRounds, activeRun, framedDeltas, lineFramer, openToolCalls, latestUserMessage, savedFiles, agentExecutionPromise, toolExecutionDetails, rawSendEvent } = turn;
turn.messages = sanitizeOrphanToolCalls(turn.messages);
    turn.messages = sanitizeUnexpectedToolResults(turn.messages);
    turn.messages = sanitizeEmptyAssistantMessages(turn.messages);

    // Log conversation
    const logData = {
      conversationId,
      userId: userId,
      initial_prompt: message || (originalMessages && originalMessages[originalMessages.length - 1]?.content),
      full_history: JSON.stringify(turn.messages),
      // Persist a clean final_response — old reloads of this conversation
      // would otherwise re-render the bookkeeping placeholder as the saved
      // assistant text. The full_history above keeps the placeholder intact
      // because subsequent provider calls still need the non-empty padding.
      final_response: scrubEmptyPlaceholder(turn.finalContentForLogging),
      tool_calls: JSON.stringify(allToolCallsForLogging),
      errors: turn.streamErrorForLogging ? JSON.stringify(turn.streamErrorForLogging) : null,
    };

    // Finalize the agent execution record BEFORE persisting the
    // conversation log. The log write rewrites the full multi-MB history blob
    // and re-tokenizes it into conversation_logs_fts; under I/O contention it
    // can stall long enough that the status update (previously awaited after
    // it) was never reached, leaving the execution stuck at status=running
    // forever. The status update is a tiny single-row write — it lands first.
    // Finalize agent execution tracking
    if (turn.agentExecutionId) {
      try {
        const finalStatus = chatTurnStatus({
          streamError: turn.streamErrorForLogging,
          unansweredError: turn.unansweredTurnError,
          deliberateStop: isDeliberateStop(streamAbortController.signal),
        });
        const finalResponseText = typeof turn.finalContentForLogging === 'string'
          ? turn.finalContentForLogging
          : String(turn.finalContentForLogging || '');

        // Calculate estimated cost from real token usage
        // Cost calc accounts for cache read/write multipliers (e.g. Anthropic cache
        // reads are 0.1× base input rate). Without this, cached traffic was being
        // overcharged 10× in the displayed/persisted cost.
        let tokenUsageForDb = null;
        if (tokenAccumulator.totalTokens > 0) {
          // Actual cost AND the "if nothing had been cached" baseline, from the
          // same pricing function so the two can never drift. The delta is what
          // caching saved (negative on a prefix-write turn — see cacheSavings.js).
          const costInfo = computeCacheSavings(
            turn.normalizedProvider,
            turn.model,
            tokenAccumulator.inputTokens,
            tokenAccumulator.outputTokens,
            {
              cacheReadTokens: tokenAccumulator.cacheReadTokens,
              cacheCreation5mTokens: tokenAccumulator.cacheCreation5mTokens,
              cacheCreation1hTokens: tokenAccumulator.cacheCreation1hTokens,
            }
          );
          tokenUsageForDb = {
            inputTokens: tokenAccumulator.inputTokens,
            outputTokens: tokenAccumulator.outputTokens,
            totalTokens: tokenAccumulator.totalTokens,
            estimatedCost: costInfo?.actualCost || 0,
            uncachedCost: costInfo ? costInfo.uncachedCost : null,
            savedCost: costInfo ? costInfo.savedCost : null,
            cacheReadTokens: tokenAccumulator.cacheReadTokens,
            cacheCreationTokens: tokenAccumulator.cacheCreationTokens,
          };
          const write5m = tokenAccumulator.cacheCreation5mTokens;
          const write1h = tokenAccumulator.cacheCreation1hTokens;
          const uncached = tokenAccumulator.inputTokens - tokenAccumulator.cacheReadTokens - tokenAccumulator.cacheCreationTokens;
          const cacheInfo = (tokenAccumulator.cacheReadTokens > 0 || tokenAccumulator.cacheCreationTokens > 0)
            ? ` (cache: ${tokenAccumulator.cacheReadTokens} read, ${write5m} write-5m, ${write1h} write-1h, ${uncached} uncached)`
            : '';
          console.log(`[Token Usage] ${tokenAccumulator.inputTokens} in${cacheInfo} / ${tokenAccumulator.outputTokens} out = ${tokenAccumulator.totalTokens} total, est. cost: $${(tokenUsageForDb.estimatedCost || 0).toFixed(6)}`);
        }

        // PRD-122: mirror this turn into the ledger.
        //
        // agent_executions.estimated_cost stays authoritative for the existing
        // Traces/ContextMonitor surfaces; the ledger is what makes cross-path
        // totals possible at all. Both are written from the SAME accumulator,
        // so they cannot disagree — an integration test pins that.
        if (tokenAccumulator.totalTokens > 0) {
          await recordLlmCall({
            userId,
            executionId: turn.agentExecutionId,
            origin: chatType, // same surface tag as the agent_executions row above
            conversationId,
            provider: turn.normalizedProvider,
            model: turn.model,
            usage: tokenAccumulator,
            durationMs: Date.now() - executionStartTime,
            status: turn.streamErrorForLogging ? 'error' : 'ok',
            error: turn.streamErrorForLogging ? turn.streamErrorForLogging.message : null,
          });
        }

        const computeSeconds = (Date.now() - executionStartTime) / 1000;

        // The row was created with the REQUESTED pair. After a failover or a
        // routing decision the turn was served by another one: record what
        // actually answered, or the trace blames the wrong provider.
        if (turn.normalizedProvider !== String(resolvedProvider).toLowerCase() || turn.model !== resolvedModel) {
          await AgentExecutionModel.recordServedModel(turn.agentExecutionId, turn.normalizedProvider, turn.model)
            .catch((err) => console.warn('[Agent Execution] Could not record served model:', err.message));
        }

        await AgentExecutionModel.update(
          turn.agentExecutionId,
          finalStatus,
          finalResponseText,
          computeSeconds,
          turn.toolCallsCount,
          turn.streamErrorForLogging ? turn.streamErrorForLogging.message : turn.unansweredTurnError,
          tokenUsageForDb,
          buildCacheTelemetry(finalStatus, tokenAccumulator, cacheRounds)
        );

        sendEvent('agent_execution_completed', {
          executionId: turn.agentExecutionId,
          status: finalStatus,
          toolCallsCount: turn.toolCallsCount,
          tokenUsage: tokenAccumulator.totalTokens > 0 ? tokenAccumulator : undefined,
          cacheMetrics: (tokenAccumulator.cacheReadTokens > 0 || tokenAccumulator.cacheCreationTokens > 0) ? {
            cacheReadTokens: tokenAccumulator.cacheReadTokens,
            cacheCreationTokens: tokenAccumulator.cacheCreationTokens,
            cacheCreation5mTokens: tokenAccumulator.cacheCreation5mTokens,
            cacheCreation1hTokens: tokenAccumulator.cacheCreation1hTokens,
            uncachedTokens: tokenAccumulator.inputTokens - tokenAccumulator.cacheReadTokens - tokenAccumulator.cacheCreationTokens,
            hitRate: tokenAccumulator.inputTokens > 0
              ? ((tokenAccumulator.cacheReadTokens / tokenAccumulator.inputTokens) * 100).toFixed(1)
              : '0',
          } : undefined,
          estimatedCost: tokenUsageForDb?.estimatedCost || 0,
          // Which model actually served THIS turn. The panel header shows the
          // currently-selected model, which is not necessarily the one that ran
          // earlier turns - without this the rollup misattributes cost.
          provider: turn.normalizedProvider,
          model: turn.model,
          subscriptionBased: isSubscriptionProvider(turn.normalizedProvider),
          // What caching cost/saved this turn. null = model has no pricing
          // metadata, so the panel shows nothing rather than a fake $0.00.
          costBreakdown: tokenUsageForDb && tokenUsageForDb.uncachedCost != null ? {
            actual: tokenUsageForDb.estimatedCost || 0,
            uncached: tokenUsageForDb.uncachedCost,
            saved: tokenUsageForDb.savedCost,
          } : null,
        });

        console.log(`[Agent Execution] Completed execution ${turn.agentExecutionId} with status ${finalStatus}, ${turn.toolCallsCount} tool calls`);
      } catch (execError) {
        console.error('[Agent Execution] Failed to finalize execution record:', execError);
      }
    }

    // Conversation-log persistence now runs AFTER execution-status
    // finalization, raced against a timeout so a stalled write (plus its FTS5
    // re-index) can never wedge the tail of the run. A rejection handler is
    // attached immediately, so a late failure can never surface as an
    // unhandledRejection.
    const LOG_WRITE_TIMEOUT_MS = 30000;
    const logPromise = (!runtime.persist.conversationLog ? Promise.resolve(null) : isNewConversation
      ? ConversationLogModel.create(logData)
      : ConversationLogModel.update(logData).then((updateResult) => {
          // A conversation whose original create failed/timed out would make
          // every subsequent update a 0-row no-op — fall back to create so the
          // conversation is never permanently unpersistable.
          if (updateResult && updateResult.updated === false) {
            console.warn(`Conversation log update matched 0 rows for ${conversationId} — falling back to create`);
            return ConversationLogModel.create(logData);
          }
          return updateResult;
        })
    ).catch((logError) => {
      console.error('Failed to write stream log to DB:', logError);
      return null;
    });
    let logWriteTimer;
    const logTimeout = new Promise((resolve) => {
      logWriteTimer = setTimeout(() => resolve('__log_write_timeout__'), LOG_WRITE_TIMEOUT_MS);
    });
    const logRaceResult = await Promise.race([logPromise, logTimeout]);
    clearTimeout(logWriteTimer);
    if (logRaceResult === '__log_write_timeout__') {
      console.warn(`Conversation-log write for ${conversationId} exceeded ${LOG_WRITE_TIMEOUT_MS}ms — run already finalized; leaving the write to land in the background.`);
    }

    // Mirror the finished turn into the conversation's SAVED row.
    //
    // Everything above persists the run for the system: conversation_logs for
    // the model's own history, the execution record for the trace. None of it
    // updates what the user sees in their conversation list — that row has
    // exactly one writer, an HTTP endpoint a client must call. When the last
    // client went away mid-answer, nothing ever called it again, so a complete
    // answer on disk still showed as a truncated one on screen.
    //
    // `messages` is the sanitized provider history written to full_history on
    // the line above, which is byte-for-byte what a reconnecting client
    // receives from GET /orchestrator/conversations/:id — so this projects the
    // same input through the same conversion the client would have applied.
    //
    // Fire-and-forget, and update-only: see persistTurnTranscript.js. The turn
    // is already complete and already durable; mirroring it must never be able
    // to delay or fail the response.
    if (runtime.persist.transcript) persistTurnTranscript({ conversationId, userId, providerMessages: turn.messages })
      .then((result) => {
        if (result.written) console.log(`[TurnTranscript] Updated saved transcript for ${conversationId}`);
        // The saved row now holds this turn's full exchange — the earliest
        // point a conversation's subject is knowable. The titler decides for
        // itself whether this conversation qualifies (first exchange, not
        // user- or system-named) and never throws.
        scheduleAutoTitle({ userId, conversationId, mode: 'initial' });
      })
      .catch((err) => {
        console.warn('[TurnTranscript] Unexpected failure (turn unaffected):', err?.message || err);
      });

    // Store conversation context for autonomous messages
    // This allows async tools to trigger AI responses later. A caller that
    // keeps no conversation (runtime.persist.conversationState=false) gets no
    // follow-ups, so there is nothing to hold in memory or mirror to disk.
    if (runtime.persist.conversationState) {
      conversationContext._cacheRoundState = cacheRounds.carryState();
      conversationManager.store(conversationId, {
        ...conversationContext,
        messages: turn.messages,
        authToken,
        agentExecutionId: turn.agentExecutionId, // Link autonomous messages to the execution
        chatType, // Routes autonomous follow-up events to the right chat surface
      });

      console.log(`[ConversationManager] Stored conversation ${conversationId} for autonomous messages`);

      // Mirror the prefix-critical subset to disk so a restart does not cost a
      // full cache write on this conversation's next turn. Fire-and-forget: it is
      // an optimisation in front of an already-correct path, and skips itself
      // entirely when nothing changed (the frozen sections settle on turn 1).
      saveConversationState(conversationId, userId, conversationContext).catch((err) => {
        console.error('[ConversationState] Persist failed (non-critical):', err.message);
      });
    }

    // Fire-and-forget: trigger insight extraction from chat execution. It is
    // a second model call per turn, so callers that did not ask for it skip it.
    if (runtime.persist.insights && turn.agentExecutionId && userId) {
      emitDomainEvent('chat.completed', { agentExecutionId: turn.agentExecutionId, userId, ...{
          exposure: conversationContext._learningExposure,
          taskMemoryIds: conversationContext.taskMemoryIds,
          agentId,
          conversationId,
          latestUserMessage: conversationContext.latestUserMessage,
          provider: turn.normalizedProvider,
          model: turn.model,
        } });
    }

    recordTurnForReflex(turn);

    signal?.removeEventListener('abort', abortFromSupervisor);
    sendEvent('done', { message: 'Stream ended' });

    // Release the run AFTER 'done' is emitted, so reattached clients receive the
    // terminator before their socket is closed.
    endRun(conversationId, streamAbortController.signal.aborted ? 'cancelled' : 'completed');

    // Detach before finishing: finish() closes the transport, and a close that
    // the turn itself caused must not mark a completed turn as cancelled.
    detachCancelOnClose?.();
    if (runtimeTimeout) clearTimeout(runtimeTimeout);
    transport.finish();
}
