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
const __failoverMemory = new Map();
const pendingSteers = new Map();

async function handleSuggestions(req, res, config, userId, authToken) {
  if (!userId) {
    return res.status(400).json({ error: 'User ID is required for authentication.' });
  }

  const { lastUserMessage = '', lastAssistantMessage = '', agentContext, provider, model } = req.body;

  // Routed through ModelRouter — see generateSuggestions for the chain and
  // why the conversation id is deliberately left off.
  try {
    const systemPrompt = await config.buildSystemPrompt({ agentContext });
    const { complete } = await import('../../ai/ModelRouter.js');
    return res.json(await generateSuggestions({
      userId, authToken, systemPrompt, lastUserMessage, lastAssistantMessage, provider, model,
    }, complete));
  } catch (error) {
    console.warn('[Suggestions] Could not build the suggestion prompt:', error?.message || error);
    return res.json({ suggestions: fallbackSuggestions(), error: error?.message || 'Could not generate suggestions' });
  }
}


// Display order + friendly names for built-in subcategories. Maps each
// internal TOOL_GROUPS key to the bucket label users see in the dropdown.
// Order here = order in the UI (top-to-bottom).
const BUILTIN_DISPLAY_GROUPS = [
  { id: 'core', name: 'Core' },
  { id: 'shell', name: 'Shell & Terminal' },
  { id: 'agent_management', name: 'Agents' },
  { id: 'workflow_authoring', name: 'Workflows' },
  { id: 'goal_management', name: 'Goals' },
  { id: 'tool_authoring', name: 'Tool Forge' },
  { id: 'widget_authoring', name: 'Widgets' },
  { id: 'plugin_authoring', name: 'Plugin Forge' },
  { id: 'artifact_code', name: 'Artifacts' },
  { id: 'media', name: 'Media' },
  { id: 'email', name: 'Email' },
  { id: 'memory', name: 'Memory' },
  { id: 'tutorial', name: 'Guided Tours' },
  { id: 'agnt_platform', name: 'AGNT Platform' },
];

// Map built-in tools into subcategories using TOOL_GROUPS as the taxonomy.
// `agnt_platform` is a superset that pulls in many leaf-group tools — we
// process it LAST so a more specific group claims a tool first. Anything
// not in any group lands in "Other" so nothing disappears.
async function buildBuiltinSubcategories(tools) {
  const { TOOL_GROUPS, GROUP_DESCRIPTIONS } = await import('../toolSelector.js');
  const assigned = new Set();
  const toolsByGroup = {};
  for (const { id } of BUILTIN_DISPLAY_GROUPS) toolsByGroup[id] = [];

  const orderedGroups = BUILTIN_DISPLAY_GROUPS.filter((g) => g.id !== 'agnt_platform')
    .concat(BUILTIN_DISPLAY_GROUPS.filter((g) => g.id === 'agnt_platform'));

  for (const group of orderedGroups) {
    const names = TOOL_GROUPS[group.id] || [];
    for (const tool of tools) {
      if (assigned.has(tool.name)) continue;
      if (names.includes(tool.name)) {
        toolsByGroup[group.id].push(tool);
        assigned.add(tool.name);
      }
    }
  }

  const unassigned = tools.filter((t) => !assigned.has(t.name));
  const subcategories = [];
  for (const group of BUILTIN_DISPLAY_GROUPS) {
    const groupTools = toolsByGroup[group.id];
    if (!groupTools || groupTools.length === 0) continue;
    groupTools.sort((a, b) => a.name.localeCompare(b.name));
    subcategories.push({
      id: `builtin.${group.id}`,
      name: group.name,
      description: GROUP_DESCRIPTIONS[group.id] || '',
      tools: groupTools,
    });
  }
  if (unassigned.length > 0) {
    unassigned.sort((a, b) => a.name.localeCompare(b.name));
    subcategories.push({
      id: 'builtin.other',
      name: 'Other',
      description: 'Tools not yet bucketed into a sector.',
      tools: unassigned,
    });
  }
  return subcategories;
}

// Recursively sort a category's subcategories and tools A-Z by name.
// Mutates in place.
function sortCategoryTreeAlphabetically(category) {
  if (!category) return;
  if (Array.isArray(category.tools)) {
    category.tools.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  }
  if (Array.isArray(category.subcategories)) {
    category.subcategories.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    for (const sub of category.subcategories) {
      sortCategoryTreeAlphabetically(sub);
    }
  }
}

// Bucket plugin tools by their owning plugin so users see plugin names
// rather than a flat list of tool ids with no provenance.
function buildPluginSubcategories(pluginTools) {
  const byPlugin = new Map();
  for (const tool of pluginTools) {
    const key = tool.pluginName || '(unknown plugin)';
    if (!byPlugin.has(key)) byPlugin.set(key, []);
    byPlugin.get(key).push(tool);
  }
  const subcategories = [];
  const sortedPlugins = [...byPlugin.keys()].sort((a, b) => a.localeCompare(b));
  for (const pluginName of sortedPlugins) {
    const tools = byPlugin.get(pluginName);
    tools.sort((a, b) => a.name.localeCompare(b.name));
    subcategories.push({
      id: `plugin.${pluginName.toLowerCase().replace(/\s+/g, '-')}`,
      name: pluginName,
      description: '',
      tools,
    });
  }
  return subcategories;
}

async function getAvailableTools(req, res) {
  try {
    const { getAvailableToolSchemas } = await import('../tools.js');
    const toolRegistry = (await import('../toolRegistry.js')).default;
    await toolRegistry.ensureInitialized();

    const allSchemas = await getAvailableToolSchemas({ userId: req.user?.userId || req.user?.id || null });

    // Build schema lookup map
    const schemaMap = new Map();
    for (const schema of allSchemas) {
      const name = schema.function?.name;
      if (name) {
        schemaMap.set(name, { name, description: schema.function.description || '' });
      }
    }

    // Plugin tool names — anything truly user-installed via the .agnt plugin
    // pipeline. We compute this first so we can subtract it from "Built In".
    const pluginNameSet = new Set();
    const pluginTools = toolRegistry.getAllPluginTools().map((t) => {
      const name = t.openApiSchema?.function?.name || t.type.replace(/-/g, '_');
      pluginNameSet.add(name);
      return {
        name,
        description: t.description || schemaMap.get(name)?.description || '',
        pluginName: t.pluginName || null,
      };
    });

    // MCP tool categories — a single top-level "MCP" group with one
    // subcategory per discovered server. Names are namespaced as
    // `mcp__server__tool` and MUST be excluded from "Built In" below so
    // they only appear in their own MCP category. Without this exclusion
    // the same tool appears in both lists, and toggling either category's
    // group checkbox flips the shared state in both — the "conflict" the
    // user sees in the dropdown.
    //
    // Recurses into subcategories: the parent MCP group has empty
    // `tools: []` and the real tools live in `subcategories[].tools`.
    let mcpCategories = [];
    const mcpNameSet = new Set();
    const collectToolNames = (cat) => {
      for (const tool of cat.tools || []) {
        if (tool.name) mcpNameSet.add(tool.name);
      }
      for (const sub of cat.subcategories || []) {
        collectToolNames(sub);
      }
    };
    try {
      const { default: MCPToolService } = await import('../../MCPToolService.js');
      mcpCategories = await MCPToolService.getCategories();
      for (const cat of mcpCategories) {
        collectToolNames(cat);
      }
    } catch (err) {
      console.warn('[OrchestratorService] Failed to load MCP categories:', err.message);
    }

    // Built In = everything else surfaced by getAvailableToolSchemas().
    // The unified registry now aggregates from many internal sources (native,
    // agent, workflow, goal, code, tool-forge, widget, registry library),
    // so we treat the schemaMap as the source of truth and exclude plugin
    // and MCP tools — those have their own categories.
    const builtInTools = [];
    for (const [name, info] of schemaMap) {
      if (pluginNameSet.has(name)) continue;
      if (mcpNameSet.has(name)) continue;
      builtInTools.push({ name, description: info.description });
    }
    builtInTools.sort((a, b) => a.name.localeCompare(b.name));

    // Build response in the canonical order:
    //   1. Built In  (subdivided by sector — Agents / Workflows / Goals /
    //      Tool Forge / Widgets / Artifacts / Media / etc.). The frontend
    //      may re-split this into Specialty Tools + System Tools when the
    //      channel has locked specialty tools; otherwise it renders the
    //      nested sectors directly.
    //   2. Plugins  (subdivided by plugin name, so each plugin's tools are
    //      grouped under their owning plugin rather than dumped in one
    //      A-Z flat list with no provenance).
    //   3. MCP  (single top-level entry; per-server entries are nested
    //      subcategories inside it, kept hierarchical so users with many
    //      MCP servers don't get a flat wall of top-level categories)
    const builtinSubcategories = await buildBuiltinSubcategories(builtInTools);
    const categories = [
      {
        id: 'builtin',
        name: 'Built In',
        description: 'Tools that ship with AGNT — system, agents, workflows, widgets, tool forge, code, and platform integrations.',
        locked: false,
        // Keep the flat list available for any legacy reader, but the
        // frontend prefers `subcategories` when present.
        tools: [],
        subcategories: builtinSubcategories,
      },
    ];

    if (pluginTools.length > 0) {
      categories.push({
        id: 'plugins',
        name: 'Plugins',
        description: 'Tools from installed plugins',
        locked: false,
        tools: [],
        subcategories: buildPluginSubcategories(pluginTools),
      });
    }

    // mcpCategories is now a single-element array containing the parent
    // "MCP" group with `subcategories: [<server>, <server>, ...]`. Append
    // it last so it sits beneath Built In + Plugins in the dropdown.
    for (const cat of mcpCategories) {
      categories.push(cat);
    }

    // Recursive A-Z sort: every subcategory list and every tools list
    // throughout the tree gets sorted by display name. Built In, Plugins,
    // and MCP all get consistent alphabetical ordering inside their
    // top-level buckets. (Top-level order — Built In → Plugins → MCP —
    // is intentional and preserved.)
    for (const cat of categories) {
      sortCategoryTreeAlphabetically(cat);
    }

    res.json({ categories });
  } catch (error) {
    console.error('Error getting available tools:', error);
    res.status(500).json({ error: 'Failed to get available tools' });
  }
}

export { handleSuggestions, BUILTIN_DISPLAY_GROUPS, buildBuiltinSubcategories, sortCategoryTreeAlphabetically, buildPluginSubcategories, getAvailableTools };
