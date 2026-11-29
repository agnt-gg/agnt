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

async function storedTranscriptFor(priorContext, conversationId, userId) {
  if (Array.isArray(priorContext?.messages) && priorContext.messages.length > 0) {
    return priorContext.userId === userId ? priorContext.messages : null;
  }
  return loadStoredTranscript(conversationId, userId);
}

export async function runTurnContext(turn) {
  const { resolvedProvider, userId, authToken, files, chatType, originClientId, preparedHistory, context, config, originalMessages, message, agentId, agentContext, voiceMode, textMode, skillId, skillInstructions, skillName, skillDescription, skillAllowedTools, runtime, reasoningEnabled, reasoningValue, providerChain, messageInput, conversationId, userMessageId, sendEvent, unfirehoseSession, conversationContext, priorContext, tokenAccumulator, cacheRounds, latestUserMessage, resumedPrefix, seededCalibration, rawEnabledTools, requestHasPin, __routing, __dynamicRouting, workspaceHasAiOverride, persistDefaultNormalized, storedConvSettings, convSettings } = turn;
const { fileContext, imageData, savedFiles } = await processUploadedFiles(files, conversationId);

    // Send file processing event if files were uploaded
    if (files.length > 0) {
      sendEvent('files_processed', {
        fileCount: files.length,
        hasImages: imageData.length > 0,
        fileNames: files.map((f) => f.originalname),
      });
    }

    // Create agent execution record for tracking in Runs screen (non-blocking)
    // Track all chat types except suggestions (agent, orchestrator, workflow, goal, tool)
    // This DB write does NOT need to complete before streaming starts — fire and resolve in background
    const agentExecutionPromise = (chatType !== 'suggestions' && userId)
      ? (async () => {
          try {
            const initialPromptText = message || (originalMessages && originalMessages[originalMessages.length - 1]?.content) || '';
            const agentNameForExecution = agentContext?.name || (chatType === 'agent' ? 'Agent Chat' : chatType === 'orchestrator' ? 'Orchestrator' : chatType.charAt(0).toUpperCase() + chatType.slice(1));

            // PRD-122: stamp the run with its origin and (when nested) its
            // parent, so a subagent run is distinguishable from a
            // user-initiated one. `parentExecutionId` arrives via the handler
            // context when one run spawns another; a plain chat turn is a root.
            const parentExecutionId = context?.parentExecutionId || null;
            const rootExecutionId = parentExecutionId
              ? await AgentExecutionModel.getRootFor(parentExecutionId)
              : null;

            const execId = await AgentExecutionModel.create(
              userId,
              agentId || null,
              agentNameForExecution,
              conversationId,
              typeof initialPromptText === 'string' ? initialPromptText.substring(0, 500) : String(initialPromptText).substring(0, 500),
              resolvedProvider,
              turn.model,
              'running',
              // Record the surface verbatim. `chatType` is already exactly the
              // set in CHAT_SURFACE_ORIGINS; collapsing it to 'chat' here threw
              // away the only feature-attribution signal this table ever had.
              { parentExecutionId, rootExecutionId, origin: chatType }
            );

            turn.agentExecutionId = execId;
            conversationContext.executionId = execId;

            sendEvent('agent_execution_started', {
              executionId: turn.agentExecutionId,
              agentName: agentNameForExecution,
              chatType,
            });

            console.log(`[Agent Execution] Created execution ${turn.agentExecutionId} for ${chatType} chat`);
          } catch (execError) {
            console.error('[Agent Execution] Failed to create execution record:', execError);
          }
        })()
      : Promise.resolve();

    // client/adapter are LET so failover can rebuild them on a fallback tier.
    //
    // A FAILURE HERE MUST NOT BE FATAL. The failover chain can only roll over
    // from a throw that happens INSIDE runWithFallback, and every fallback
    // tier builds its client there (see runTierStream). The primary tier used
    // to build eagerly at this point instead, so a provider with NO stored
    // credential threw out here, was caught by the outer handler ~2000 lines
    // below, and reported a turn with status "completed", no usage, no cost
    // and no context manifest — a silently empty success.
    //
    // Measured 2026-08-10: a keyless `kimi` request did exactly that, while a
    // keyless `zai` request failed over to the next tier correctly. The
    // difference was only WHERE the credential failure surfaced — zai's key
    // exists and is rejected at request time (inside the chain), kimi's is
    // absent and threw at client construction (outside it). Same user-facing
    // fault, two different outcomes, which is the bug.
    //
    // The error is captured and re-thrown from inside runTierStream so the
    // primary tier fails over on exactly the same terms as every other tier.
    turn.client = null;
    turn.adapter = null;
    let primaryTierInitError = null;
    turn.localContextBudget = null;
    try {
      turn.client = await createLlmClient(turn.normalizedProvider, userId, { conversationId, authToken });
      turn.adapter = await createLlmAdapter(turn.normalizedProvider, turn.client, turn.model, { reasoningEnabled, reasoningValue, conversationId });
    } catch (initError) {
      primaryTierInitError = initError;
      console.warn(
        `[Chat] Could not initialise primary provider ${turn.normalizedProvider}: ${initError.message} ` +
        `— deferring to the failover chain (${providerChain.length - 1} fallback tier(s) configured)`
      );
    }

    // Store client in context. Null is already the initial value here, and
    // nothing between this point and runTierStream dereferences it.
    conversationContext.llmClient = turn.client;
    if (turn.normalizedProvider === 'openai' || turn.normalizedProvider === 'openai-codex') {
      conversationContext.openai = turn.client;
    }

    // Store image data in context for vision models
    if (imageData.length > 0) {
      conversationContext.imageData = imageData;
    }

    // Choose the tool-loading mode once, on a conversation's first turn, from
    // what the primary transport supports. A conversation that already has
    // turns keeps loading tools the way its cached prefix was built.
    //
    // NOTE: `messages` is not built until further down, so `hasPriorTurns` is
    // always false here and every conversation WITHOUT stored state chooses
    // fresh. That is the correct outcome, not an accident to fix: state is
    // restored from memory or disk for 24h (conversationStateStore), the
    // provider cache lives 1h, so a conversation with no state has no cached
    // prefix left to protect and should get the best mode available.
    //
    // The resident-surface profile is chosen with the mode and frozen with it:
    // a conversation choosing deferred gets the lean surface
    // (DEFERRED_MODE_RESIDENT_TOOLS); one restored with a mode keeps the
    // surface its cached prefix was built with (see the restore block).
    if (!conversationContext._toolLoadingMode) {
      const hasPriorTurns = turn.messages.some((m) => m?.role === 'assistant');
      conversationContext._toolLoadingMode = hasPriorTurns ? 'legacy' : chooseToolLoadingMode(turn.adapter);
      conversationContext._residentProfile = conversationContext._toolLoadingMode === 'deferred' ? 'lean' : 'full';
    }

    // Get tool schemas for this chat type
    const toolSchemas = await config.getToolSchemas(conversationContext);

    // CRITICAL: Check if model supports vision when images are uploaded.
    // supportsVision() uses getModelMetadata's variant fallback chain so
    // codex variants (gpt-5.2-codex → gpt-5.2, gpt-5.5, etc.) are correctly
    // recognized as vision-capable even though the openai-codex provider has
    // no static modelMetadata of its own.
    let modelSupportsVision = false;
    if (imageData.length > 0) {
      const ProviderRegistry = await import('../../ai/ProviderRegistry.js');
      modelSupportsVision = ProviderRegistry.supportsVision(turn.normalizedProvider, turn.model);

      if (!modelSupportsVision) {
        console.warn(`[Vision Check] Model '${turn.model}' (provider '${turn.normalizedProvider}') does not support vision, but ${imageData.length} image(s) were uploaded.`);
        console.warn(`[Vision Check] Will inject system message to force analyze_image tool use.`);
      }
    }

    // Build system prompt (no dynamic date — frozen for prompt caching)
    // Pass conversationContext directly (NOT a spread copy) so that freeze writes
    // (_frozenSkillsCatalog, _frozenMemorySection) mutate the real context and
    // survive to be stored in conversationManager at end of turn.
    conversationContext.toolSchemas = toolSchemas;
    let systemPrompt = await config.buildSystemPrompt(conversationContext);

    // This turn's /skill playbook and page context. Neither goes in the system
    // prompt: both change between turns, and the system block is cached whole.
    // They ride on this turn's user message when they change (turnContext.js).
    let turnSkillText = '';
    const turnPageText = await buildPageContextBlock(conversationContext);
    // This turn's user message content as sent, once decorated; null when the
    // turn has no fresh user message (a prepared segment history).
    let turnContent = null;
    /**
     * Context management that never silently drops this turn's /skill or
     * page context: when eviction advanced and took the message whose block
     * this turn relied on, the block goes back on the turn's message and
     * management runs again from the new watermark. Eviction re-writes the
     * cache anyway, so this costs nothing extra. The ledger array is edited
     * IN PLACE: later code holds references to it.
     */
    const manageKeepingTurnContext = (result, evictedBefore) => {
      if (turnContent === null || (result.evictedUnits || 0) <= evictedBefore) return result;
      const reasserted = reassertTurnContext(turn.messages, { pageText: turnPageText, skillText: turnSkillText }, result.evictedUnits, turnContent);
      if (reasserted === turn.messages) return result;
      const turnAt = reasserted.findIndex((m, k) => m !== turn.messages[k]);
      turnContent = reasserted[turnAt].content;
      turn.messages.splice(0, turn.messages.length, ...reasserted);
      conversationContext._evictedUnits = result.evictedUnits || 0; // re-manage from the advanced watermark
      return manageContext(turn.messages, turn.model, turn.finalToolSchemas, turn.normalizedProvider, {
        ...turn.localContextBudget,
        calibration: Math.max(turn.localContextBudget?.calibration || 1, conversationContext._estimateCalibration || 1),
        evictedUnits: conversationContext._evictedUnits || 0,
      });
    };

    // Per-conversation skill injection (set via /skill in chat).
    // Resolution order:
    //   1) inline `skillInstructions` from the request body (covers
    //      filesystem-discovered skills with synthetic `fs-*` ids that the
    //      DB doesn't know about),
    //   2) DB lookup by skillId,
    //   3) filesystem discovery service for `fs-*` style ids.
    console.log(
      `[Skill Inject] Received: skillId=${skillId || 'none'}, skillName=${skillName || 'none'}, ` +
      `inline.instructionsLen=${(skillInstructions || '').length}, inline.descLen=${(skillDescription || '').length}`
    );

    if (skillId || skillInstructions) {
      try {
        let activeSkill = null;
        let resolutionPath = 'none';

        // (1) Always try DB lookup first when an id is provided — backend has
        //     source of truth, frontend cache can be stale or sparse.
        if (skillId) {
          try {
            const dbSkill = await SkillModel.findById(skillId);
            // findById is unscoped; a skill id is not a credential. Same rule as findAll.
            const readable = dbSkill && (dbSkill.user_id === userId || dbSkill.is_builtin);
            if (readable && dbSkill.instructions) {
              activeSkill = dbSkill;
              resolutionPath = 'db';
            }
          } catch (e) {
            console.warn(`[Skill Inject] DB lookup threw for ${skillId}:`, e.message);
          }
        }

        // (2) Filesystem discovery for fs-* ids (or as fallback if DB missed).
        if (!activeSkill && typeof skillId === 'string' && skillId.startsWith('fs-')) {
          try {
            const { default: SkillDiscoveryService } = await import('../../SkillDiscoveryService.js');
            if (SkillDiscoveryService.initialized) {
              const slug = skillId.slice(3);
              const fsSkill = (await SkillDiscoveryService.getSkillContentFor(slug, userId)) || (await SkillDiscoveryService.getSkillFor(slug, userId));
              if (fsSkill && fsSkill.instructions) {
                activeSkill = {
                  name: fsSkill.displayName || fsSkill.name || slug,
                  description: fsSkill.description || '',
                  instructions: fsSkill.instructions,
                };
                resolutionPath = 'filesystem';
              } else {
                console.warn(`[Skill Inject] Filesystem skill "${slug}" found but has empty instructions`);
              }
            } else {
              console.warn(`[Skill Inject] SkillDiscoveryService not initialized; skipping fs lookup`);
            }
          } catch (e) {
            console.warn(`[Skill Inject] Filesystem lookup failed for ${skillId}:`, e.message);
          }
        }

        // (3) Final fallback: trust inline instructions sent by the client.
        //     This covers transient cases (skill not yet persisted) and avoids
        //     a hard fail if both lookups missed.
        if (!activeSkill && skillInstructions && skillInstructions.trim().length > 0) {
          activeSkill = {
            name: skillName || 'skill',
            description: skillDescription || '',
            instructions: skillInstructions,
            allowed_tools: skillAllowedTools || null,
          };
          resolutionPath = 'inline';
        }

        if (activeSkill && activeSkill.instructions && activeSkill.instructions.trim().length > 0) {
          const skillBlock = buildSkillsContext([activeSkill]);
          if (skillBlock) {
            // Rides on the user message of the turn it is bound (see
            // turnSkillText above). The context panel itemizes it from the
            // [ACTIVE SKILL] block in the messages (skillsInventory.js).
            turnSkillText = skillBlock;
            console.log(
              `[Skill Inject] OK: ${skillBlock.length}b skill block for "${activeSkill.name}" ` +
              `via ${resolutionPath} (instructionsLen=${activeSkill.instructions.length})`
            );
          }
        } else if (skillId && !activeSkill) {
          console.warn(
            `[Skill Inject] FAILED to resolve skillId "${skillId}" via DB/filesystem/inline. ` +
            `inlineLen=${(skillInstructions || '').length}, fsCandidate=${skillId.startsWith?.('fs-') || false}`
          );
        } else if (activeSkill && !activeSkill.instructions?.trim()) {
          console.warn(`[Skill Inject] Skill "${activeSkill.name}" resolved but has empty instructions; nothing to inject`);
        }
      } catch (e) {
        console.warn(`[Skill Inject] Unexpected error for skillId ${skillId}:`, e.message);
      }
    }

    // Prepare messages - filter out any corrupted messages first, then clone
    turn.messages = messageInput
      .filter((msg) => msg && msg.role && msg.content !== undefined)
      .map((msg) => ({
        role: msg.role,
        content: msg.content,
        name: msg.name,
        tool_calls: msg.tool_calls,
        tool_call_id: msg.tool_call_id,
      }));

    // The client rebuilt this history from its UI, which drops thinking
    // blocks, re-serializes tool calls and caps tool results. Tool rounds the
    // provider has already seen are replaced with the server's own copy, so
    // the cached prefix survives into this turn (historyRehydration.js).
    // Same provider and model only: native blocks belong to their transport.
    // The client's own copy of this turn's message, before rehydration. If the
    // stored transcript replaces it (a retried turn), the stored copy already
    // carries its turn marker and must not be marked again.
    const clientTurnMessage = turn.messages.findLast((m) => m.role === 'user') || null;
    if (!preparedHistory && canRehydrateFor(priorContext?._cacheRoundState, turn.normalizedProvider, turn.model)) {
      const storedTranscript = await storedTranscriptFor(priorContext, conversationId, userId);
      const rehydrated = rehydrateHistory(turn.messages, storedTranscript);
      if (rehydrated.roundsRestored > 0 || rehydrated.userMessagesRestored > 0) {
        turn.messages = rehydrated.messages;
        console.log(`[HistoryRehydration] ${conversationId}: restored ${rehydrated.roundsRestored} tool round(s), ${rehydrated.userMessagesRestored} user message(s) from the stored transcript`);
      }
    }

    // Broadcast user message to all connected tabs (real-time sync)
    if (!preparedHistory && userId && runtime.broadcast && turn.messages.length > 0) {
      const lastUserMessage = turn.messages[turn.messages.length - 1];
      if (lastUserMessage && lastUserMessage.role === 'user') {
        broadcastToUser(userId, RealtimeEvents.CHAT_USER_MESSAGE, {
          conversationId,
          chatType,
          message: lastUserMessage,
          userMessageId,
          originClientId,
          timestamp: Date.now(),
        });
      }
    }

    // Log the latest user message to unfirehose
    if (unfirehoseSession) {
      const lastUserMsg = [...turn.messages].reverse().find(m => m.role === 'user');
      if (lastUserMsg) {
        unfirehoseSession.logUserMessage(lastUserMsg.content);
      }
    }

    // A spoken or texted turn is marked ON ITS OWN USER MESSAGE, never in the
    // system prompt: the system block is cached whole, and a section that came
    // and went with the input mode re-wrote the system and the entire history
    // at cache-write price (turnRegister.js). The marked message is stored as
    // sent, and historyRehydration restores it on later turns.
    if (!preparedHistory && clientTurnMessage && turn.messages.findLast((m) => m.role === 'user') === clientTurnMessage) {
      clientTurnMessage.content = markTurnContent(clientTurnMessage.content, { voiceMode, textMode });
      // The /skill playbook and page context, by the same rule: on this turn's
      // message when they changed, absent when the history the request
      // carries already has them (turnContext.js).
      const carried = carriedHistory(turn.messages.slice(0, turn.messages.lastIndexOf(clientTurnMessage)), conversationContext._evictedUnits || 0);
      const contextBlocks = turnContextBlocks(carried, { pageText: turnPageText, skillText: turnSkillText });
      clientTurnMessage.content = prependTurnContext(clientTurnMessage.content, contextBlocks);
      turnContent = clientTurnMessage.content;
    }

    // Build an [ATTACHED FILES] block listing absolute disk paths so the LLM can
    // pass them to tools that take a file path (video gen, file_operations, etc.).
    // Without this, images especially had no path — only base64 for vision.
    let attachmentsBlock = '';
    if (savedFiles && savedFiles.length > 0) {
      const lines = savedFiles.map(
        (f) => `- ${f.path} (${f.mimetype}, ${Math.round(f.size / 1024)} KB)`,
      );
      attachmentsBlock =
        `[ATTACHED FILES]\n` +
        `The user uploaded ${savedFiles.length} file(s), saved on disk at these absolute paths. ` +
        `Pass these paths to any tool that accepts a file path parameter (video generators, file_operations, etc.):\n` +
        `${lines.join('\n')}\n[/ATTACHED FILES]\n\n`;
    }

    // Add file context (and attachments block) to the user message the files
    // were uploaded WITH: the latest one. It used to go to the first user
    // message of the conversation, which both misattributed a later upload to
    // turn 1 and rewrote the oldest message — invalidating the entire cached
    // history. Images are handled separately via vision API.
    if (attachmentsBlock || fileContext.trim()) {
      const uploadTurnIndex = turn.messages.findLastIndex((m) => m.role === 'user');
      if (uploadTurnIndex !== -1) {
        turn.messages[uploadTurnIndex].content = `${attachmentsBlock}${fileContext}\n\n${turn.messages[uploadTurnIndex].content}`;
      }
    }

    // Log vision context if images are present
    if (imageData.length > 0) {
      console.log(`[Vision] Prepared ${imageData.length} image(s) for vision model processing`);
    }

    // Add or update system message
    const systemMessageIndex = turn.messages.findIndex((m) => m.role === 'system');
    if (systemMessageIndex !== -1) {
      turn.messages[systemMessageIndex].content = `${systemPrompt}\n\n${turn.messages[systemMessageIndex].content}`;
    } else {
      turn.messages.unshift({ role: 'system', content: systemPrompt });
    }

    // Prepared provider history already contains its frozen system prefix.
    // Never prepend a newly constructed prompt at a supervisor boundary.
    if (preparedHistory) turn.messages = structuredClone(preparedHistory);

    // Resolve agent metadata for @ mention responses (avatar + name for SSE event)
    let agentMeta = {};
    if (chatType === 'agent' && agentId && agentId !== 'agent-chat') {
      try {
        const agent = agentContext?.name
          ? { name: agentContext.name, icon: agentContext.icon || null }
          : await (async () => {
              const AgentModel = (await import('../../../models/AgentModel.js')).default;
              const a = await AgentModel.findOne(agentId);
              return a ? { name: a.name, icon: a.icon || null } : null;
            })();
        if (agent) {
          // agentId travels with every assistant_message event so the frontend
          // can attribute the message to a SPEAKER (group-chat transcript
          // rendering matches own-vs-foreign by id, with name as the legacy
          // fallback for conversations persisted before this field existed).
          agentMeta = { agentId, agentName: agent.name, agentIcon: agent.icon || null };
        }
      } catch (e) {
        console.warn('[Chat] Failed to resolve agent metadata for message:', e.message);
      }
    }

    // Identity is STRUCTURAL now, not prompt-injected. The frontend renders
    // each participant's view of the shared transcript per-speaker: the
    // responding agent's own turns arrive as role:'assistant', and every
    // other participant (the orchestrator, other agents) arrives as
    // role:'user' prefixed with its speaker label ([Annie]: / [@Name]:).
    // The model therefore never sees a foreign turn as its own words, which
    // is what the old "[Identity: You are X — NOT Annie]" injection was
    // papering over.

    // CRITICAL: If images were uploaded but model doesn't support vision, inject a system message
    // that FORCES the LLM to use the analyze_image tool
    if (imageData.length > 0 && !modelSupportsVision) {
      const imageFileNames = imageData.map((img) => img.filename).join(', ');
      const forceAnalyzeImageMessage = {
        role: 'user',
        content: `🚨 CRITICAL INSTRUCTION 🚨
The user has uploaded ${imageData.length} image(s): ${imageFileNames}

Your current model (${turn.model}) DOES NOT support vision/image analysis directly.

YOU MUST use the 'analyze_image' tool to analyze these images. DO NOT try to respond without using this tool first.

The analyze_image tool accepts:
- prompt: Your question or instruction about the image (e.g., "What's in this image?", "Describe this image", "Extract text from this image")
- provider: AI provider to use (default: 'openai')
- model: Vision model to use (default: 'gpt-4o-mini')

Example tool call:
{
  "prompt": "What is shown in this image?",
  "provider": "openai",
  "model": "gpt-4o-mini"
}

IMPORTANT: The image data is already available in the system context. You don't need to provide the image data yourself - just call the analyze_image tool with your prompt.`,
      };

      turn.messages.push(forceAnalyzeImageMessage);
      console.log(`[Vision Check] Injected system message to force analyze_image tool use for ${imageData.length} image(s)`);
    }

    // Deduplicate tools by name
    const uniqueToolMap = new Map();
    for (const tool of toolSchemas) {
      if (!uniqueToolMap.has(tool.function.name)) {
        uniqueToolMap.set(tool.function.name, tool);
      }
    }
    const initialFinalToolSchemas = Array.from(uniqueToolMap.values());
  let finalToolSchemas = initialFinalToolSchemas;
  turn.finalToolSchemas = finalToolSchemas;

    // Withhold tools this provider refuses to accept. The rule lives in
    // providerToolCompat because a SECOND list is built in
    // LlmExecutionService, and when this was an inline filter here that second
    // path never got it — which is why goal tasks failed on Claude Code while
    // this one worked.
    turn.finalToolSchemas = stripProviderIncompatibleTools(turn.finalToolSchemas, turn.normalizedProvider);
    if (Array.isArray(conversationContext._deferredToolCatalog)) {
      conversationContext._deferredToolCatalog = stripProviderIncompatibleTools(conversationContext._deferredToolCatalog, turn.normalizedProvider);
    }

    if (isLocalProvider(turn.normalizedProvider)) {
      const { localInference } = await import('../../localModels/index.js');
      turn.localContextBudget = await localInference.measure(turn.model, turn.messages, turn.finalToolSchemas, turn.normalizedProvider);
      conversationContext._estimateCalibration = turn.localContextBudget.calibration;
      const mandatory = turn.messages.filter((entry) => entry.role === 'system' || entry.role === 'developer');
      const latestUser = turn.messages.findLast((entry) => entry.role === 'user');
      if (latestUser) mandatory.push(latestUser);
      // Never make a tiny window appear to work by truncating instructions or
      // the user's current request. The transport performs the final check.
      await localInference.preflight(turn.model, { model: turn.model, messages: mandatory }, turn.normalizedProvider);
    }

    // Cap the tool surface to what this model can actually afford, leaving a
    // guaranteed reserve for the conversation itself.
    //
    // This is a NO-OP whenever the full surface fits — every large-window model
    // (Sonnet 5, Opus 5, Gemini 2.5, GPT-5.6, Codex Sol) is completely
    // unaffected. It engages only for models that physically cannot hold both
    // the tools and the chat (128k-200k tiers), where the alternative was the
    // context manager's emergency recovery deleting the user's conversation.
    let toolCapResult = null;
    // Providers whose transport cannot carry tool schemas at all (the one-shot
    // print CLIs: grok-build, cursor-cli) get an empty surface. Their clients
    // silently drop options.tools, so anything sent here is pure budget waste
    // — and worse, the tool instructions in the prompt make the model narrate
    // calls that never execute.
    if (!providerSupportsTools(turn.normalizedProvider) && turn.finalToolSchemas.length > 0) {
      console.log(
        `[ToolBudget] ${turn.normalizedProvider} cannot receive tool schemas (CLI transport) — ` +
        `sending 0/${turn.finalToolSchemas.length} tools.`
      );
      turn.finalToolSchemas = [];
      conversationContext._deferredToolCatalog = null;
    }
    {
      const { availableTokens } = getContextBudget(turn.model, turn.normalizedProvider, turn.localContextBudget || {});
      // The system prompt is not conversation and not tools — it ships on every
      // request and must be reserved before the tool surface is sized.
      const systemPromptTokens = estimateTokens(systemPrompt || '');
      const toolBudget = turn.localContextBudget
        ? getLocalToolBudget(turn.model, turn.localContextBudget, turn.messages)
        : computeToolBudget(availableTokens, { reservedTokens: systemPromptTokens });
      // Chat Completions rejects >128 functions outright; the Responses API and
      // the native-schema providers (Anthropic, Gemini) do not.
      const usesResponsesApi = turn.normalizedProvider === 'openai-codex'
        || (turn.normalizedProvider === 'openai' && requiresResponsesApi(turn.model));
      const maxToolCount = getToolCountLimit(turn.normalizedProvider, { usesResponsesApi });
      const capResult = capToolsToBudget(turn.finalToolSchemas, {
        budgetTokens: toolBudget,
        pinnedNames: conversationContext._pinnedToolNames || null,
        loadedToolNames: conversationContext._loadedToolNames || null,
        maxToolCount,
        hardTokenLimit: !!turn.localContextBudget,
      });
      if (capResult.capped) {
        console.warn(
          `[ToolBudget] ${turn.normalizedProvider}/${turn.model}: tool surface ${estimateToolTokens(turn.finalToolSchemas)} tokens ` +
          `/ ${turn.finalToolSchemas.length} tools exceeds the ${toolBudget}-token allowance ` +
          `(of ${availableTokens} available, ${systemPromptTokens} reserved for the system prompt)` +
          `${maxToolCount ? ` or the ${maxToolCount}-tool provider limit` : ''}. ` +
          `Sending ${capResult.schemas.length}/${turn.finalToolSchemas.length} tools (${capResult.toolTokens} tokens); ` +
          `${capResult.hiddenCount} remain reachable via discover_tools.`
        );
        // Deferred conversations keep what the cap dropped reachable as
        // deferred definitions rather than losing it.
        if (Array.isArray(conversationContext._deferredToolCatalog)) {
          conversationContext._deferredToolCatalog = buildDeferredCatalog(
            [...conversationContext._deferredToolCatalog, ...turn.finalToolSchemas],
            new Set(capResult.schemas.map((s) => s.function?.name)),
          );
        }
        turn.finalToolSchemas = capResult.schemas;
        conversationContext._pinnedToolNames = capResult.pinnedNames;
      }
      // Retained for the manifest: how many tools were dropped to fit is a
      // real correctness signal that used to end at the console.warn above.
      toolCapResult = capResult;
    }

    conversationContext.finalToolSchemas = turn.finalToolSchemas;

    // Generate assistant message ID early (needed for image extraction events).
    // MUTABLE by design: a mid-run user steer splits the turn into multiple
    // assistant bubbles so the transcript reads in true chronological order.
    // See the steer drain inside the tool loop below.
    turn.assistantMessageId = `msg-asst-${Date.now()}`;

    // CRITICAL: Sanitize message history to extract embedded images
    // This prevents images from previous conversations from bloating the context window
    const { sanitizedMessages, extractedImages } = sanitizeMessageHistory(turn.messages);
    turn.messages = sanitizedMessages;

    // Send extracted images via SSE events
    if (extractedImages.length > 0) {
      console.log(`[Message Sanitization] Extracted ${extractedImages.length} image(s) from message history`);
      extractedImages.forEach((image) => {
        sendEvent('image_generated', {
          assistantMessageId: image.messageId || turn.assistantMessageId,
          imageId: image.id,
          imageData: image.data,
          index: image.index,
        });
      });
    }

    // Retroactively compact any bloated tool messages in the history before
    // counting tokens. Catches bloat from per-tool paths that skipped
    // offloading (e.g. artifact chat) or from conversations that pre-date
    // the offload system. Offloaded bytes go into preservedContent so the
    // LLM can still retrieve them via the query_data tool.
    const compactedHistory = compactMessageHistory(turn.messages, conversationContext);
    if (compactedHistory.compactedCount > 0) {
      console.log(
        `[History Compact] Reduced ${compactedHistory.compactedCount} tool message(s) ` +
        `by ${compactedHistory.compactedBytes} chars before context management`
      );
      turn.messages = compactedHistory.messages;
    }

    // Apply context management
    const evictedBefore = conversationContext._evictedUnits || 0;
    const contextResult = manageKeepingTurnContext(manageContext(turn.messages, turn.model, turn.finalToolSchemas, turn.normalizedProvider, {
      ...turn.localContextBudget,
      calibration: Math.max(turn.localContextBudget?.calibration || 1, conversationContext._estimateCalibration || 1),
      evictedUnits: conversationContext._evictedUnits || 0,
    }), evictedBefore);
    conversationContext._evictedUnits = contextResult.evictedUnits || 0;
    if (runtime.limits.maxInputTokens !== null && contextResult.totalRequestTokens > runtime.limits.maxInputTokens) {
      // Refused before the request is sent, not discovered on the bill.
      throw new Error(
        `Request is ~${contextResult.totalRequestTokens} input tokens, over this call's maxInputTokens of ` +
        `${runtime.limits.maxInputTokens}. Narrow runtime.prompt / runtime.tools or raise the limit.`
      );
    }

    // Send context status.
    // `currentTokens` / `utilizationPercent` are retained for backwards
    // compatibility but now reflect the TRUE per-request input size
    // (system + tools + messages), not just the messages-array estimate.
    // The breakdown fields drive the segmented bar in the frontend.
    //
    // EVERY TOKEN COUNT BELOW IS RAW (`unit: 'raw'`), and `calibration` is the
    // factor a display surface must multiply them by to show what the provider
    // will actually count. The backend used to apply that factor here, per
    // consumer — this event got it, the context_manifest event did not, and
    // buildEconomics got calibrated bucket totals while priceItems priced raw
    // per-item tokens at the same rate. The same panel therefore rendered
    // "System 37.6k" beside an inventory whose sections summed to 24.9k, and
    // its "recurring drivers" understated the floor cost they were meant to
    // explain by exactly the calibration factor.
    //
    // A unit conversion applied N times in N places will disagree N ways.
    // Emit ONE unit, publish the factor, and let the display boundary convert
    // once (see frontend/src/services/contextCalibration.js).
    const displayCalibration = conversationContext._estimateCalibration > 1
      ? conversationContext._estimateCalibration
      : 1;
    conversationContext._turnRound = 1;
    sendEvent('context_status', {
      round: 1,
      unit: TOKEN_UNIT_RAW,
      calibration: displayCalibration,
      currentTokens: contextResult.totalRequestTokens,
      tokenLimit: contextResult.contextWindow,
      utilizationPercent: (contextResult.totalRequestTokens / contextResult.contextWindow) * 100,
      model: turn.model,
      messagesCount: contextResult.messages.length,
      breakdown: {
        systemTokens: contextResult.systemTokens,
        toolTokens: contextResult.toolTokens,
        messagesTokens: contextResult.messagesTokens,
        // NOT an estimate of existing text — a fixed reserve held back from the
        // window for the reply. Calibration does not apply to it.
        outputBufferTokens: contextResult.outputBufferTokens,
        totalRequestTokens: contextResult.totalRequestTokens,
        calibration: displayCalibration,
        // Leftover error AFTER calibration is applied, i.e. how wrong the
        // corrected number still is. A ratio, never scaled.
        residualDrift: conversationContext._residualDrift ?? null,
      },
    });

    // Itemized inventory of everything in this request: which prompt sections,
    // which tools and why, what was hidden or dropped, and whether the cached
    // prompt prefix survived. All of it was already computed above.
    // Held so a provider failover can re-emit the manifest with the economics
    // of the provider that actually served (invariant I3, below).
    turn.__lastManifest = null;
    let __manifestTokens = { systemTokens: 0, toolTokens: 0 };

    try {
      const { manifest, fingerprints } = buildContextManifest({
        cacheTtlMs: promptCacheTtlMs(turn.normalizedProvider, turn.model),
        cacheBestEffort: promptCacheBestEffort(turn.normalizedProvider),
        // RAW tokens, matching the per-item tokens priceItems works from. The
        // floor cost and the itemized costs that explain it must be computed
        // from the same unit or they cannot add up.
        economics: buildEconomics({
          provider: turn.normalizedProvider,
          model: turn.model,
          systemTokens: contextResult.systemTokens,
          toolTokens: contextResult.toolTokens,
        }),
        calibration: displayCalibration,
        systemPrompt,
        promptSections: conversationContext._promptSections || [],
        skillsText: conversationContext._skillsPromptText || null,
        toolSchemas: turn.finalToolSchemas,
        toolProvenance: conversationContext._toolProvenance || {},
        toolSurfaceMeta: conversationContext._toolSurfaceMeta || {},
        contextResult,
        capResult: toolCapResult,
        prior: conversationContext._manifestFingerprints || null,
      });
      conversationContext._manifestFingerprints = fingerprints;
      sendEvent('context_manifest', manifest);
      // Keep the manifest so a failover can correct its provider-dependent
      // fields. See __emitManifestForServedProvider below (invariant I3).
      turn.__lastManifest = manifest;
      __manifestTokens = {
        systemTokens: contextResult.systemTokens,
        toolTokens: contextResult.toolTokens,
      };
    } catch (manifestError) {
      // Never let an observability feature break a chat turn.
      console.warn('[ContextManifest] Failed to build manifest:', manifestError.message);
    }

    if (contextResult.wasManaged) {
      console.log(`Context automatically managed: ${contextResult.originalTokens} -> ${contextResult.managedTokens} tokens`);
      // Do NOT reassign `messages` here. `messages` is the canonical chat
      // ledger that gets persisted to conversation_logs.full_history in the
      // finally block. The trimmed copy is for the provider call only and
      // is already read directly from contextResult.messages below.
      sendEvent('context_managed', {
        originalTokens: contextResult.originalTokens,
        managedTokens: contextResult.managedTokens,
        tokenLimit: contextResult.tokenLimit,
        reduction: contextResult.originalTokens - contextResult.managedTokens,
        strategy: 'automatic_truncation',
      });
    }

    /**
     * Normalize and accumulate token usage from any provider format.
     *
     * Anthropic returns: input_tokens (uncached only) + cache_read_input_tokens + cache_creation_input_tokens
     *   → true total input = input_tokens + cache_read + cache_creation
     * OpenAI returns: prompt_tokens (total) with prompt_tokens_details.cached_tokens as a subset
     *   → true total input = prompt_tokens (already includes cached)
     */
    function accumulateUsage(usage) {
      // AGNT Flash's gateway reports camelCase usage; read it as OpenAI's shape.
      usage = fromAgntGatewayUsage(usage);
      if (!usage) return;
      const output = usage.completion_tokens || usage.output_tokens || 0;
      tokenAccumulator.outputTokens += output;

      // Cache tokens observed in THIS round. Turn end is far too late to be the
      // only cache signal: an agentic turn runs for tens of minutes making
      // cached requests the whole way through, so a panel fed only by
      // `agent_execution_completed` reported a provably-warm cache as "gone
      // cold" for the entire duration of the very turn that was hitting it.
      // Every round that comes back with cache tokens is a CONFIRMED
      // observation that the prefix was alive at that instant -- report it then.
      let roundCacheRead = 0;
      let roundCacheWrite = 0;
      // Same round, for cache attribution: the full prompt size and the TTL
      // split, in whichever shape the provider reported them.
      let roundPromptTokens = 0;
      let roundWrite5m = 0;
      let roundWrite1h = 0;

      const cacheRead = usage.cache_read_input_tokens || 0;
      const cacheWrite = usage.cache_creation_input_tokens || 0;

      if (cacheRead > 0 || cacheWrite > 0) {
        roundCacheRead = cacheRead;
        roundCacheWrite = cacheWrite;
        // Anthropic: input_tokens is ONLY the uncached portion
        // Total input = uncached + cache_read + cache_creation
        const uncached = usage.input_tokens || 0;
        const totalInput = uncached + cacheRead + cacheWrite;
        tokenAccumulator.inputTokens += totalInput;
        tokenAccumulator.cacheReadTokens += cacheRead;
        tokenAccumulator.cacheCreationTokens += cacheWrite;

        // Hybrid-TTL split. Flat fields are populated by the streaming adapter
        // (llmAdapters.js); nested `cache_creation.ephemeral_*` shape may arrive
        // directly from the non-streaming SDK response. If neither is present,
        // attribute the full write total to 5m (back-compat with pre-beta).
        const write5m = usage.cache_creation_5m_input_tokens
          || usage.cache_creation?.ephemeral_5m_input_tokens
          || 0;
        const write1h = usage.cache_creation_1h_input_tokens
          || usage.cache_creation?.ephemeral_1h_input_tokens
          || 0;
        if (write5m + write1h > 0) {
          tokenAccumulator.cacheCreation5mTokens += write5m;
          tokenAccumulator.cacheCreation1hTokens += write1h;
          roundWrite5m = write5m;
          roundWrite1h = write1h;
        } else {
          tokenAccumulator.cacheCreation5mTokens += cacheWrite;
          roundWrite5m = cacheWrite;
        }
        roundPromptTokens = totalInput;
      } else {
        // OpenAI / others: prompt_tokens is already the full total
        const input = usage.prompt_tokens || usage.input_tokens || 0;
        tokenAccumulator.inputTokens += input;
        roundPromptTokens = input;
        // Cached-prompt reads. Chat Completions reports these under
        // `prompt_tokens_details.cached_tokens`; the Responses API — which is
        // what OpenAI gpt-5.x and ALL Codex models use — reports the identical
        // figure under `input_tokens_details.cached_tokens`. Reading only the
        // Chat Completions shape meant every Codex cache hit was accumulated as
        // zero, so no dashboard could ever show whether Codex caching worked.
        const { cacheReadTokens: cachedReadTokens, cacheWriteTokens } =
          readOpenAiShapedCacheUsage(usage);
        if (cachedReadTokens > 0) {
          tokenAccumulator.cacheReadTokens += cachedReadTokens;
          roundCacheRead = cachedReadTokens;
        }

        // Cache WRITES on an OpenAI-shaped response. OpenRouter reports these
        // as `prompt_tokens_details.cache_write_tokens` for every upstream with
        // explicit caching and a cache-write price. AGNT read only the `cached_
        // tokens` half of that object, so a write was indistinguishable from no
        // caching at all: 816 OpenRouter executions in the live ledger recorded
        // cache_creation_tokens = 0 while genuinely paying a write premium.
        // Unlike Anthropic's native shape, `prompt_tokens` here ALREADY
        // includes these tokens (verified live: prompt_tokens 8522 with
        // cache_write_tokens 8513), so inputTokens must not be incremented
        // again — only the write bucket is credited.
        if (cacheWriteTokens > 0) {
          tokenAccumulator.cacheCreationTokens += cacheWriteTokens;
          // Bucket by the TTL we actually ASKED for. The response does not echo
          // it back, and the request is the only place the duration is known.
          const writeTtlMs = promptCacheTtlMs(turn.normalizedProvider, turn.model);
          if (writeTtlMs != null && writeTtlMs >= 60 * 60 * 1000) {
            tokenAccumulator.cacheCreation1hTokens += cacheWriteTokens;
            roundWrite1h = cacheWriteTokens;
          } else {
            tokenAccumulator.cacheCreation5mTokens += cacheWriteTokens;
            roundWrite5m = cacheWriteTokens;
          }
          roundCacheWrite = cacheWriteTokens;
        }
      }

      tokenAccumulator.totalTokens = tokenAccumulator.inputTokens + tokenAccumulator.outputTokens;

      // Every round is attributed, including rounds with no cache activity at
      // all: a full miss on an OpenAI-shaped provider reports zero cache
      // tokens, and that is exactly the round worth explaining.
      const cacheRound = cacheRounds.observe({
        promptTokens: roundPromptTokens,
        read: roundCacheRead,
        write5m: roundWrite5m,
        write1h: roundWrite1h,
        output,
      }, promptCacheTtlMs(turn.normalizedProvider, turn.model));

      if (roundCacheRead > 0 || roundCacheWrite > 0) {
        sendEvent('cache_activity', {
          at: new Date().toISOString(),
          round: conversationContext._turnRound || 1,
          cacheReadTokens: roundCacheRead,
          cacheCreationTokens: roundCacheWrite,
          cause: cacheRound?.cause ?? null,
          lostTokens: cacheRound?.lostTokens ?? 0,
        });
      }
    }

    // Send initial assistant message
    sendEvent('assistant_message', {
      id: turn.assistantMessageId,
      assistantMessageId: turn.assistantMessageId, // Also include for Socket.IO broadcast consistency
      role: 'assistant',
      content: '',
      toolCalls: [],
      timestamp: Date.now(),
      ...agentMeta,
    });

    // ---- One tool call, start to finish -----------------------------------
    //
    // Hoisted out of the round loop so a call can start the moment its
    // transport says the arguments are complete (`tool_call_complete`),
    // while the model is still writing the next one. See eagerToolRuns.js.
    
  Object.assign(turn, { fileContext, imageData, savedFiles, agentExecutionPromise, primaryTierInitError, toolSchemas, modelSupportsVision, systemPrompt, manageKeepingTurnContext, agentMeta, contextResult, __manifestTokens, accumulateUsage });
}
