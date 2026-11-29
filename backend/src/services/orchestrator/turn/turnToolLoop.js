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

export async function runTurnToolLoop(turn) {
  const { userId, authToken, chatType, managedAsyncCallbacks, config, streamAbortController, conversationId, sendEvent, openToolCalls, conversationContext, tokenAccumulator, manageKeepingTurnContext, agentMeta, accumulateUsage, toolExecutionDetails, asyncToolsGloballyDisabled, stripAsyncControlParams, asyncQueuedFingerprints, syncStartedFingerprints, announceToolCallChunk, claimToolRun, settleUnclaimedEagerRuns, streamAcrossChain, onStreamChunk, runToolCall, eagerToolRuns, __emitManifestForServedProvider, runtime } = turn;
while (turn.toolCalls && turn.toolCalls.length > 0 && turn.currentRound < config.maxToolRounds && !streamAbortController.signal.aborted) {
      turn.currentRound++;
      console.log(`[Tool Loop] Round ${turn.currentRound}: Executing ${turn.toolCalls.length} tool(s)`);

      if (!asyncToolsGloballyDisabled) {
        for (const tc of turn.toolCalls) {
          try {
            const args = JSON.parse(tc.function.arguments);
            if (args && args._executeAsync === true) {
              asyncQueuedFingerprints.add(
                `${tc.function.name}::${JSON.stringify(stripAsyncControlParams(args))}`
              );
            }
          } catch {
            // Per-call parse error is reported separately downstream.
          }
        }
      }

      // Preserve emission order through async gates/recording as well as the
      // native operation lane. Non-computer tools retain normal parallelism.
      const toolPromises = mapOrderedComputerCalls(turn.toolCalls, claimToolRun);
      const toolResponses = await Promise.all(toolPromises);
      await settleUnclaimedEagerRuns();
      asyncQueuedFingerprints.clear();
      syncStartedFingerprints.clear();
      // A discover_tools load in a deferred conversation is recorded on its
      // result, once; every later request renders it from that record.
      const deferredCatalog = conversationContext._deferredToolCatalog;
      const ledgerToolResponses = Array.isArray(deferredCatalog)
        ? toolResponses.map((result) => attachToolLoad(result, deferredCatalog))
        : toolResponses;
      for (const result of ledgerToolResponses) {
        for (const name of result?.[TOOL_LOAD_FIELD]?.names || []) {
          (conversationContext._loadedToolNames ||= new Set()).add(name);
        }
      }
      const formattedToolResponses = turn.adapter.formatToolResults(ledgerToolResponses);
      turn.messages.push(...formattedToolResponses);

      // Drain any user steers that arrived during this round and append them
      // to the last tool-result message. The model picks them up on the next
      // LLM call without us starting a new turn.
      const steerText = drainSteer(conversationId);
      if (steerText) {
        const steerShape = applySteerAsUserTurn(turn.messages, steerText);
        // Carry the OUTGOING message id so the client can seal that bubble
        // (clear its spinner) before the continuation bubble opens below.
        sendEvent('steering_applied', {
          content: steerText,
          round: turn.currentRound,
          assistantMessageId: turn.assistantMessageId,
        });
        console.log(`[Steering] Applied steer at round ${turn.currentRound} (${steerText.length} chars, shape=${steerShape})`);
      }

      // Send tool execution summary for this round
      sendEvent('tool_executions', { assistantMessageId: turn.assistantMessageId, tool_executions: toolExecutionDetails, round: turn.currentRound });

      // Split the assistant turn at the steer seam.
      //
      // A turn used to stream into exactly ONE bubble for its entire life, so
      // every delta produced AFTER a steer was appended to a bubble that
      // already sat ABOVE the steer message in the ordered transcript. The
      // steer therefore appeared to land after the very work it caused.
      // Minting a new id makes all subsequent content_delta / tool_start /
      // tool_end / final_content events land in a fresh bubble BELOW the steer.
      //
      // Ordering matters: this runs AFTER tool_executions so that round's
      // summary still attaches to the bubble that actually produced it.
      if (steerText) {
        turn.assistantMessageId = openSteerContinuation(sendEvent, { round: turn.currentRound, agentMeta });
      }

      // ---- Terminal floor pass -------------------------------------------
      // mention_agent hands the floor to another participant. Once it has
      // executed (its tool_result is already in `messages` and its tool_end
      // already streamed to the frontend), this speaker's turn is OVER: no
      // follow-up LLM round, no summary. Enforced here rather than trusted
      // to the prompt — the model cannot babble past a handoff it can no
      // longer continue.
      if (turn.toolCalls.some((tc) => tc.function?.name === 'mention_agent')) {
        turn.floorPassed = true;
        turn.segmentStopReason = 'handoff';
        console.log(`[Floor] mention_agent executed in round ${turn.currentRound} — ending turn, floor passes`);
        sendEvent('floor_passed', { assistantMessageId: turn.assistantMessageId, round: turn.currentRound });
        break;
      }

      // ---- Checkpoint: wait for the person -------------------------------
      // task_checkpoint shows a plan / draft / run / final review and waits
      // for the person's decision. Once its card has streamed, the turn is
      // OVER: the model cannot act on something nobody approved yet. The
      // decision arrives as the person's next message. Reuses the floor-pass
      // gate so no follow-up summary or continuation nudge runs after it, but
      // keeps segmentStopReason at 'response_ended': waiting for the person is
      // a normal end of turn (durable segments accept only normal ends).
      if (turn.toolCalls.some((tc) => tc.function?.name === 'task_checkpoint')) {
        turn.floorPassed = true;
        // No new stream event: the card is drawn from this tool's own tool_end.
        console.log(`[Checkpoint] task_checkpoint executed in round ${turn.currentRound} — ending turn, waiting for the person`);
        break;
      }

      // Dynamic tool loading: check if discover_tools requested new categories
      if (conversationContext._requestedToolCategories && conversationContext._requestedToolCategories.size > 0) {
        try {
          const { getToolsForCategories } = await import('../toolSelector.js');
          const { getPluginToolIndex, pluginToolsByCategory } = await import('../pluginToolIndex.js');
          // The same registry the turn's own surface uses (chatConfigs
          // turnToolRegistry): this user's tools, their async-tools setting,
          // and no Main-chat-only tools outside the Main chat.
          const allSchemas = await (await import('../chatConfigs.js')).turnToolRegistry(conversationContext);
          const pluginTools = pluginToolsByCategory(await getPluginToolIndex(conversationContext.userId));
          let newSchemas = getToolsForCategories(allSchemas, conversationContext._requestedToolCategories, { pluginTools });
          // A discover_tools load must never step over the channel's ceiling.
          // The ceiling is what the user permitted (see chatConfigs
          // resolveToolCeiling / restricted saved agents); without this filter
          // the model could recover, by category, every tool the user had
          // deliberately unchecked — and a restricted agent could load past
          // its own declared assignedTools boundary.
          const toolCeiling = conversationContext._toolCeiling;
          if (toolCeiling instanceof Set) {
            const before = newSchemas.length;
            newSchemas = newSchemas.filter((s) => toolCeiling.has(s.function?.name));
            if (before !== newSchemas.length) {
              console.log(`[ToolSelector] Ceiling withheld ${before - newSchemas.length} tool(s) from discover_tools load`);
            }
          }
          let addedCount = 0;
          if (!conversationContext._loadedToolNames) {
            conversationContext._loadedToolNames = new Set();
          }
          for (const schema of newSchemas) {
            const schemaName = schema.function?.name;
            if (schemaName) conversationContext._loadedToolNames.add(schemaName);
            if (!turn.finalToolSchemas.some((s) => s.function?.name === schemaName)) {
              turn.finalToolSchemas.push(schema);
              addedCount++;
              // APPEND to the pin (never insert). The cached prompt prefix is
              // preserved up to the append point; re-ordering would invalidate
              // the whole cached tools block instead of just extending it.
              if (Array.isArray(conversationContext._pinnedToolNames) && schemaName) {
                conversationContext._pinnedToolNames.push(schemaName);
              }
              // Register the append in the discovery-path order log too so
              // the NEXT turn emits this tool at the same position instead of
              // re-sorting it into registry order (which would invalidate the
              // cached prompt prefix).
              if (
                Array.isArray(conversationContext._toolOrder) &&
                schemaName &&
                !conversationContext._toolOrder.includes(schemaName)
              ) {
                conversationContext._toolOrder.push(schemaName);
              }
            }
          }
          // Track newly loaded groups
          if (!conversationContext._loadedToolGroups) {
            conversationContext._loadedToolGroups = new Set();
          }
          for (const cat of conversationContext._requestedToolCategories) {
            conversationContext._loadedToolGroups.add(cat);
          }
          console.log(`[ToolSelector] Dynamically loaded ${addedCount} new tools from categories: ${[...conversationContext._requestedToolCategories].join(', ')}`);
          conversationContext._requestedToolCategories.clear();
        } catch (dynamicLoadErr) {
          console.error('[ToolSelector] Failed to dynamically load tools:', dynamicLoadErr);
        }
      }

      if (turn.localContextBudget) {
        // Discovery can append an entire category mid-turn, and the user may
        // reload the model with a smaller window. Re-budget both before reuse.
        const { localInference } = await import('../../localModels/index.js');
        turn.localContextBudget = await localInference.measure(turn.model, turn.messages, turn.finalToolSchemas, turn.normalizedProvider);
        const capped = capToolsToBudget(turn.finalToolSchemas, {
          budgetTokens: getLocalToolBudget(turn.model, turn.localContextBudget, turn.messages),
          hardTokenLimit: true,
          pinnedNames: conversationContext._pinnedToolNames,
          loadedToolNames: conversationContext._loadedToolNames,
        });
        turn.finalToolSchemas = capped.schemas;
        conversationContext.finalToolSchemas = turn.finalToolSchemas;
        conversationContext._pinnedToolNames = capped.pinnedNames;
      }

      // Retroactively compact bloated tool messages from earlier rounds
      // before re-counting tokens. (See universal-chat entry point for
      // the longer rationale.) Within a tool loop this is the layer that
      // rescues the conversation if a tool result in *this* round dumped
      // more bytes than the per-tool offload caught.
      const loopCompacted = compactMessageHistory(turn.messages, conversationContext);
      if (loopCompacted.compactedCount > 0) {
        console.log(
          `[History Compact] Tool loop reduced ${loopCompacted.compactedCount} ` +
          `tool message(s) by ${loopCompacted.compactedBytes} chars`
        );
        turn.messages = loopCompacted.messages;
      }

      // Apply context management before next LLM call — but only if critically close
      // to the limit. Within a single turn's tool loop, the message prefix should stay
      // stable to preserve prompt cache hits. Between turns, the prefix changes anyway.
      //
      // The gate must be compared against the ORIGINAL request size, not
      // the managed one — otherwise a successful reduction (e.g.,
      // 390k → 127k) appears "below the gate" in its managed form and we
      // throw the reduction away, sending the original 390k to the
      // provider, which rejects it. The original utilization tells us
      // whether management was genuinely needed.
      //
      // Codex Responses (chatgpt.com/backend-api/codex/responses) sends
      // store: false stateless requests with no prompt cache to preserve;
      // it also replays encrypted reasoning blobs every turn that count
      // against the window. Never revert reductions for Codex.
      let loopContextResult = manageContext(turn.messages, turn.model, turn.finalToolSchemas, turn.normalizedProvider, {
        ...turn.localContextBudget,
        calibration: Math.max(turn.localContextBudget?.calibration || 1, conversationContext._estimateCalibration || 1),
        evictedUnits: conversationContext._evictedUnits || 0,
      });
      loopContextResult = manageKeepingTurnContext(loopContextResult, conversationContext._evictedUnits || 0);
      conversationContext._evictedUnits = loopContextResult.evictedUnits || 0;
      const cacheGate = 0.95;
      const originalRequestTokens = loopContextResult.originalTokens + loopContextResult.toolTokens;
      const originalUtilization = loopContextResult.contextWindow > 0
        ? (originalRequestTokens / loopContextResult.contextWindow)
        : 0;
      // A standing eviction watermark is the conversation's persistent state,
      // not a minor truncation — reverting it mid-turn would flip the prefix
      // between the evicted view (turn start) and the full view (tool rounds),
      // breaking the cache twice per round AND risking the provider wall.
      const canRevert = turn.normalizedProvider !== 'openai-codex' && !turn.localContextBudget
        && originalUtilization < cacheGate
        && loopContextResult.wasManaged
        && !(loopContextResult.evictedUnits > 0);
      if (canRevert) {
        // Original already fit comfortably; reduction was minor truncation.
        // Revert to preserve the cache prefix for the next turn.
        console.log(`[Cache] Skipping context management in tool loop to preserve cache (original utilization: ${(originalUtilization * 100).toFixed(1)}%, gate: ${(cacheGate * 100).toFixed(0)}%)`);
        loopContextResult = { ...loopContextResult, wasManaged: false, messages: turn.messages };
      } else if (loopContextResult.wasManaged) {
        // Reduction was required to fit the window; sacrifice cache for
        // correctness. (For Codex, also: no cache exists to preserve.)
        console.log(`[Cache] Keeping context-managed messages (original utilization: ${(originalUtilization * 100).toFixed(1)}%, provider: ${turn.normalizedProvider})`);
      }
      if (loopContextResult.wasManaged) {
        console.log(`[Tool Loop] Context managed: ${loopContextResult.originalTokens} -> ${loopContextResult.managedTokens} tokens`);
        // Do NOT reassign `messages` — the next adapter call below reads
        // loopContextResult.messages directly, and `messages` must stay
        // intact so the full ledger is persisted to full_history.
        sendEvent('context_managed', {
          originalTokens: loopContextResult.originalTokens,
          managedTokens: loopContextResult.managedTokens,
          tokenLimit: loopContextResult.tokenLimit,
          round: turn.currentRound,
        });
      }

      // Emit updated context status so the UI reflects the growing message
      // history after each tool round (user sees tool_result bytes added).
      // RAW, exactly like the turn-start event above — a turn whose rounds were
      // reported in different units would draw a step change in the per-round
      // chart that no request actually made.
      const loopDisplayCal = conversationContext._estimateCalibration > 1
        ? conversationContext._estimateCalibration
        : 1;
      conversationContext._turnRound = (conversationContext._turnRound || 1) + 1;
      sendEvent('context_status', {
        round: conversationContext._turnRound,
        unit: TOKEN_UNIT_RAW,
        calibration: loopDisplayCal,
        currentTokens: loopContextResult.totalRequestTokens,
        tokenLimit: loopContextResult.contextWindow,
        utilizationPercent: (loopContextResult.totalRequestTokens / loopContextResult.contextWindow) * 100,
        model: turn.model,
        messagesCount: loopContextResult.messages.length,
        breakdown: {
          systemTokens: loopContextResult.systemTokens,
          toolTokens: loopContextResult.toolTokens,
          messagesTokens: loopContextResult.messagesTokens,
          outputBufferTokens: loopContextResult.outputBufferTokens,
          totalRequestTokens: loopContextResult.totalRequestTokens,
          calibration: loopDisplayCal,
          residualDrift: conversationContext._residualDrift ?? null,
        },
      });

      // Make next LLM call with streaming to get response to tool results
      console.log(`[Tool Loop] Round ${turn.currentRound}: Calling LLM for response to tool results`);
      const { result: nextResponse } = await streamAcrossChain(
        loopContextResult.messages,
        turn.finalToolSchemas,
        (chunk) => {
          // Stream content and tool calls in real-time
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
        },
      );

      turn.responseMessage = nextResponse.responseMessage;
      turn.toolCalls = nextResponse.toolCalls;
      accumulateUsage(nextResponse.usage);
      // Leftover error after the correction we actually applied. Must be
      // measured BEFORE the fold below, which overwrites that correction.
      {
        const residual = computeResidualDrift(
          conversationContext._estimateCalibration, nextResponse.usage, loopContextResult.totalRequestTokens);
        if (residual != null) {
          conversationContext._residualDrift =
            conversationContext._residualDrift == null
              ? residual
              : conversationContext._residualDrift * 0.5 + residual * 0.5;
        }
      }
      conversationContext._estimateCalibration = updateEstimateCalibration(
        conversationContext._estimateCalibration,
        nextResponse.usage,
        loopContextResult.totalRequestTokens
      );
      if (conversationContext._estimateCalibration > 0) {
        recordCalibration(turn.normalizedProvider, turn.model, conversationContext._estimateCalibration);
      }

      // If the adapter recovered from an error (e.g. 429 rate limit), the error
      // message was returned as responseMessage.content but was never streamed
      // via onChunk. Send it to the frontend now so the user sees the error.
      //
      // CRITICAL: extract text properly. Earlier this code did
      // `JSON.stringify(responseMessage.content)` which serialized Anthropic
      // array shapes verbatim — the user saw raw `[{"type":"text",...}]` in
      // chat. Use extractDisplayText so arrays unwrap correctly, and
      // scrubEmptyPlaceholder so the bookkeeping placeholder
      // ("[The model returned an empty response.]") never reaches the UI.
      if (nextResponse.recoveredFromError && turn.responseMessage.content) {
        const extracted = extractDisplayText(turn.responseMessage.content);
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
            `round=${turn.currentRound} chatType=${chatType} recoveredError="${nextResponse.recoveredError || 'unknown'}" ` +
            `→ suppressing empty/error placeholder from chat stream`
          );
        }
      }

      safePushAssistantMessage(turn.messages, turn.responseMessage);

      // Pause, not finish: no tool calls, but the text is a status line rather
      // than an answer. Send the nudge WITH tools so the model can resume the
      // work; if it answers in full instead, the loop ends on real content.
      // Each nudge is another model call, so it counts as a round.
      while (
        continuationGuardsApply(turn.normalizedProvider) &&
        (!turn.toolCalls || turn.toolCalls.length === 0) &&
        !turn.floorPassed &&
        !streamAbortController.signal.aborted &&
        turn.continuationNudges < MAX_CONTINUATION_NUDGES &&
        turn.currentRound < config.maxToolRounds &&
        isNonTerminalStatus(scrubEmptyPlaceholder(extractDisplayText(turn.responseMessage.content)))
      ) {
        turn.continuationNudges++;
        turn.currentRound++;
        console.log(
          `[Tool Loop] Round ${turn.currentRound}: response was a status line with no tool call; ` +
          `nudging to continue (${turn.continuationNudges}/${MAX_CONTINUATION_NUDGES})`
        );
        turn.messages.push({ role: 'user', content: CONTINUATION_NUDGE_TEXT });

        const nudgeCompacted = compactMessageHistory(turn.messages, conversationContext);
        if (nudgeCompacted.compactedCount > 0) {
          turn.messages = nudgeCompacted.messages;
        }
        const nudgeContext = manageKeepingTurnContext(manageContext(turn.messages, turn.model, turn.finalToolSchemas, turn.normalizedProvider, {
          ...turn.localContextBudget,
          calibration: Math.max(turn.localContextBudget?.calibration || 1, conversationContext._estimateCalibration || 1),
          evictedUnits: conversationContext._evictedUnits || 0,
        }), conversationContext._evictedUnits || 0);
        conversationContext._evictedUnits = nudgeContext.evictedUnits || 0;

        const { result: nudgedResponse } = await streamAcrossChain(
          nudgeContext.messages,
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

        turn.responseMessage = nudgedResponse.responseMessage;
        turn.toolCalls = nudgedResponse.toolCalls;
        accumulateUsage(nudgedResponse.usage);
        {
          const residual = computeResidualDrift(
            conversationContext._estimateCalibration, nudgedResponse.usage, nudgeContext.totalRequestTokens);
          if (residual != null) {
            conversationContext._residualDrift =
              conversationContext._residualDrift == null
                ? residual
                : conversationContext._residualDrift * 0.5 + residual * 0.5;
          }
        }
        conversationContext._estimateCalibration = updateEstimateCalibration(
          conversationContext._estimateCalibration,
          nudgedResponse.usage,
          nudgeContext.totalRequestTokens
        );
        if (conversationContext._estimateCalibration > 0) {
          recordCalibration(turn.normalizedProvider, turn.model, conversationContext._estimateCalibration);
        }
        safePushAssistantMessage(turn.messages, turn.responseMessage);
      }

      // Log what happened in this round
      if (turn.toolCalls && turn.toolCalls.length > 0) {
        console.log(`[Tool Loop] Round ${turn.currentRound}: LLM made ${turn.toolCalls.length} more tool call(s), continuing loop`);
      } else {
        console.log(`[Tool Loop] Round ${turn.currentRound}: LLM provided final response, ending loop`);
      }
    }

    // The loop's guard is `!signal.aborted`. When Stop fires, every tool call
    // the client has a card for and no result for would spin forever — in the
    // live tab and, once autosaved, on every reload. messageSanitizers already
    // injects the cancelled result into the MODEL's history; this is the same
    // fact told to the CLIENT.
    //
    // The ledger, not `toolCalls`, decides what is open: `toolCalls` is only
    // assigned when a stream COMPLETES, but cards are drawn by tool_pending as
    // each call is announced mid-stream. Abort during that announcement and
    // the cards exist while `toolCalls` is still empty (#88).
    //
    // Runs started eagerly during the aborted stream are real work with a real
    // result on the way; let them land first so only calls that never ran are
    // told they were interrupted.
    await settleUnclaimedEagerRuns();
    if (streamAbortController.signal.aborted && openToolCalls.size > 0) {
      const settled = openToolCalls.size;
      for (const event of openToolCalls.interruptionEvents(turn.assistantMessageId)) {
        sendEvent('tool_end', event);
      }
      console.log(`[Tool Loop] Aborted with ${settled} open tool call(s); settled as interrupted`);
    }

    // The between-rounds drain only fires when there's a next round. If the
    // turn ended on a final response (no more tool calls), any steer queued
    // during that final stream is still parked. Clear it here so the
    // frontend's auto-fire (which resends the steer text as a fresh user
    // turn) doesn't double-apply on the next POST.
    if (drainSteer(conversationId)) {
      console.log(`[Steering] Cleared leftover steer for ${conversationId} (turn ended without drain — frontend will auto-fire)`);
    }

    // Exhausted means the loop stopped with tool calls still PENDING. Comparing
    // the round count alone reported a zero-round budget (runtime.limits
    // .maxToolRounds = 0, the realtime profile) as exhausted on every turn,
    // including turns that never asked for a tool.
    if (turn.toolCalls && turn.toolCalls.length > 0 && turn.currentRound >= config.maxToolRounds) {
      turn.segmentStopReason = 'segment_budget';
      console.warn(`[Tool Loop] Maximum rounds (${config.maxToolRounds}) reached, forcing completion`);
      sendEvent('error', {
        error: `Maximum tool call rounds (${config.maxToolRounds}) reached. Stopping to prevent infinite loop.`,
      });
    }

    await managedAsyncCallbacks?.settle?.();

    // Extract final content — always extract text from content arrays.
    // scrubEmptyPlaceholder collapses the bookkeeping placeholder to ''; the
    // safety-net follow-up below will then trigger a real summary turn.
    turn.finalContentForLogging = scrubEmptyPlaceholder(extractDisplayText(turn.responseMessage.content));

    // Safety net: if tool loop ran but final response has no text content,
    // make one more LLM call to generate a summary response.
    // NOT when the floor was passed — the turn deliberately ends on the
    // handoff; forcing a summary here would give the speaker an extra turn
    // and defeat the terminal-tool contract.
    // A status line that survived the in-loop nudges is treated the same as
    // no text: the user must get a real summary, never "(Continuing.)".
    // Scoped like the nudge - other providers' round-end logic is unchanged.
    const finalIsStatusOnly = continuationGuardsApply(turn.normalizedProvider) && isNonTerminalStatus(turn.finalContentForLogging);
    if (turn.currentRound > 0 && (!turn.finalContentForLogging || finalIsStatusOnly) && !turn.floorPassed) {
      console.log(
        finalIsStatusOnly
          ? '[Tool Loop] Final response was a status line with no tool call, requesting a real summary'
          : '[Tool Loop] Final response had no text content after tool execution, requesting follow-up'
      );
      try {
        // Add a nudge message to prompt the LLM to summarize
        turn.messages.push({
          role: 'user',
          content: finalIsStatusOnly
            ? '[System: Your previous message was a status line, not a result. Please state, in full, what you found/did based on the tool results above and what remains.]'
            : '[System: Your previous response contained only tool calls with no text. Please provide a brief summary of what you found/did based on the tool results above.]',
        });

        const followUpCompacted = compactMessageHistory(turn.messages, conversationContext);
        if (followUpCompacted.compactedCount > 0) {
          console.log(
            `[History Compact] Follow-up reduced ${followUpCompacted.compactedCount} ` +
            `tool message(s) by ${followUpCompacted.compactedBytes} chars`
          );
          turn.messages = followUpCompacted.messages;
        }
        const followUpContext = manageKeepingTurnContext(manageContext(turn.messages, turn.model, turn.finalToolSchemas, turn.normalizedProvider, {
          ...turn.localContextBudget,
          calibration: Math.max(turn.localContextBudget?.calibration || 1, conversationContext._estimateCalibration || 1),
          evictedUnits: conversationContext._evictedUnits || 0,
        }), conversationContext._evictedUnits || 0);
        conversationContext._evictedUnits = followUpContext.evictedUnits || 0;
        // Do NOT reassign `messages` — the adapter call below reads
        // followUpContext.messages directly; `messages` must stay intact
        // for full_history persistence.
        const { result: followUpResponse } = await streamAcrossChain(
          followUpContext.messages,
          [], // No tools - force a text-only response
          (chunk) => {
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
            } else if (chunk.type === 'status') {
              announceToolCallChunk(chunk);
            }
          },
        );

        accumulateUsage(followUpResponse.usage);
        // Leftover error after the correction we actually applied. Must be
        // measured BEFORE the fold below, which overwrites that correction.
        {
          const residual = computeResidualDrift(
            conversationContext._estimateCalibration, followUpResponse.usage, followUpContext.totalRequestTokens);
          if (residual != null) {
            conversationContext._residualDrift =
              conversationContext._residualDrift == null
                ? residual
                : conversationContext._residualDrift * 0.5 + residual * 0.5;
          }
        }
        conversationContext._estimateCalibration = updateEstimateCalibration(
          conversationContext._estimateCalibration,
          followUpResponse.usage,
          followUpContext.totalRequestTokens
        );
      if (conversationContext._estimateCalibration > 0) {
        recordCalibration(turn.normalizedProvider, turn.model, conversationContext._estimateCalibration);
      }
        if (followUpResponse.responseMessage.content) {
          turn.finalContentForLogging = scrubEmptyPlaceholder(
            extractDisplayText(followUpResponse.responseMessage.content)
          );
          safePushAssistantMessage(turn.messages, followUpResponse.responseMessage);
        }
      } catch (followUpError) {
        console.error('[Tool Loop] Follow-up LLM call failed:', followUpError.message);
      }
    }

    // Send final content event. Final scrub here covers any code path that
    // set finalContentForLogging without going through extractDisplayText —
    // the placeholder must never reach the chat UI.
    sendEvent('final_content', {
      assistantMessageId: turn.assistantMessageId,
      content: scrubEmptyPlaceholder(turn.finalContentForLogging),
      usage: tokenAccumulator.totalTokens > 0 ? tokenAccumulator : undefined,
    });
}
