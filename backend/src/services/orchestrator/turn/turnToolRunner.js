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
import { unansweredReason } from '../../ai/runOutcome.js';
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

export function createTurnToolRunner(turn) {
  const { userId, authToken, chatType, assertOwnership, dispatchTool, managedAsyncCallbacks, toolOutputCap, streamAbortController, conversationId, sendEvent, openToolCalls, allToolCallsForLogging, toolExecutionIds, conversationContext, agentExecutionPromise } = turn;
const toolExecutionDetails = [];
    // Per-user "Async tool execution" toggle. Default is OFF (experimental
    // opt-in). Strict-true check means any context that didn't go through
    // chatConfigs (and therefore lacks _frozenAsyncToolsEnabled) is treated
    // as disabled. When off, the prompt has no async guidance and the tool
    // schemas have no async params, so the LLM shouldn't try to use them.
    // Belt-and-suspenders: if a stale schema or in-flight turn slips one
    // through anyway, force it to sync below.
    const asyncToolsGloballyDisabled =
      conversationContext._frozenAsyncToolsEnabled !== true;

    // Build the set of (toolName + arg-fingerprint) being queued async this
    // round. Used to reject the LLM emitting BOTH an async + sync version of
    // the *same logical call* (same args) — which would dump a preview
    // answer into the queueing reply and double-output when the autonomous
    // follow-up later delivers the real result.
    //
    // Keyed on name + clean-args (control params stripped) so legitimately
    // distinct parallel calls — three `generate_image` with different
    // prompts, etc. — are NOT collapsed into a single fingerprint.
    //
    // Also skipped entirely when the global toggle is off: nothing will
    // actually queue async, so the dedup must be a no-op (otherwise sync
    // calls get rejected pointing at an async result that never arrives).
    const stripAsyncControlParams = (rawArgs) => {
      const a = { ...rawArgs };
      delete a._executeAsync;
      delete a._estimatedMinutes;
      delete a._interval;
      delete a._stopAfter;
      delete a._duration;
      delete a._delayFirst;
      return a;
    };
    const asyncQueuedFingerprints = new Set();
    // Sync calls already running this round, by fingerprint, so an async
    // twin arriving LATER is the one rejected (the sync result is coming).
    const syncStartedFingerprints = new Set();
    const runToolCall = async (toolCall) => {
        const functionName = toolCall.function.name;
        let functionArgs;
        let toolCallError = null;

        try {
          functionArgs = JSON.parse(toolCall.function.arguments);
        } catch (parseError) {
          toolCallError = `Failed to parse tool arguments: ${parseError.message}`;
          console.error(`Tool argument parsing failed for ${functionName}:`, toolCall.function.arguments, parseError);

          sendEvent('tool_end', { assistantMessageId: turn.assistantMessageId, toolCall: { id: toolCall.id, name: functionName, error: toolCallError } });

          return {
            tool_call_id: toolCall.id,
            role: 'tool',
            name: functionName,
            content: JSON.stringify({
              success: false,
              error: toolCallError,
              recoverable: true,
              suggestion: `Please check the parameters for ${functionName} and try again.`,
            }),
          };
        }

        // ---- Universal required-parameter gate --------------------------
        //
        // Every tool call from every provider converges here. This is the only
        // place in the system where that is true, which makes it the only
        // correct home for a guarantee that applies to all of them.
        //
        // The guarantee: a tool never executes when NONE of the parameters its
        // schema requires arrived — i.e. the arguments were lost in transit.
        //
        // Schema validation previously lived inside OpenAiLikeAdapter alone.
        // Anthropic, Gemini, OpenAI-Responses and Codex adapters never ran it
        // and never returned `invalidToolCalls`, so three of five adapter
        // families dispatched whatever they received. A truncated Anthropic
        // tool call became `{}` and executed — `edit_file` with no `path`
        // resolved to the workspace root and died on `EISDIR`, an error with
        // no relationship to the actual fault.
        //
        // The predicate is "every required parameter is absent", NOT "a
        // required parameter is absent". Replaying 87,843 production calls
        // showed the stricter reading would block 248 calls that SUCCEEDED,
        // because third-party plugin schemas over-declare `required`. See the
        // module header in toolArgGuard.js for the full measurement — that
        // narrowing is load-bearing, do not tighten it without re-running
        // projects/edit-file-empty-args/probe-predicates.mjs.
        //
        // Fails OPEN on unknown schemas so tools discovered mid-turn, via MCP,
        // or from plugins are never blocked by a stale snapshot.
        const missingParams = findBlockingMissingParams(functionName, functionArgs, turn.finalToolSchemas);
        if (missingParams.length > 0) {
          const guardError = formatMissingParamsError(functionName, missingParams, functionArgs);
          console.error(
            `[Tool Guard] BLOCKED ${functionName}: missing required parameter(s) ` +
            `[${missingParams.join(', ')}]. Raw arguments: ${String(toolCall.function.arguments).slice(0, 300)}`,
          );

          // Record the block exactly like any other tool failure so it is
          // measurable in agent_tool_executions rather than invisible.
          if (turn.agentExecutionId) {
            try {
              const guardExecId = await AgentExecutionModel.createToolExecution(
                turn.agentExecutionId,
                functionName,
                toolCall.id,
                functionArgs,
              );
              toolExecutionIds.set(toolCall.id, guardExecId);
              turn.toolCallsCount++;
              // Positional signature: (id, status, output, error, creditsUsed, tokenUsage)
              await AgentExecutionModel.updateToolExecution(
                guardExecId,
                'failed',
                guardError,
                guardError.error,
              );
            } catch (guardLogError) {
              console.error('[Tool Guard] Failed to record blocked tool execution:', guardLogError.message);
            }
          }

          sendEvent('tool_end', {
            assistantMessageId: turn.assistantMessageId,
            toolCall: { id: toolCall.id, name: functionName, error: guardError.error },
          });

          return {
            tool_call_id: toolCall.id,
            role: 'tool',
            name: functionName,
            content: JSON.stringify(guardError),
          };
        }

        let functionResponseContent;
        let toolCallResult = null;

        sendEvent('tool_start', { assistantMessageId: turn.assistantMessageId, toolCall: { id: toolCall.id, name: functionName, args: functionArgs } });

        // Track tool execution start
        let currentToolExecutionId = null;
        if (turn.agentExecutionId) {
          try {
            currentToolExecutionId = await AgentExecutionModel.createToolExecution(
              turn.agentExecutionId,
              functionName,
              toolCall.id,
              functionArgs
            );
            toolExecutionIds.set(toolCall.id, currentToolExecutionId);
            turn.toolCallsCount++;
          } catch (toolExecError) {
            console.error('[Agent Execution] Failed to create tool execution record:', toolExecError);
          }
        }

        // CHECK IF LLM REQUESTED ASYNC EXECUTION via _executeAsync parameter.
        // The per-user toggle wins: if disabled globally for this user, treat
        // the call as sync regardless of what the LLM submitted. The schemas
        // and prompt should have prevented this, but a stale tool schema or a
        // leftover param in an in-flight turn can still arrive — fall back to
        // sync silently rather than fail the call.
        const llmRequestedAsync = functionArgs._executeAsync === true;
        if (llmRequestedAsync && asyncToolsGloballyDisabled) {
          console.warn(`[AsyncTool] User has async tools disabled; downgrading ${functionName} to sync.`);
        }
        const shouldExecuteAsync = llmRequestedAsync && !asyncToolsGloballyDisabled;
        const estimatedMinutes = functionArgs._estimatedMinutes || null;

        // Reject sync duplicates of the SAME logical call (same name + same
        // non-control args) that are ALSO being queued async in this batch.
        // Without this, the LLM can ask for `file_operations` both async
        // (delayed) and sync (preview) for the same path in one turn, then
        // dump the preview answer into the queueing reply — producing
        // duplicate output when the autonomous follow-up later delivers the
        // real result. Fingerprint match on args ensures legitimately distinct
        // parallel calls (e.g. three different `generate_image` prompts) are
        // NOT collapsed.
        const callFingerprint =
          `${functionName}::${JSON.stringify(stripAsyncControlParams(functionArgs))}`;
        const isDuplicateSyncOfAsyncTool =
          !shouldExecuteAsync && asyncQueuedFingerprints.has(callFingerprint);
        // The mirror image, reachable only through eager starts: the sync
        // call is already RUNNING when its async twin arrives. Reject the
        // twin — the answer is already on its way in this reply.
        const isDuplicateAsyncOfRunningSync =
          shouldExecuteAsync && syncStartedFingerprints.has(callFingerprint);
        if (!shouldExecuteAsync) syncStartedFingerprints.add(callFingerprint);

        // Pass raw args to AsyncToolQueue - it strips control params internally
        // For sync execution, strip them here
        const cleanArgs = { ...functionArgs };
        delete cleanArgs._executeAsync;
        delete cleanArgs._estimatedMinutes;
        delete cleanArgs._interval;
        delete cleanArgs._stopAfter;
        delete cleanArgs._duration;
        delete cleanArgs._delayFirst;

        // Preserved before offloading to avoid DATA_REF placeholders in frontend events
        let preservedFrontendEvents = null;

        if (shouldExecuteAsync && /^computer[-_](observe|input|session|windows|setup)$/.test(functionName)) {
          const error = 'Computer operations must run synchronously inside the ordered observe/input/verify loop. Retry without async or periodic controls; no desktop action was dispatched.';
          toolCallResult = {success:false,dispatched:false,error,code:'computer_async_not_supported'};
          toolCallError = error;
          functionResponseContent = JSON.stringify(toolCallResult);
        } else if (isDuplicateAsyncOfRunningSync) {
          console.warn(`[AsyncTool] Rejecting async duplicate of a sync call already running: ${functionName}`);
          const dupError = {
            success: false,
            error: `Tool "${functionName}" with these arguments is already running synchronously in this turn. The async duplicate is rejected to prevent double-output; its result arrives in this reply.`,
          };
          functionResponseContent = JSON.stringify(dupError);
          toolCallResult = dupError;
        } else if (isDuplicateSyncOfAsyncTool) {
          console.warn(`[AsyncTool] Rejecting sync duplicate of async-queued tool: ${functionName}`);
          const dupError = {
            success: false,
            error: `Tool "${functionName}" was already queued asynchronously in this same turn. The sync duplicate is rejected to prevent double-output. The async result will arrive via autonomous message — do not preview the answer; wait for it.`,
            hint: 'Reply only acknowledges the queue (e.g. "Started X in the background, results coming"). Do not include the actual answer data — that arrives in a separate autonomous message.',
          };
          functionResponseContent = JSON.stringify(dupError);
          toolCallResult = dupError;
        } else if (shouldExecuteAsync) {
          console.log(`[AsyncTool] ${chatType === 'agent' ? 'Agent' : 'Orchestrator'} requested async execution for: ${functionName}`);

          // Validate async control params up-front. Without this, _interval: 0
          // silently degrades to one-shot, and orphan _stopAfter / _duration /
          // _delayFirst (without _interval) are silently dropped — the LLM
          // gets a misleading "queued" success and the wrong shape runs.
          const asyncValidation = asyncToolQueue.validateAsyncParams(functionArgs);
          if (!asyncValidation.valid) {
            console.warn(`[AsyncTool] Validation failed for ${functionName}: ${asyncValidation.error}`);
            const validationError = {
              success: false,
              error: asyncValidation.error,
              hint: 'Adjust the async control parameters and retry.',
            };
            functionResponseContent = JSON.stringify(validationError);
            toolCallResult = validationError;
            // Skip enqueue; downstream handling at the end of the .map callback
            // wraps this synthetic error into the tool-result message so the
            // LLM sees it on its next turn and self-corrects.
          } else {

          const estimatedDuration = estimatedMinutes
            ? estimatedMinutes * 60 * 1000
            : (functionArgs._interval && Number(functionArgs._stopAfter) === 1
              ? Number(functionArgs._interval) * 1000
              : null);

          // Autonomous-follow-up gate: by default an async tool's completion
          // just updates its tool-call card in the originating assistant
          // message (via the ASYNC_TOOL_COMPLETED SSE broadcast inside
          // AsyncToolQueue). Only tools listed in autonomousFollowupConfig
          // also get the LLM-narrated follow-up message that
          // AutonomousMessageService spawns. Without this gate, EVERY async
          // tool produced an extra assistant message even when the result
          // was self-explanatory and the originating message was still on
          // screen — see autonomousFollowupConfig.js for the rationale.
          const wantsAutonomousFollowup = !managedAsyncCallbacks && shouldTriggerAutonomousFollowup(functionName);
          const asyncCallbacks = managedAsyncCallbacks || (wantsAutonomousFollowup
            ? {
                onProgress: async (progressData, execution) => {
                  if (progressData?.type === 'iteration_complete') {
                    return;
                  }
                  // Trigger autonomous message for progress update
                  await autonomousMessageService.triggerToolProgress(conversationId, {
                    toolCallId: toolCall.id,
                    functionName,
                    progress: progressData,
                    executionId: execution.executionId,
                  });
                },
                onComplete: async (result, execution) => {
                  // Trigger autonomous message for completion
                  await autonomousMessageService.triggerToolCompletion(conversationId, {
                    toolCallId: toolCall.id,
                    functionName,
                    result,
                    executionId: execution.executionId,
                    duration: execution.completedAt - execution.startedAt,
                  });
                },
                onError: async (error, execution) => {
                  // Trigger autonomous message for error
                  await autonomousMessageService.triggerToolFailure(conversationId, {
                    toolCallId: toolCall.id,
                    functionName,
                    error: error.message || String(error),
                    executionId: execution.executionId,
                  });
                },
              }
            : {});

          // Queue the async tool for background execution
          const executionId = asyncToolQueue.enqueue(
            toolCall.id,
            conversationId,
            userId,
            functionName,
            functionArgs, // Pass raw args - AsyncToolQueue strips control params internally
            turn.assistantMessageId, // Pass message ID for frontend status updates
            asyncCallbacks,
            // Execute function wrapper — single dispatcher across all chat surfaces
            async (args, onProgress) => {
              console.log(`[AsyncTool] Executing ${functionName} for ${chatType} chat (autonomous follow-up: ${wantsAutonomousFollowup ? 'on' : 'off'})`);
              await assertOwnership?.();
              return dispatchTool
                ? await dispatchTool({ toolCallId: toolCall.id, name: functionName, args, execute: () => executeTool(functionName, args, authToken, conversationContext) })
                : await executeTool(functionName, args, authToken, conversationContext);
            },
            // The surface this tool was called from. Its broadcasts go to the
            // user's whole room, so without it a widget/workflow/goal async
            // tool is indistinguishable from a main-chat one on arrival.
            { chatType }
          );

          managedAsyncCallbacks?.track?.(executionId);

          // Return immediate response indicating tool was queued
          const asyncResult = {
            success: true,
            status: 'queued',
            executionId,
            message: `${functionName} started in the background. You'll receive updates as it progresses.`,
            estimatedDuration,
          };

          functionResponseContent = JSON.stringify(asyncResult);
          toolCallResult = asyncResult; // Set the parsed result for tool_end event

          console.log(`[AsyncTool] Queued ${functionName} with execution ID ${executionId} (${chatType} chat)`);
          } // End of valid-async-params else branch
        } else {
          // SYNCHRONOUS TOOL EXECUTION — single dispatcher across all chat surfaces
          try {
            await assertOwnership?.();
            const { executeWithLearning } = await import('../../learning/learningRuntime.js');
            const invoke = () => executeTool(functionName, functionArgs, authToken, conversationContext);
            const learnedInvoke = () => executeWithLearning({ userId, executionId: turn.agentExecutionId, callId: toolCall.id, capability: functionName, args: functionArgs, execute: invoke, assertCurrent: assertOwnership });
            let rawFunctionResponse = dispatchTool
              ? await dispatchTool({ toolCallId: toolCall.id, name: functionName, args: functionArgs, execute: learnedInvoke })
              : await learnedInvoke();

          functionResponseContent = rawFunctionResponse;

          // Preserve frontend events before any offloading/truncation mangles the content
          // Then strip them from functionResponseContent — they contain full source_code
          // which bloats LLM context and gets corrupted by DATA_REF offloading
          try {
            const rawParsed = JSON.parse(rawFunctionResponse);
            if (rawParsed && rawParsed.frontendEvents) {
              preservedFrontendEvents = rawParsed.frontendEvents;
              delete rawParsed.frontendEvents;
              functionResponseContent = JSON.stringify(rawParsed);
            }
          } catch { /* ignore parse errors — will be handled later */ }

          if (/^computer[-_]input$/.test(functionName)) conversationContext.computerImages = [];

          // Keep model images out of the string/offload path. UI HTML remains unchanged.
          functionResponseContent = captureComputerImages(functionResponseContent, functionName, toolCall.id, conversationContext, saveBase64Image);

          // Extract and replace images to prevent context window overflow
          const { modifiedResult, images } = extractAndReplaceImages(functionResponseContent, toolCall.id);
          if (images.length > 0) {
            console.log(`Extracted ${images.length} image(s) from ${functionName} tool result`);
            functionResponseContent = modifiedResult;

            // Send images via SSE events
            images.forEach((image) => {
              sendEvent('image_generated', {
                assistantMessageId: turn.assistantMessageId,
                toolCallId: toolCall.id,
                imageId: image.id,
                imageData: image.data,
                index: image.index,
              });
            });
          }

          // Offload large data to prevent context window overflow.
          // The artifact-chat skip was removed in favor of teaching Annie
          // to use query_data + slice/search to retrieve the verbatim
          // strings she needs for edit_file. The system prompt explains
          // the workflow; the artifact specialty now includes query_data.
          const { modifiedResult: dataOffloadedResult, offloadedData } = offloadLargeData(
            functionResponseContent,
            toolCall.id,
            conversationContext,
            50000 // 50000 character threshold - only very large content gets offloaded
          );
          if (offloadedData.length > 0) {
            console.log(`[Data Offload] Offloaded ${offloadedData.length} large data field(s) from ${functionName} tool result`);

            // Send full content to frontend for display, but use offloaded version for LLM context
            // This way the user can see the full content, but LLM doesn't get overwhelmed
            offloadedData.forEach((data) => {
              const fullContent = conversationContext.preservedContent[data.id];
              sendEvent('data_content', {
                assistantMessageId: turn.assistantMessageId,
                toolCallId: toolCall.id,
                dataId: data.id,
                fullContent: fullContent,
                size: data.size,
                path: data.path,
                summary: data.summary || null,
              });
            });

            functionResponseContent = dataOffloadedResult;

            // Send data offload notification
            sendEvent('data_offloaded', {
              assistantMessageId: turn.assistantMessageId,
              toolCallId: toolCall.id,
              offloadedCount: offloadedData.length,
              totalSize: offloadedData.reduce((sum, d) => sum + d.size, 0),
              message: `Offloaded ${offloadedData.length} large data field(s) to prevent context bloat`,
            });
          }

          // Hard cap on tool result size to prevent context window overflow.
          // offloadLargeData above moves single fields over 50k; a result can
          // still exceed the cap through many medium fields (an agnt_chat
          // reply carries the other agent's answer plus every tool result it
          // produced). Over the cap the whole result is stored where
          // query_data reads it and the model gets a shortened view plus the
          // reference; nothing is dropped and the tool's own success/error
          // verdict is kept (#115). See orchestrator/toolResultCap.js.
          // Reference-material tools get a 16k view; verbatim tools keep the
          // user's cap (toolResultCap.js REFERENCE_VIEW_CHARS).
          const MAX_TOOL_RESULT_CHARS = toolResultCapFor(functionName, toolOutputCap);
          if (functionResponseContent.length > MAX_TOOL_RESULT_CHARS) {
            const originalSize = functionResponseContent.length;
            functionResponseContent = capToolResult(functionResponseContent, {
              cap: MAX_TOOL_RESULT_CHARS,
              functionName,
              toolCallId: toolCall.id,
              conversationContext,
              summarize: generateDataSummary,
            });
            console.log(`[Context Protection] ${functionName} result (${originalSize} chars) over the ${MAX_TOOL_RESULT_CHARS}-char cap: stored in full, ${functionResponseContent.length}-char view sent`);
          }

          // Parse and validate response
          try {
            toolCallResult = JSON.parse(functionResponseContent);

            if (toolCallResult && toolCallResult.success === false) {
              toolCallError = toolCallResult.error || 'Tool execution returned failure status';
              console.warn(`Tool ${functionName} returned failure:`, toolCallError);
            }
          } catch (parseError) {
            toolCallError = `Failed to parse tool response: ${parseError.message}`;
            console.error(`Tool response parsing failed for ${functionName}:`, parseError);

            // Enhanced recovery strategies (from streamHandler)
            let recoveredContent = null;

            try {
              const cleanedContent = functionResponseContent.replace(/[\x00-\x1F\x7F]/g, (match) => {
                const charCode = match.charCodeAt(0);
                switch (charCode) {
                  case 9:
                  case 10:
                  case 13:
                    return ' ';
                  default:
                    return '';
                }
              });

              recoveredContent = JSON.parse(cleanedContent);
              console.log(`Tool ${functionName} response recovered by removing control characters`);
            } catch (cleanError) {
              try {
                const jsonMatch = functionResponseContent.match(/\{[\s\S]*\}/);
                if (jsonMatch) {
                  const extractedJson = jsonMatch[0].replace(/[\x00-\x1F\x7F]/g, (match) => {
                    const charCode = match.charCodeAt(0);
                    switch (charCode) {
                      case 9:
                      case 10:
                      case 13:
                        return ' ';
                      default:
                        return '';
                    }
                  });
                  recoveredContent = JSON.parse(extractedJson);
                  console.log(`Tool ${functionName} response recovered by extracting JSON`);
                }
              } catch (extractError) {
                console.log(`Tool ${functionName} response could not be recovered, creating safe wrapper`);
              }
            }

            if (recoveredContent) {
              toolCallResult = recoveredContent;
              functionResponseContent = JSON.stringify(recoveredContent);
              toolCallError = null;
            } else {
              const safeRawOutput =
                functionResponseContent.length > 1000
                  ? functionResponseContent.substring(0, 1000) + '...[truncated for safety]'
                  : functionResponseContent;

              toolCallResult = {
                success: false,
                error: 'Tool response contained malformed JSON that could not be recovered',
                parse_error: parseError.message,
                raw_output_preview: safeRawOutput.replace(/[\x00-\x1F\x7F]/g, ''),
                recoverable: true,
                suggestion: `The ${functionName} tool returned malformed JSON. The system attempted recovery but was unable to parse the response. The task will continue with this error noted.`,
                recovery_attempted: true,
              };

              functionResponseContent = JSON.stringify(toolCallResult);
              console.log(`Tool ${functionName} response wrapped safely after failed recovery attempts`);
            }
          }
          } catch (executionError) {
            if (executionError.code === 'operation_uncertain') {
              streamAbortController.abort(executionError);
              throw executionError;
            }
            toolCallError = `Tool execution failed: ${executionError.message}`;
            console.error(`Tool execution error for ${functionName}:`, executionError);

            toolCallResult = {
              success: false,
              error: toolCallError,
              recoverable: true,
              suggestion: `The ${functionName} tool encountered an error. You may want to try a different approach or check the parameters.`,
            };
            functionResponseContent = JSON.stringify(toolCallResult);
          }
        } // End of async/sync tool execution if-else

        // Store execution details
        toolExecutionDetails.push({
          name: functionName,
          arguments: functionArgs,
          response: functionResponseContent,
          result: toolCallResult,
          error: toolCallError,
        });

        allToolCallsForLogging.push({
          name: functionName,
          args: functionArgs,
          result: toolCallResult,
          error: toolCallError,
        });

        // Update tool execution record
        if (currentToolExecutionId) {
          try {
            const toolStatus = toolCallError ? 'failed' : 'completed';
            await AgentExecutionModel.updateToolExecution(
              currentToolExecutionId,
              toolStatus,
              toolCallResult,
              toolCallError,
              0 // credits calculated based on duration
            );
          } catch (toolUpdateError) {
            console.error('[Agent Execution] Failed to update tool execution record:', toolUpdateError);
          }
        }

        // Send frontend events if they exist (for tool chat)
        // Use preserved events (captured before offloading) to avoid DATA_REF placeholders
        const frontendEventsToSend = preservedFrontendEvents || (toolCallResult && toolCallResult.frontendEvents);
        if (frontendEventsToSend) {
          console.log(`[Orchestrator] ${functionName} dispatching ${frontendEventsToSend.length} frontend event(s):`, frontendEventsToSend.map(e => e.type).join(', '));
          frontendEventsToSend.forEach((event) => {
            sendEvent('frontend_event', {
              assistantMessageId: turn.assistantMessageId,
              eventType: event.type,
              eventData: event.data,
            });
            // Window-scoped events (tours, app background) must reach every tab
            // the user has open, not just the SSE-originating one. Mirror them
            // over socket.io so a tab that's only listening to broadcasts (chat
            // sent from a different window, etc.) still applies the effect.
            // The list lives in orchestrator/globalFrontendEvents.js so it is
            // extended in one place instead of three.
            if (userId && isGlobalFrontendEvent(event.type)) {
              try {
                broadcastToUser(userId, event.type, {
                  ...event.data,
                  conversationId,
                  chatType,
                  timestamp: Date.now(),
                });
                console.log(`[Orchestrator] mirrored ${event.type} to socket.io for user ${userId}`);
              } catch (broadcastErr) {
                console.warn('[Orchestrator] socket.io tutorial broadcast failed:', broadcastErr.message);
              }
            }
          });
        }

        // Strip frontendEvents from toolCallResult before tool_end — they are already
        // dispatched via frontend_event SSEs above. Keeping them in tool_end causes
        // double-processing in handleToolAction, and the offloaded/DATA_REF'd versions
        // would overwrite the widget with placeholder strings instead of actual source code.
        if (toolCallResult && toolCallResult.frontendEvents) {
          delete toolCallResult.frontendEvents;
        }

        sendEvent('tool_end', { assistantMessageId: turn.assistantMessageId, toolCall: { id: toolCall.id, name: functionName, result: toolCallResult, error: toolCallError } });

        return {
          tool_call_id: toolCall.id,
          role: 'tool',
          name: functionName,
          content: functionResponseContent,
        };
    };

    const eagerToolRuns = createEagerToolRuns((toolCall) =>
      // The execution record is created asynchronously at turn start; a
      // tool that runs before it resolves would go unrecorded.
      agentExecutionPromise.then(() => runToolCall(toolCall)),
    );

    // Tool-call chunks from any streaming call in this turn. `tool_call_delta`
    // draws the card (once per id); `tool_call_complete` starts the run.
    // A `status` chunk is what a local model app is doing before or between
    // its output (starting, opening a session, calling a tool).
    const announceToolCallChunk = (chunk) => {
      if (chunk.type === 'status') {
        if (chunk.text) sendEvent('provider_status', { assistantMessageId: turn.assistantMessageId, text: chunk.text });
        return;
      }
      const tc = chunk.toolCall;
      if (!tc?.id || !tc?.function?.name) return;
      if (chunk.type === 'tool_call_delta') {
        if (!openToolCalls.has(tc.id)) {
          sendEvent('tool_pending', { assistantMessageId: turn.assistantMessageId, toolCall: { id: tc.id, name: tc.function.name } });
        }
      } else if (chunk.type === 'tool_call_complete') {
        if (streamAbortController.signal.aborted) return;
        if (eagerToolRuns.start(tc)) {
          console.log(`[Tool Loop] Started ${tc.function.name} while the model is still streaming`);
        }
      }
    };

    // The round's view of one call: the run already in flight, or a fresh
    // one. A duplicate (same name + arguments re-streamed under a new id)
    // reuses the first run's result re-keyed to the id the model now holds.
    const claimToolRun = async (toolCall) => {
      const claimed = eagerToolRuns.claim(toolCall.id);
      if (!claimed) return runToolCall(toolCall);
      const functionName = toolCall.function.name;
      const result = await claimed.promise;
      if (result && result.__eagerRunError) {
        const message = `Tool execution failed: ${result.__eagerRunError?.message || result.__eagerRunError}`;
        console.error(`[Tool Loop] Eager run of ${functionName} threw:`, result.__eagerRunError);
        sendEvent('tool_end', { assistantMessageId: turn.assistantMessageId, toolCall: { id: toolCall.id, name: functionName, error: message } });
        return { tool_call_id: toolCall.id, role: 'tool', name: functionName, content: JSON.stringify({ success: false, error: message, recoverable: true }) };
      }
      if (claimed.duplicateOf === null) return result;
      console.log(`[Tool Loop] ${functionName} ${toolCall.id} duplicates ${claimed.duplicateOf}; reusing its result`);
      let args;
      try { args = JSON.parse(toolCall.function.arguments); } catch { args = toolCall.function.arguments; }
      let parsed;
      try { parsed = JSON.parse(result.content); } catch { parsed = result.content; }
      const error = parsed && typeof parsed === 'object' && parsed.success === false ? (parsed.error || 'Tool execution returned failure status') : null;
      sendEvent('tool_start', { assistantMessageId: turn.assistantMessageId, toolCall: { id: toolCall.id, name: functionName, args } });
      sendEvent('tool_end', { assistantMessageId: turn.assistantMessageId, toolCall: { id: toolCall.id, name: functionName, result: parsed, error } });
      return { ...result, tool_call_id: toolCall.id };
    };

    // Runs the round never claimed: the adapter dropped the call after it
    // was started. The work happened; settle it inside the turn.
    const settleUnclaimedEagerRuns = async () => {
      const unclaimed = eagerToolRuns.drain();
      if (unclaimed.length === 0) return;
      console.warn(`[Tool Loop] ${unclaimed.length} eager tool run(s) were never claimed by a round: ${unclaimed.map((u) => u.id).join(', ')}`);
      await Promise.all(unclaimed.map((u) => u.promise));
    };

    // The streaming chunk handler is factored out so failover can reuse it
    // across provider tiers. NOTE: the adapter returns recoveredFromError after
    // streaming content only when the provider's usage allowance ran out
    // mid-round; otherwise a failed tier streamed nothing, so failover is clean.
    // Either way the reply kept is the tier that served the round.
    
  Object.assign(turn, { toolExecutionDetails, asyncToolsGloballyDisabled, stripAsyncControlParams, asyncQueuedFingerprints, syncStartedFingerprints, runToolCall, eagerToolRuns, announceToolCallChunk, claimToolRun, settleUnclaimedEagerRuns });
}
