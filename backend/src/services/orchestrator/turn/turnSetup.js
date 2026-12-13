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

export async function runTurnSetup(turn) {
  const { userId, authToken, files, requestBody, chatType, originClientId, transport, signal, assertOwnership, dispatchTool, preparedHistory, preparedState, managedAsyncCallbacks, context } = turn;
if (files.length > 0 && requestBody && typeof requestBody === 'object') {
    for (const [k, v] of Object.entries(requestBody)) {
      if (typeof v !== 'string') continue;
      const trimmed = v.trim();
      if (!trimmed) continue;
      const first = trimmed[0];
      if (first !== '{' && first !== '[') continue;
      try { requestBody[k] = JSON.parse(trimmed); } catch { /* leave as string */ }
    }
  }

  // Per-user tunable runtime caps (Settings → AI Provider). One DB fetch
  // covers both knobs — toolOutputCap (hard cap on tool result size returned
  // to the LLM) and maxToolRounds (cap on tool-loop rounds per turn).
  // Falls back to the historical defaults when the user record is missing or
  // the columns are null on legacy rows.
  let toolOutputCap = 100000;
  let maxToolRoundsOverride = null;
  if (userId) {
    try {
      const _userRuntimeSettings = await UserModel.getUserSettings(userId);
      if (Number.isFinite(_userRuntimeSettings.toolOutputCap)) {
        toolOutputCap = _userRuntimeSettings.toolOutputCap;
      }
      if (Number.isFinite(_userRuntimeSettings.maxToolRounds) && _userRuntimeSettings.maxToolRounds > 0) {
        maxToolRoundsOverride = _userRuntimeSettings.maxToolRounds;
      }
    } catch (e) {
      console.warn('[Chat] Could not load runtime caps from user settings:', e.message);
    }
  }

  // Detect chat type and get configuration

  // getChatConfig returns a shared object — clone before mutating so per-user
  // overrides never leak into other requests.
  let config = { ...getChatConfig(chatType) };
  // Apply user override uniformly: replaces the per-surface default
  // (orchestrator/agent/tool/widget/goal=100, workflow/artifact=25). The
  // suggestions surface keeps its own 0 cap — it never enters this handler.
  if (maxToolRoundsOverride !== null) {
    config.maxToolRounds = maxToolRoundsOverride;
  }

  log(`Universal chat handler: ${chatType}`, { userId, chatType });


  // Extract common parameters
  const {
    messages: originalMessages,
    message,
    // The id the client gave this turn's user bubble. Never part of the prompt:
    // it only names the bubble to reattaching clients and other tabs, so they
    // rebuild THAT message instead of inventing a second one.
    userMessageId: rawUserMessageId,
    history = [],
    conversationId: inputConversationId = null,
    provider,
    model: inputModel,
    // Context-specific parameters
    agentId,
    agentContext,
    agentState,
    workflowId,
    workflowContext,
    workflowState,
    toolId,
    toolContext,
    toolState,
    widgetId,
    widgetContext,
    widgetState,
    pluginContext,
    pluginState,
    // AGNT One's skill editor: the skill being edited (prompt: buildSkillContextBlock).
    skillContext,
    // One Canvas chats send their own workspace identity in pageState. The
    // canvas tools address their writes to it, so a widget asked for in one
    // workspace cannot land in another when the user switches tabs mid-turn.
    workspaceState,
    // This turn will be SPOKEN as well as shown, so the answer is asked for in
    // two registers — a short opening paragraph for the voice, the detail after
    // a blank line for the screen (system-prompts/voiceRegister.js).
    voiceMode,
    // This turn came by text message (mobile.agnt.gg) and is answered as one:
    // short plain text (system-prompts/textRegister.js).
    textMode,
    // When false, use this turn's provider/model but do NOT persist them as the
    // account-wide default. Sent by per-workspace-provider turns so that using a
    // tab with its own provider never rewrites the user's global default.
    // Defaults true → existing callers are unaffected.
    persistDefault = true,
    goalId,
    goalContext,
    codeId,
    codeContext,
    skillId,
    skillInstructions,
    skillName,
    skillDescription,
    skillAllowedTools,
    reasoningValue: rawReasoningValue,
    reasoningEnabled: rawReasoningEnabled,
    enabledTools: rawEnabledTools,
    // Dynamic routing. 'pinned' | 'default' | 'dynamic', or absent.
    //
    // ABSENT IS LOAD-BEARING: every caller that predates this feature omits it
    // and names a provider/model pair instead, which resolveRoutingMode reads
    // as a pin. That is what makes enabling routing safe for the public API,
    // workflow nodes and tool calls without touching one of them.
    routingMode: requestRoutingMode,
  } = requestBody;

  // The user asked for a model's answer rather than a remembered one.
  turn.skipLocalAnswer = requestBody.skipLocalAnswer === true || requestBody.skipLocalAnswer === 'true';

  // What this caller wants loaded, written and broadcast. Absent = the `ui`
  // profile = exactly today's behaviour. See orchestrator/runtimeOptions.js.
  let runtime;
  try {
    runtime = resolveRuntimeOptions(requestBody?.runtime);
  } catch (runtimeError) {
    return { earlyReturn: true, value: transport.reject(runtimeError.status || 400, runtimeError.message) };
  }
  // Scoped to the agent endpoints for now: the main chat and the forges carry
  // page-context and resume semantics this has not been validated against.
  if (runtime.explicit && chatType !== 'agent') {
    return { earlyReturn: true, value: transport.reject(400, 'The runtime option is supported on /agents/:id/chat and /agents/:id/chat-stream only.') };
  }
  if (runtime.limits.maxToolRounds !== null) {
    config.maxToolRounds = Math.min(config.maxToolRounds, runtime.limits.maxToolRounds);
  }

  // Normalize reasoningEnabled (FormData sends strings, JSON sends booleans)
  const reasoningEnabled = rawReasoningEnabled === true || rawReasoningEnabled === 'true';
  const reasoningValue = typeof rawReasoningValue === 'string' && rawReasoningValue.trim()
    ? rawReasoningValue.trim().toLowerCase()
    : (reasoningEnabled ? 'on' : 'default');

  // Loaded once: it feeds both the provider ladder (the conversation's saved
  // pair) and routing-mode resolution below.
  const storedConvSettings = inputConversationId
    ? await ConversationSettingsModel.get(inputConversationId).catch(() => null)
    : null;
  // The id arrives in the request body: honour only this user's own row.
  const convSettings = storedConvSettings && (!storedConvSettings.user_id || storedConvSettings.user_id === userId)
    ? storedConvSettings
    : null;

  // Resolve provider/model. Order and rationale live in resolveTurnProvider.
  const resolvedTurn = await resolveTurnProvider({
    requestProvider: provider,
    requestModel: inputModel,
    conversationSettings: convSettings,
    loadAgent: () => (agentId && agentId !== 'agent-chat' ? AgentModel.findOne(agentId) : null),
    loadUserSettings: () => UserModel.getUserSettings(userId),
    loadAccountModel: async () => accountModelPair(userId),
    scanCredentials: async () => {
      for (const providerKey of Object.keys(ProviderRegistry.PROVIDER_CAPABILITIES)) {
        try {
          if (!(await AuthManager._getApiKey(userId, providerKey))) continue;
          const textModels = ProviderRegistry.getTextModels(providerKey);
          if (textModels.length > 0) return { provider: providerKey, model: textModels[0] };
        } catch {
          // Skip this provider, try next
        }
      }
      return null;
    },
  });
  const resolvedProvider = resolvedTurn.provider;
  const resolvedModel = resolvedTurn.model;
  if (resolvedTurn.source === 'fallback' || resolvedTurn.source === 'credentials') {
    console.warn(
      `[Chat] No usable default provider/model; running on ${resolvedProvider}/${resolvedModel} from the '${resolvedTurn.source}' rung.`
    );
  } else if (resolvedTurn.source && resolvedTurn.source !== 'request') {
    console.log(`[Chat] Turn provider ${resolvedProvider}/${resolvedModel} (from ${resolvedTurn.source})`);
  }

  if (!resolvedProvider || !resolvedModel) {
    return { earlyReturn: true, value: transport.reject(400, 'Could not determine AI provider/model. Please select a provider in settings.') };
  }

  // CRITICAL: Normalize provider to lowercase to ensure consistent handling
  // NOTE: normalizedProvider/model are LET (not const) because automatic
  // provider failover (buildProviderChain/runWithFallback) may re-point them
  // to a fallback tier for the remainder of the turn if the primary provider
  // exhausts its retries on any streaming call (round 0, retry, tool loop,
  // follow-up).
  turn.normalizedProvider = resolvedProvider.toLowerCase();
  turn.model = resolvedModel;

  // ── Dynamic provider routing: WHICH strategy governs this turn ───────────
  //
  // Resolved HERE, before the default write-back below, because a routed turn
  // must never rewrite the account default with a provider the ROUTER chose.
  // Persisting a transient choice as a permanent one is the documented cause
  // of provider drift in this codebase (see ProviderFallback.js), and a router
  // that re-pointed the default every turn would be that bug with a feature
  // flag on it.
  //
  // Fails safe: any error leaves `mode: 'static'`, i.e. exactly today's path.
  const requestHasPin = !!(provider && inputModel);
  let __routing = { mode: 'static', source: 'request', pinned: requestHasPin };
  let __routingSettings = null;
  try {
    const [userSettingsForRouting, agentForRouting] = await Promise.all([
      UserModel.getUserSettings(userId).catch(() => null),
      agentId && agentId !== 'agent-chat' && agentId !== 'orchestrator'
        ? AgentModel.findOne(agentId).catch(() => null)
        : Promise.resolve(null),
    ]);
    __routingSettings = { user: userSettingsForRouting, agent: agentForRouting };
    __routing = resolveRoutingMode({
      requestMode: requestRoutingMode,
      requestHasPin,
      // A saved pair IS a pin, exactly as the client treats it; the client
      // simply may not have loaded it yet when this turn was sent.
      conversationMode: convSettings?.provider && convSettings?.model ? 'pinned' : convSettings?.routing_mode,
      agentMode: agentForRouting?.routingMode,
      globalMode: userSettingsForRouting?.routingMode,
    });
  } catch (e) {
    console.warn('[Routing] Could not resolve routing mode (staying static):', e.message);
  }
  const __dynamicRouting = __routing.mode === 'dynamic';

  // Keep DB in sync with the provider/model the frontend is actually using,
  // so background processes (InsightEngine, etc.) always have current values.
  //
  // GUARDED: a per-workspace-provider turn passes persistDefault=false (or a
  // workspaceState carrying its own ai override), meaning "use this provider
  // for THIS turn only". In that case we must NOT write it back as the global
  // default, or selecting a provider for one workspace/tab would silently
  // change the account-wide default for every other surface.
  const workspaceHasAiOverride = !!(workspaceState && workspaceState.ai && workspaceState.ai.provider);
  // FormData turns (file uploads) transmit persistDefault as the STRING
  // 'false', which is truthy — normalize both encodings before the guard.
  // A non-ui runtime profile borrows a provider for one call; it never
  // redefines the account default.
  const persistDefaultNormalized = runtime.profile === 'ui' && !(persistDefault === false || persistDefault === 'false');
  // A dynamically-routed turn is a turn-only choice by definition. Writing it
  // back would make one routed request silently redefine the account default
  // for every other surface — including the background jobs that read it.
  // A pair the REQUEST never named is a pair the USER never chose. When the
  // frontend defers to the server (routingMode 'default' — every floor
  // dispatch and @-mention turn since the wire pair became omittable), the
  // pair resolved above comes from the AGENT'S own config or the
  // auto-fallback scan: turn-scoped by definition. Writing it back persisted
  // the mentioned agent's pinned provider as the account default on every
  // such turn — observed live as default_provider flipping to whatever
  // agent last held the floor.
  if (persistDefaultNormalized && requestHasPin && !workspaceHasAiOverride && !__dynamicRouting) {
    UserModel.updateUserSettings(userId, {
      selectedProvider: resolvedProvider,
      selectedModel: turn.model,
      changeSource: 'chat-turn-pin',
    }).catch(e => {
      console.warn('[Chat] Failed to sync provider/model to DB (non-critical):', e.message);
    });
  } else {
    console.debug('[Chat] Skipping default-provider write-back (turn-only provider).');
  }

  // Build the automatic-failover provider chain for THIS TURN ONLY.
  // tier 0 = the primary above; tiers 1..3 = the user's configured fallbacks.
  // We load settings unconditionally here (the earlier settings fetch is
  // block-scoped inside the provider-resolution branch and may not have run).
  // Any failure fails safe to a single-tier chain = today's behavior.
  // IMPORTANT: this must NOT persist the fallback provider as the default —
  // the sync above already recorded the PRIMARY, and we never call
  // updateUserSettings with a fallback tier.
  let providerChain = [{ provider: turn.normalizedProvider, model: turn.model, tier: 0, primary: true }];
  try {
    // Custom OpenAI-compatible providers are keyed by UUID and are absent from
    // ProviderRegistry, so buildProviderChain drops them unless we hand it the
    // user's active ids. createLlmAdapter already resolves such a provider at
    // call time, so a custom tier runs fine once it survives chain building.
    //
    // LAZY: this is a SQLite query on the per-turn hot path, and failover is
    // off by default, so it must only be paid where a chain is actually built.
    // Memoized, so the two call sites below cost one query, not two. Fails safe
    // to [] = no custom tiers, never a broken turn.
    const resolveCustomProviderIds = createCustomProviderIdResolver(
      () => CustomOpenAIProviderService.getProvidersByUserId(userId),
      (cpErr) => console.warn('[Chat] Could not load custom providers for failover chain:', cpErr.message),
    );

    // Phase 4: prefer the ACTIVE AGENT's own fallback chain when it has one
    // (fallbackEnabled). A coding agent pinned to Claude-Code should fail over
    // to ITS configured backups, not the user's global list. Only when the
    // agent has no chain (or no agent is active) do we use the user's chain.
    let agentChain = null;
    if (agentId && agentId !== 'agent-chat' && agentId !== 'orchestrator') {
      try {
        const agentForFb = await AgentModel.findOne(agentId);
        if (agentForFb && agentForFb.fallbackEnabled) {
          agentChain = buildProviderChain({
            provider: turn.normalizedProvider,
            model: turn.model,
            fallbackEnabled: true,
            fallbackProviders: agentForFb.fallbackProviders,
            customProviderIds: await resolveCustomProviderIds(),
          });
        }
      } catch (agErr) {
        console.warn('[Chat] Could not load agent fallback chain:', agErr.message);
      }
    }

    // DYNAMIC ROUTING takes precedence over both static chains.
    //
    // The router returns the SAME shape buildProviderChain returns, so
    // runWithFallback below is untouched and every safety property it already
    // guarantees (cancellation is sacred, nothing is persisted, roll forward
    // on exhausted retries) is inherited rather than reimplemented. Its 2nd
    // and 3rd picks simply ARE the failover chain.
    let dynamicChain = null;
    if (__dynamicRouting) {
      const routed = await buildRoutedChain({
        userId,
        authToken,
        authManager: AuthManager,
        conversationId: inputConversationId,
        origin: chatType,
        hintProvider: turn.normalizedProvider,
        hintModel: turn.model,
        policy: parseRoutingPolicy(__routingSettings?.user?.routingPolicy),
        intentInput: {
          hasImages: (files && files.length > 0),
          hasTools: true,
          reasoningWanted: reasoningEnabled,
        },
      });
      if (routed && routed.chain.length > 0) {
        // The routed picks LEAD; the turn's own resolved pair and the
        // agent's (else the user's) fallback list FOLLOW. Without this a
        // routed chain replaced the account chain outright, so a turn whose
        // routed picks all failed never tried the model the user chose.
        const routingAccountSettings = __routingSettings?.user || await UserModel.getUserSettings(userId).catch(() => null);
        const routingAccountChain = (agentChain && agentChain.length > 1)
          ? agentChain
          : buildProviderChain({
            provider: turn.normalizedProvider,
            model: turn.model,
            fallbackEnabled: !!routingAccountSettings?.fallbackEnabled,
            fallbackProviders: routingAccountSettings?.fallbackProviders,
            customProviderIds: await resolveCustomProviderIds(),
          });
        dynamicChain = composeChain({
          routed: routed.chain,
          defaults: routingAccountChain,
          stake: routed.decision?.stake,
          isAvailable: (provider) => providerHealth.isAvailable(userId, String(provider).toLowerCase()),
        });
        // Re-point the turn at the routed tier BEFORE the client is built.
        // Tier 0 reuses the outer client/adapter (see runTierStream), so this
        // assignment is what actually makes the routed choice take effect.
        turn.normalizedProvider = String(dynamicChain[0].provider).toLowerCase();
        turn.model = dynamicChain[0].model || turn.model;
        console.log(
          `[Chat] Dynamic routing (${routed.decision.policy}/${routed.decision.stake}): ` +
          dynamicChain.map(t => `${t.provider}/${t.model || '(default model)'}`).join(' → ') +
          ` — ${routed.decision.chosenReason}`
        );
      }
    }

    if (dynamicChain) {
      providerChain = dynamicChain;
    } else if (agentChain && agentChain.length > 1) {
      providerChain = agentChain;
      console.log('[Chat] Provider failover chain (agent):', providerChain.map(t => `${t.provider}/${t.model || '(default model)'}`).join(' → '));
    } else {
      const fbSettings = __routingSettings?.user || await UserModel.getUserSettings(userId);
      if (fbSettings && fbSettings.fallbackEnabled) {
        providerChain = buildProviderChain({
          provider: turn.normalizedProvider,
          model: turn.model,
          fallbackEnabled: fbSettings.fallbackEnabled,
          fallbackProviders: fbSettings.fallbackProviders,
          customProviderIds: await resolveCustomProviderIds(),
        });
        if (providerChain.length > 1) {
          console.log('[Chat] Provider failover chain (user):', providerChain.map(t => `${t.provider}/${t.model || '(default model)'}`).join(' → '));
        }
      }
    }
  } catch (e) {
    console.warn('[Chat] Could not build provider failover chain (using primary only):', e.message);
    providerChain = [{ provider: turn.normalizedProvider, model: turn.model, tier: 0, primary: true }];
  }
  // `fallback: 'none'` fails loudly on the provider the caller asked for. A
  // benchmark or a game brain silently served by a different model is
  // measuring the wrong thing.
  if (runtime.model.fallback === 'none') providerChain = providerChain.slice(0, 1);
  if (isLocalProvider(turn.normalizedProvider)) providerChain = providerChain.slice(0, 1);

  // Validate message input (different formats for different handlers)
  let messageInput = preparedHistory || originalMessages || (message ? [...history, { role: 'user', content: message }] : null);
  if (!messageInput) {
    return { earlyReturn: true, value: transport.reject(400, 'Messages or message with history are required in the request body.') };
  }

  // ALWAYS sanitize, including a resumed segment.
  //
  // These three exist because Anthropic rejects a history whose tool_use has
  // no matching tool_result ("tool_use ids were found without tool_result
  // blocks"), and a segment that was cancelled, lost its lease, or died
  // mid-round persists exactly that shape. Skipping them to protect the
  // cached prefix traded a correctness guard for a cost optimisation and
  // broke Anthropic/Claude Code outright.
  //
  // They are no-ops on a well-formed history — they only DELETE orphans — so
  // a healthy resume keeps its bytes, and therefore its cache, unchanged.
  messageInput = sanitizeOrphanToolCalls(messageInput);
  messageInput = sanitizeUnexpectedToolResults(messageInput);
  messageInput = sanitizeEmptyAssistantMessages(messageInput);

  transport.start();
  const streamAbortController = new AbortController();
  const abortFromSupervisor = () => streamAbortController.abort(signal.reason);
  if (signal?.aborted) abortFromSupervisor();
  else signal?.addEventListener('abort', abortFromSupervisor, { once: true });
  // Opt-in only. Runs normally outlive their socket so a refreshed client can
  // reattach (activeRuns.js). A non-broadcast caller is never reattached, so
  // its stream closing means nobody will read the rest of the answer.
  const detachCancelOnClose = runtime.limits.cancelOnDisconnect
    ? transport.onClose(() => streamAbortController.abort('caller_disconnected'))
    : null;
  const runtimeTimeout = runtime.limits.timeoutMs
    ? setTimeout(() => streamAbortController.abort('runtime_timeout'), runtime.limits.timeoutMs)
    : null;
  runtimeTimeout?.unref?.();
  let activeRun = null;
  // `line` events: one per complete line of streamed text, sent the moment its
  // newline arrives, so a JSON-Lines caller can act on line 1 while line 2 is
  // still generating. Flushed before the turn's final events.
  let framedDeltas = false;
  const lineFramer = runtime.stream.lines
    ? createLineFramer((text, index) => transport.send('line', { text, index }))
    : null;
  const deliversToCaller = (eventName) => runtime.stream.events === 'all' || MINIMAL_STREAM_EVENTS.has(eventName);
  const rawSendEvent = (eventName, data) => {
    if (lineFramer && (eventName === 'final_content' || eventName === 'done')) {
      // A non-streaming adapter delivers the whole answer here instead of as deltas.
      if (!framedDeltas && eventName === 'final_content' && typeof data?.content === 'string') lineFramer.push(data.content);
      lineFramer.flush();
    }
    if (deliversToCaller(eventName)) transport.send(eventName, data);
    if (lineFramer && eventName === 'content_delta') {
      framedDeltas = true;
      lineFramer.push(data?.delta);
    }

    // 2. Replay log + any reattached clients. This is what survives a refresh,
    //    so it must run whether or not the original socket is still alive.
    if (activeRun) publishToRun(activeRun, eventName, data);

    // Broadcast via Socket.IO to all user's connected clients (real-time sync across tabs)
    if (userId && runtime.broadcast) {
      // Map SSE event names to Socket.IO event names for chat events
      const chatEventMappings = {
        'assistant_message': RealtimeEvents.CHAT_MESSAGE_START,
        'content_delta': RealtimeEvents.CHAT_CONTENT_DELTA,
        'tool_pending': RealtimeEvents.CHAT_TOOL_START,
        'tool_start': RealtimeEvents.CHAT_TOOL_START,
        'tool_end': RealtimeEvents.CHAT_TOOL_END,
        'done': RealtimeEvents.CHAT_MESSAGE_END,
      };

      const socketEvent = chatEventMappings[eventName];
      if (socketEvent) {
        broadcastToUser(userId, socketEvent, {
          ...data,
          conversationId,
          chatType,
          originClientId,
          timestamp: Date.now(),
        });
      }
    }
  };

  // Generate conversation ID
  const isNewConversation = !inputConversationId;
  const conversationId = inputConversationId || randomUUID();

  // Register the run BEFORE the first event is emitted, so the replay log is
  // complete from `conversation_started` onward. A client that reattaches at any
  // later point sees the identical event sequence the original socket saw.
  //
  // A registered run is listed by GET /orchestrator/runs and adopted by booting
  // clients (runResume.js), which then autosave it as a conversation. A
  // non-broadcast caller owns its stream and has nothing to reattach to.
  const userMessageId = normalizeClientMessageId(rawUserMessageId);
  if (runtime.broadcast) activeRun = startRun({
    conversationId,
    userId,
    chatType,
    abortController: streamAbortController,
    userMessageId,
    userMessage: (() => {
      if (typeof message === 'string' && message) return message;
      if (Array.isArray(originalMessages)) {
        for (let i = originalMessages.length - 1; i >= 0; i--) {
          const m = originalMessages[i];
          if (m?.role === 'user' && typeof m.content === 'string') return m.content;
        }
      }
      return null;
    })(),
  });

  // Tell this user's OTHER clients that a turn now exists to attach to.
  //
  // Everything else about resume is pull-based: a client discovers runs when it
  // boots (GET /orchestrator/runs) or when it reconnects. A client that was
  // already open and idle does neither, so a task started in one browser stayed
  // invisible in another until someone reloaded it. This is the push half.
  //
  // Deliberately announces EXISTENCE, not content: the receiver reattaches over
  // the SSE replay path and gets the whole turn. The chat:* delta mirror below
  // cannot do that — it has no replay, so a client that arrives mid-run has
  // already missed the beginning.
  //
  // Emitted right after the run is registered and BEFORE the first event, so
  // there is no window in which a run is attachable but unannounced.
  //
  // originClientId is what stops the SENDER from attaching to its own run. For
  // a new conversation the sender's local slot is still keyed by a temp id at
  // this instant, so it cannot recognise the announcement by conversation id,
  // and MIGRATE_CONVERSATION_ID would then overwrite its own live slot with the
  // reattached one. Identity is carried explicitly rather than inferred from
  // the order two transports happen to deliver in.
  if (userId && runtime.broadcast) {
    broadcastToUser(userId, RealtimeEvents.RUN_STARTED, {
      conversationId,
      chatType,
      startedAt: activeRun?.startedAt || Date.now(),
      originClientId,
    });
  }

  // --- unfirehose/1.0 integration ---
  let sendEvent = rawSendEvent;
  let unfirehoseSession = null;
  if (isUnfirehoseEnabled()) {
    try {
      const firstPrompt = message || (originalMessages && originalMessages[originalMessages.length - 1]?.content);
      unfirehoseSession = createUnfirehoseSession({
        conversationId,
        provider: turn.normalizedProvider,
        model: turn.model,
        chatType,
        firstPrompt: typeof firstPrompt === 'string' ? firstPrompt : String(firstPrompt || ''),
        projectSlug: deriveUnfirehoseProjectSlug({
          chatType,
          agentContext,
          workflowContext,
          toolContext,
          widgetContext,
          goalContext,
          goalId,
        }),
      });
      sendEvent = wrapUnfirehoseSendEvent(unfirehoseSession, rawSendEvent);
      console.log(`[unfirehose] Session ${conversationId} → ${unfirehoseSession.outputFile}`);
    } catch (ufErr) {
      console.error('[unfirehose] Failed to initialize session:', ufErr.message);
    }
  }

  // Which tool calls has the client been shown and not yet told the end of?
  // Derived from the wire, at the one place every event passes through, so
  // the abort settlement below can never disagree with what is on screen.
  // See openToolCalls.js for the #88 window this closes.
  const openToolCalls = createOpenToolCallLedger();
  sendEvent = wrapSendEventWithLedger(openToolCalls, sendEvent);

  sendEvent('conversation_started', { conversationId });

  // Variables for logging
  turn.messages = [];
  const allToolCallsForLogging = [];
  turn.finalContentForLogging = '';
  turn.streamErrorForLogging = null;
  // The model never answered: its refusal or error was the turn's only reply.
  turn.unansweredTurnError = null;
  turn.segmentStopReason = 'response_ended';

  // Agent execution tracking
  turn.agentExecutionId = null;
  turn.toolCallsCount = 0;
  const executionStartTime = Date.now();
  const toolExecutionIds = new Map(); // Map toolCallId -> toolExecutionId

  // Extract latest user message text for tool selection keyword matching
  const latestUserMessage = (() => {
    if (message && typeof message === 'string') return message;
    if (messageInput && messageInput.length > 0) {
      for (let i = messageInput.length - 1; i >= 0; i--) {
        const msg = messageInput[i];
        if (msg && msg.role === 'user') {
          return userMessageText(msg);
        }
      }
    }
    return '';
  })();

  // Initialize conversation context
  const conversationContext = {
    preservedContent: {},
    dataRefSummaries: {},
    llmClient: null,
    openai: null,
    // Context-specific data — EVERY page-context field, copied mechanically
    // from one list (see pageContext.js). This used to be eighteen names
    // written out by hand, duplicating the destructure above; the two drifted
    // and `workspaceState` reached the handler but never the context, so every
    // One Canvas turn lost its workspace identity. Spreading from the shared
    // list means a new field cannot be added to one place and forgotten in the
    // other.
    ...pickPageContext(requestBody),
    userId,
    conversationId,
    // Read by chatConfigs to skip prompt sections and tools the caller did not ask for.
    runtime,
    // PRD-051 identity mapping — coarse Phase 1 roles; refined in Phase 3
    role: agentId ? 'agent' : goalId ? 'goal' : 'user',
    // Latest user message text (for dynamic tool selection)
    latestUserMessage,
    // User-selected enabled tools from frontend tool selector.
    //
    // null  = frontend didn't send a list → backend picks defaults
    // Set() = frontend explicitly sent zero tools → user wants zero tools
    //
    // We must distinguish these two — collapsing an empty array to null made
    // "turn off all tools" silently fall through to the no-selection branch,
    // which then sent every tool the chat had access to.
    enabledTools: (() => {
      if (rawEnabledTools === undefined || rawEnabledTools === null) return null;
      try {
        const parsed = typeof rawEnabledTools === 'string' ? JSON.parse(rawEnabledTools) : rawEnabledTools;
        return Array.isArray(parsed) ? new Set(parsed) : null;
      } catch { return null; }
    })(),
    // AI provider settings
    provider: resolvedProvider,
    model: turn.model,
    normalizedProvider: turn.normalizedProvider,
    // Abort signal for cancelling LLM streams
    abortSignal: streamAbortController.signal,
    // Track activated skills for this session (Agent Skills standard - progressive disclosure)
    activatedSkills: new Set(),
  };

  // CRITICAL for prompt caching: restore frozen-per-conversation state from prior turns.
  // The system prompt must be byte-identical across turns or the Anthropic prompt cache
  // (and OpenAI/Gemini equivalents) miss on every request.
  //
  // TWO SOURCES, ONE RESTORE PATH. The in-memory Map is authoritative and free;
  // the DB row is the fallback that survives a backend restart, which otherwise
  // re-derived the whole prefix for every live conversation and paid the 2.0x
  // cache-write rate on the next turn. Both produce the same shape and feed the
  // identical block below, so the two can never drift apart — which is the only
  // way a fallback like this stays correct.
  const priorContext = conversationManager.get(conversationId)
    || await loadConversationState(conversationId);
  // Explicit durable prefix overrides frozen fields, while live offloaded data
  // remains available. Do not replace the whole context and lose query_data refs.
  const resumedPrefix = preparedState ? reviveConversationState(preparedState) : null;
  if (resumedPrefix && priorContext) Object.assign(priorContext, resumedPrefix);
  else if (resumedPrefix) Object.assign(conversationContext, resumedPrefix);
  // A brand-new conversation used to start at calibration 1.0 and rediscover
  // the provider's real overhead over its first few turns, under-reporting
  // size and cost the whole time. The ratio is a property of the provider, so
  // seed it from what has already been learned and let the per-conversation
  // EMA refine from there. Null when nothing trustworthy is known yet, which
  // reproduces exactly the old behaviour.
  await loadCalibrations();
  const seededCalibration = getCalibration(turn.normalizedProvider, turn.model);
  if (seededCalibration != null) {
    conversationContext._estimateCalibration = seededCalibration;
  }
  if (priorContext) {
    if (priorContext._frozenSkillsCatalog !== undefined) {
      conversationContext._frozenSkillsCatalog = priorContext._frozenSkillsCatalog;
    }
    if (priorContext._frozenMemorySection !== undefined) {
      conversationContext._frozenMemorySection = priorContext._frozenMemorySection;
      conversationContext._learningExposure = priorContext._learningExposure;
    }
    // Every section of the system block must be frozen for the whole
    // conversation, not just recomputed identically and hoped for. These three
    // were being re-derived each turn: custom instructions and the async
    // toggle re-read the user row, and the workspace section re-read the
    // directory from disk. Any of them changing mid-conversation silently
    // rewrites the cached prefix and every message after it — ~$1.89 on a 178k
    // conversation, against sections that cost 4.3k / 0.2k tokens to send.
    if (priorContext._frozenCustomInstructions !== undefined) {
      conversationContext._frozenCustomInstructions = priorContext._frozenCustomInstructions;
    }
    if (priorContext._frozenWorkspaceSection !== undefined) {
      conversationContext._frozenWorkspaceSection = priorContext._frozenWorkspaceSection;
    }
    if (priorContext._frozenAsyncToolsEnabled !== undefined) {
      conversationContext._frozenAsyncToolsEnabled = priorContext._frozenAsyncToolsEnabled;
    }
    // Which gated prompt blocks are resident. Frozen for the same reason as
    // everything above, and for a sharper one: the gates read the tool
    // surface, which GROWS via discover_tools, so re-resolving each turn let
    // the system block change mid-conversation and rewrite every cached
    // message before it. See chatConfigs.loadFrozenPromptGates.
    if (Array.isArray(priorContext._frozenPromptGates)) {
      conversationContext._frozenPromptGates = priorContext._frozenPromptGates;
    }
    if (priorContext._loadedToolGroups) {
      conversationContext._loadedToolGroups = new Set(priorContext._loadedToolGroups);
    }
    // Tool-surface pin. When the tool array had to be capped to fit the model's
    // window, the exact ORDERED selection is replayed on every later turn so the
    // cached prompt prefix stays byte-identical. Losing this would re-derive a
    // possibly different array each turn and miss the cache on every request.
    if (Array.isArray(priorContext._pinnedToolNames)) {
      conversationContext._pinnedToolNames = [...priorContext._pinnedToolNames];
    }
    // First-seen tool order for the discovery path (chatConfigs
    // applyStableToolOrder). Replayed so each turn's tools array is an exact
    // prefix-extension of the previous turn's — required for prompt caching.
    if (Array.isArray(priorContext._toolOrder)) {
      conversationContext._toolOrder = [...priorContext._toolOrder];
    }
    // Deferred vs legacy tool loading is frozen per conversation: switching
    // changes the tool array, which rewrites the whole cached prefix.
    if (priorContext._toolLoadingMode) {
      conversationContext._toolLoadingMode = priorContext._toolLoadingMode;
      // Absent on conversations that began before profiles existed: those
      // were built with the full surface and must keep it.
      conversationContext._residentProfile = priorContext._residentProfile || 'full';
    }
    // Tool results already aged out of the request. Replayed so every request
    // stubs the same results and the cached prefix holds (toolResultAging.js).
    if (Array.isArray(priorContext._agedToolCallIds)) {
      conversationContext._agedToolCallIds = [...priorContext._agedToolCallIds];
    }
    // Prior turn's prompt/tool fingerprints so the manifest can report whether
    // the cached prefix actually survived into this turn.
    if (priorContext._manifestFingerprints) {
      conversationContext._manifestFingerprints = priorContext._manifestFingerprints;
    }
    // Estimate->real token calibration learned from provider usage reports.
    // Persisted so the compression trigger stays honest from turn 1 of the
    // next turn instead of relearning the conversation's density each time.
    if (typeof priorContext._residualDrift === 'number') {
      conversationContext._residualDrift = priorContext._residualDrift;
    }
    if (typeof priorContext._estimateCalibration === 'number') {
      conversationContext._estimateCalibration = priorContext._estimateCalibration;
    }
    // Persistent eviction watermark. Once context compression has to drop
    // old message units, the SAME units must stay dropped on every later
    // turn or the prompt prefix changes per-request and the provider's
    // prompt cache never hits again. manageContext moves it forward in
    // low-water chunks; we just replay it.
    if (typeof priorContext._evictedUnits === 'number') {
      conversationContext._evictedUnits = priorContext._evictedUnits;
    }
    if (priorContext._loadedToolNames) {
      conversationContext._loadedToolNames = new Set(priorContext._loadedToolNames);
    }
    if (priorContext.activatedSkills) {
      conversationContext.activatedSkills = new Set(priorContext.activatedSkills);
    }
    // Offloaded tool-result bytes (the query_data backing store). The end-of-
    // turn conversationManager.store() spreads the whole context into the Map,
    // so these were ALWAYS carried across turns — but this restore block never
    // copied them back, so every DATA_REF died the moment its turn ended even
    // though the bytes were sitting in memory. The placeholder text survives
    // in message history forever; the data it points at must survive with it.
    // Shallow-spread: the big strings are shared by reference (no duplication),
    // and new refs added this turn mutate only the fresh object.
    if (priorContext.preservedContent && typeof priorContext.preservedContent === 'object') {
      conversationContext.preservedContent = { ...priorContext.preservedContent };
    }
    if (priorContext.dataRefSummaries && typeof priorContext.dataRefSummaries === 'object') {
      conversationContext.dataRefSummaries = { ...priorContext.dataRefSummaries };
    }
  }

  // Token usage accumulator — tracks real LLM token consumption across all rounds
  // Declared before try/catch so it's accessible in the finally block
  const tokenAccumulator = {
    inputTokens: 0, outputTokens: 0, totalTokens: 0,
    cacheReadTokens: 0, cacheCreationTokens: 0,
    // Hybrid-TTL breakdown of cache writes (Anthropic extended-cache-ttl beta).
    // Sum equals cacheCreationTokens. If the split is not reported, the full
    // write total is treated as 5m (pre-beta behavior).
    cacheCreation5mTokens: 0, cacheCreation1hTokens: 0,
  };
  // Per-request cache attribution. Seeded with the previous turn's last
  // request so the first request of this turn is judged against it, which is
  // where the expensive prefix breaks happen. See cacheRoundTracker.js.
  const cacheRounds = createCacheRoundTracker({ carried: priorContext?._cacheRoundState ?? null });

  
  Object.assign(turn, { toolOutputCap, config, originalMessages, message, agentId, agentContext, voiceMode, textMode, skillId, skillInstructions, skillName, skillDescription, skillAllowedTools, runtime, reasoningEnabled, reasoningValue, resolvedProvider, resolvedModel, providerChain, messageInput, streamAbortController, abortFromSupervisor, detachCancelOnClose, runtimeTimeout, isNewConversation, conversationId, userMessageId, sendEvent, unfirehoseSession, openToolCalls, allToolCallsForLogging, executionStartTime, toolExecutionIds, latestUserMessage, conversationContext, priorContext, tokenAccumulator, cacheRounds, activeRun, framedDeltas, lineFramer, requestHasPin, __routing, __routingSettings, __dynamicRouting, workspaceHasAiOverride, persistDefaultNormalized, rawEnabledTools, storedConvSettings, convSettings, resolvedTurn, resumedPrefix, seededCalibration, rawSendEvent });
  return { earlyReturn: false };
}
