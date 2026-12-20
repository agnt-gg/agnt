import { getVirtualAgent } from './virtualAgent.js';
import { isDefaultSkill } from '../../utils/skillTrust.js';
import { skillCatalogGist } from '../../utils/skillCatalogGist.js';
import { buildMemoryDigest } from '../../utils/memoryDigest.js';
import { getAvailableToolSchemas } from './tools.js';
import { resolveAssignedToolNames, displayToolName, missingToolsNotice } from './legacyToolAliases.js';
import { selectTools, getToolsForCategories, DEFAULT_TOOLS, CORE_PRIMITIVES, DYNAMIC_GROUP_MATCHERS } from './toolSelector.js';
import { getPluginToolIndex, pluginToolsByCategory, choosePluginResidency } from './pluginToolIndex.js';
import { buildUnifiedSystemPrompt } from './system-prompts/buildUnifiedPrompt.js';
import {
  buildGateInputs,
  resolveResidentElements,
  ORCHESTRATOR_RESIDENT_GROUPS,
  DEFERRED_MODE_RESIDENT_TOOLS,
} from './system-prompts/promptElements.js';
import { loadWorkspaceContextSection } from './workspaceContext.js';
import { isCanvasTurn } from './pageContext.js';
import { estimateTokens, estimateToolTokens } from '../../utils/contextManager.js';
import { buildVoiceRegisterSection } from './system-prompts/voiceRegister.js';
import { buildTextRegisterSection } from './system-prompts/textRegister.js';
import { loadConversationRoleSection, withoutMainChatOnlyTools } from './system-prompts/conversationRole.js';
import { buildDeferredCatalog } from './deferredTools.js';
import { createExpiringLoader } from '../../utils/expiringLoader.js';

import {
  AGENT_DEFAULT_TOOLS,
  WHITELIST_VERBATIM_BUDGET_TOKENS,
  KEYWORD_RESIDENT_PROVIDERS,
  isKeywordResidentProvider,
  loadAsyncToolsEnabled,
  turnToolRegistry,
  getUnifiedToolSchemas,
  getSavedAgentToolSchemas,
} from './chatToolSurface.js';
export { AGENT_DEFAULT_TOOLS, WHITELIST_VERBATIM_BUDGET_TOKENS, KEYWORD_RESIDENT_PROVIDERS, isKeywordResidentProvider, turnToolRegistry };

const CHAT_OVERRIDES = {
  orchestrator: { maxToolRounds: 100, contextKey: null },
  agent: { maxToolRounds: 100, contextKey: 'agentContext' },
  workflow: { maxToolRounds: 25, contextKey: 'workflowContext' },
  tool: { maxToolRounds: 100, contextKey: 'toolContext' },
  widget: { maxToolRounds: 100, contextKey: 'widgetContext' },
  plugin: { maxToolRounds: 100, contextKey: 'pluginContext' },
  goal: { maxToolRounds: 100, contextKey: 'goalContext' },
  artifact: { maxToolRounds: 25, contextKey: 'codeContext' },
};

async function loadSkillsCatalogSection(context) {
  if (context._frozenSkillsCatalog !== undefined) return context._frozenSkillsCatalog;

  let skillsCatalogSection = '';
  try {
    const { buildSkillCatalog, buildSkillActivationInstructions, collectCatalogEntries } = await import('../SkillService.js');
    const catalogEntries = await collectCatalogEntries(context.userId);

    if (catalogEntries.length > 0) {
      const featured = await loadFeaturedSkillKeys(context.userId, catalogEntries);
      skillsCatalogSection = '\n' + buildSkillCatalog(catalogEntries, { featured }) + '\n\n' + buildSkillActivationInstructions() + '\n';
    }
  } catch (e) {
    console.warn('[chatConfigs] Failed to build skill catalog:', e.message);
  }

  context._frozenSkillsCatalog = skillsCatalogSection;
  return skillsCatalogSection;
}

/**
 * A skill keeps its gist line when it is part of this user's working set:
 * among the most-activated skills covering FEATURED_COVERAGE of activations
 * in the window, or used at all very recently (see selectFeaturedSkills).
 */
const FEATURED_SKILL_WINDOW_DAYS = 90;
const FEATURED_RECENT_DAYS = 7;
/**
 * Below this many featured skills there is no usage signal worth trusting
 * (a new install), so every skill keeps its gist, as before.
 */
const MIN_FEATURED_SKILLS = 20;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The stats summarise FEATURED_SKILL_WINDOW_DAYS of runs, so a few minutes of
 * staleness cannot change the featured tier, while the query behind them reads
 * every tool call in that window. Every new conversation, agent run and
 * workflow agent node asks for them, so one result per user is reused.
 */
const FEATURED_STATS_TTL_MS = 10 * 60 * 1000;
const activationStatsByUser = createExpiringLoader({
  ttlMs: FEATURED_STATS_TTL_MS,
  load: async (userId) => {
    const SkillModel = (await import('../../models/SkillModel.js')).default;
    return SkillModel.activationStats(userId, new Date(Date.now() - FEATURED_SKILL_WINDOW_DAYS * DAY_MS).toISOString());
  },
});

/**
 * Normalized names of the skills this user actually works with, or null for
 * "feature everything". The rest are listed by name only and are findable
 * with activate_skill search.
 */
async function loadFeaturedSkillKeys(userId, catalogEntries = []) {
  if (!userId) return null;
  try {
    const { normalizeSkillKey, selectFeaturedSkills } = await import('../SkillService.js');
    const now = Date.now();
    const stats = await activationStatsByUser.get(userId);
    const keys = selectFeaturedSkills(stats, {
      installed: catalogEntries.map((s) => normalizeSkillKey(s.name)),
      recentSince: new Date(now - FEATURED_RECENT_DAYS * DAY_MS).toISOString(),
    });
    return keys.size >= MIN_FEATURED_SKILLS ? keys : null;
  } catch (e) {
    console.warn('[chatConfigs] Skill usage unavailable, featuring every skill:', e.message);
    return null;
  }
}

async function loadFrozenMemorySection(context) {
  // The digest sits in the system block, and the system block is a cache
  // prefix — so it is resolved ONCE per conversation and then frozen. Recall
  // stays relevance-scoped (searchRelevant, 5 records) rather than the old
  // recency dump, but the bytes never move again once a conversation starts.
  //
  // Opt out only by setting memoryInSystemPrompt === false. Nothing does today:
  // the alternative — appending the digest to the newest user message — rewrites
  // that turn's bytes, so the NEXT request (which rebuilds history without the
  // digest) no longer matches the cached prefix. That is the exact regression
  // OrchestratorService.historyCacheStability.test.js was written to prevent.
  if (context._frozenMemorySection !== undefined) return context._frozenMemorySection;
  context._frozenMemorySection = '';
  if (context.memoryInSystemPrompt !== false && context.userId) {
    try {
      const Memory = (await import('../../models/AgentMemoryModel.js')).default;
      const memories = await Memory.searchRelevant({ userId: context.userId, agentId: context.agentId,
        query: context.latestUserMessage || '', limit: 5, promptInjection: true });
      const digest = buildMemoryDigest(memories, { estimate: estimateTokens });
      let section = digest.text || '';
      context._learningExposure = { memoryIds: digest.memoryIds, proposalIds: [] };
      if (!context.agentId || context.agentId === 'orchestrator') {
        try {
          const { getActivePromotedGuidance } = await import('../learning/learningRuntime.js');
          const selected = await getActivePromotedGuidance(context.userId, 'orchestrator', { withIds: true });
          const guidance = selected.map(item => item.text);
          context._learningExposure.proposalIds = selected.map(item => item.id);
          if (guidance.length) {
            section += '\n\n[AGNT ACTIVE RUNTIME GUIDANCE]\n' + guidance.map(g => '- ' + g).join('\n') + '\n[/AGNT ACTIVE RUNTIME GUIDANCE]';
          }
        } catch { /* learning runtime optional */ }
      }
      context._frozenMemorySection = section;
    } catch (error) { console.warn('[chatConfigs] Runtime memory unavailable:', error.message); }
  }
  return context._frozenMemorySection;
}

// Workspace context is read from disk. Frozen per conversation for the same
// reason the skills catalog and memory digest are: it sits in the system
// block, and the system block is a cache prefix. A 182-token section that
// silently re-read a changed directory listing mid-conversation would rewrite
// every cached message after it — measured at roughly $1.89 on a 178k-token
// conversation, i.e. hundreds of times what the section itself costs.
async function loadFrozenWorkspaceSection(context) {
  if (context._frozenWorkspaceSection !== undefined) return context._frozenWorkspaceSection;
  let section = '';
  try {
    section = await loadWorkspaceContextSection(context.userId);
  } catch (e) {
    console.warn('[chatConfigs] Failed to load workspace context:', e.message);
  }
  context._frozenWorkspaceSection = section;
  return section;
}

/**
 * Resolve the gated prompt blocks ONCE, on turn 1, and replay that decision.
 *
 * The gates read the resolved tool surface, which is append-only — so a block
 * can only ever switch ON. That satisfied the monotonicity property I tested
 * for, and still cost real money, because the system block is a CACHE PREFIX:
 * switching a block on at turn 4 rewrites every cached message before it.
 * Monotonic is not the same as constant, and only constant is free.
 *
 * Measured on a real conversation (2026-08-01): discover_tools pulled
 * generate_image and friends onto the surface mid-conversation, the image and
 * memory blocks flipped on, and the system prompt changed on turns 2 and 3
 * with no tool reorder at all.
 *
 * Freezing costs nothing in capability. A tool discovered after turn 1 gets its
 * guidance delivered in the discover_tools RESULT (see
 * promptElements.getGuidanceForTools), which lands in the append-only message
 * region where adding text is free.
 */
function loadFrozenPromptGates(context, asyncToolsEnabled) {
  if (Array.isArray(context._frozenPromptGates)) return context._frozenPromptGates;
  const gateInputs = buildGateInputs({
    toolSchemas: Array.isArray(context.toolSchemas) ? context.toolSchemas : [],
    asyncToolsEnabled,
    provider: context.normalizedProvider,
  });
  const { included } = resolveResidentElements(gateInputs);
  context._frozenPromptGates = [...included];
  return context._frozenPromptGates;
}

async function loadCustomInstructionsSection(context) {
  if (context._frozenCustomInstructions !== undefined) return context._frozenCustomInstructions;

  let customInstructionsSection = '';
  try {
    if (context.userId) {
      const UserModel = (await import('../../models/UserModel.js')).default;
      const settings = await UserModel.getUserSettings(context.userId);
      const raw = (settings.customInstructions || '').trim();
      if (raw) {
        customInstructionsSection = `## User's Custom System Instructions\nThese are the user's standing instructions for every Annie chat. Where they differ from the general guidance above, they take precedence, except on safety.\n\n${raw}`;
      }
    }
  } catch (e) {
    console.warn('[chatConfigs] Failed to load custom instructions:', e.message);
  }

  context._frozenCustomInstructions = customInstructionsSection;
  return customInstructionsSection;
}

// Resolve the per-user "Async tool execution" toggle. Cached on the context
// for the life of the chat turn so we hit the DB once even though both the
// tool-schema fetcher and the prompt builder need the answer. Defaults to
// FALSE (off) — async tool execution is an experimental opt-in capability;
// any failure to load the user's preference, missing userId, or unknown
// row falls back to off. Strict equality coercion (=== true) means anything
// other than an explicit `true` from the DB is treated as off.
async function buildSpecialtySkillsSection(assignedSkills, userId) {
  if (!Array.isArray(assignedSkills) || assignedSkills.length === 0) return '';
  try {
    const entries = [];
    const seenNames = new Set();
    const assignedSet = new Set(assignedSkills);

    try {
      const SkillDiscoveryService = (await import('../SkillDiscoveryService.js')).default;
      if (SkillDiscoveryService.initialized) {
        for (const ds of await SkillDiscoveryService.getSkillCatalogFor(userId)) {
          if (assignedSet.has(ds.name) || assignedSet.has(ds.slug)) {
            if (!isDefaultSkill(ds)) continue;
            entries.push({ name: ds.name, description: ds.description });
            seenNames.add(ds.name);
          }
        }
      }
    } catch {
      // Discovery service may not be initialized.
    }

    const SkillModel = (await import('../../models/SkillModel.js')).default;
    const records = await SkillModel.findByIds(assignedSkills);
    // findByIds is unscoped; apply findAll's rule so an id copied into an
    // agent cannot surface another account's skill.
    const readable = records.filter((s) => s.user_id === userId || s.is_builtin);
    for (const s of readable.filter(isDefaultSkill)) {
      const key = s.slug || s.name;
      if (!seenNames.has(key)) {
        entries.push({ name: key, description: s.description });
        seenNames.add(key);
      }
    }

    if (entries.length === 0) return '';
    // A gist, like the catalog: these lines say WHEN to activate, and the
    // playbook is one activate_skill call away. Full descriptions ran 600+
    // chars each, re-sent on every request of an agent chat.
    const lines = entries.map((e) => `- ${e.name}: ${skillCatalogGist(e.description)}`).join('\n');
    return `## Your Specialty Skills\nThese skills are your assigned domain expertise. Activate them proactively with the activate_skill tool whenever a request touches their domain — do not recreate their contents from memory:\n${lines}`;
  } catch (e) {
    console.warn('[chatConfigs] Failed to build specialty skills section:', e.message);
    return '';
  }
}

async function loadAgentOverride(context) {
  const isSavedAgent = context.agentId && context.agentId !== 'agent-chat';
  if (!isSavedAgent) return null;

  // DB-first: the saved agent record is the single source of truth for the
  // persona. Entry points (AgentService, agnt_chat tool, external bridges)
  // historically passed a pre-built mega-prompt in agentContext.systemPrompt
  // that duplicated platform blocks the unified builder already supplies —
  // preferring the DB row keeps the persona clean regardless of caller.
  try {
    const AgentModel = (await import('../../models/AgentModel.js')).default;
    const agent = getVirtualAgent(context) || await AgentModel.findOne(context.agentId);
    if (agent) {
      context.agentContext = {
        ...context.agentContext,
        name: agent.name,
        description: agent.description,
        systemPrompt: agent.systemPrompt || '',
      };
      // The surface step (getSavedAgentToolSchemas) runs first in every turn
      // and records what actually resolved; without it, show runtime names.
      const resolution = context._assignedTools?.agentId === context.agentId ? context._assignedTools : null;
      const assignedTools = resolution
        ? resolution.resolved
        : (Array.isArray(agent.assignedTools) ? agent.assignedTools : []).map(displayToolName);
      const missingNotice = missingToolsNotice(resolution?.missing);
      // Wording must match the actual tool surface: in restricted mode the
      // assigned list (plus baseline primitives) IS the complete toolset —
      // claiming a "full platform surface" would instruct the model to call
      // tools it cannot see.
      const isOpen = agent.toolAccessMode === 'open';
      let pinnedToolsSection = '';
      if (assignedTools.length > 0) {
        pinnedToolsSection = isOpen
          ? `## Your Core Tools\nThese tools are pinned to you and always available: ${assignedTools.join(', ')}.\nYou also have the full platform tool surface — use discover_tools to browse and load more when a task needs them.`
          : `## Your Core Tools\nYour assigned toolset: ${assignedTools.join(', ')} — plus the baseline tools in your schema list (web_search, memory, skills). This is your complete tool surface; if a request needs a capability outside it, say so plainly instead of improvising.`;
      } else if (!isOpen) {
        pinnedToolsSection = `## Your Tool Surface\nYou have a focused baseline toolset (web_search, memory recall/save, skill activation). If a request needs a capability outside it, say so plainly instead of improvising.`;
      }
      if (missingNotice) pinnedToolsSection = `${pinnedToolsSection}\n${missingNotice}`;
      return {
        name: agent.name,
        description: agent.description || '',
        systemPrompt: agent.systemPrompt || '',
        toolAccessMode: isOpen ? 'open' : 'restricted',
        specialtySkillsSection: await buildSpecialtySkillsSection(agent.assignedSkills, context.userId),
        pinnedToolsSection,
      };
    }
  } catch (e) {
    console.warn(`[chatConfigs] Failed to load agent ${context.agentId} from DB:`, e.message);
  }

  // Fallback for transient DB failures: use whatever the caller supplied.
  if (context.agentContext?.systemPrompt || context.agentContext?.name) {
    return {
      name: context.agentContext.name,
      description: context.agentContext.description || '',
      systemPrompt: context.agentContext.systemPrompt || '',
    };
  }
  return null;
}

async function buildPersonaOnlyPrompt(context, agentOverride, promptOptions) {
  const name = agentOverride?.name || 'the assistant';
  // Descriptions are free text and usually end with a period of their own.
  const description = (agentOverride?.description || '').trim().replace(/[.\s]+$/, '');
  const parts = [
    `You are ${name}${description ? ` — ${description}` : ''}.`,
    agentOverride?.systemPrompt || '',
  ];
  const sections = [];
  if (promptOptions.memory) sections.push(['memory', 'Memory', await loadFrozenMemorySection(context, context.agentId)]);
  if (promptOptions.skills) {
    const catalog = await loadSkillsCatalogSection(context);
    sections.push(['skills', 'Skills catalog', catalog]);
    context._skillsPromptText = { catalog: catalog || '', assigned: '' };
  }
  if (promptOptions.customInstructions) sections.push(['custom', 'Custom instructions', await loadCustomInstructionsSection(context)]);
  if (promptOptions.workspace) sections.push(['workspace', 'Workspace context', await loadFrozenWorkspaceSection(context)]);
  context._promptSections = [
    ...sections.map(([id, label, text]) => ({ id, label, tokens: estimateTokens(text || ''), frozen: true })),
    { id: 'agent', label: 'Agent override', tokens: estimateTokens(agentOverride?.systemPrompt || ''), frozen: true },
  ];
  parts.push(...sections.map(([, , text]) => text));
  return withCallerContract(parts.filter(Boolean).join('\n\n'), promptOptions, context);
}

/** The caller's own output contract goes last: the model weights the tail of the prompt heavily too. */
function withCallerContract(prompt, promptOptions, context) {
  if (!promptOptions?.append) return prompt;
  context._promptSections?.push({ id: 'append', label: 'Caller contract', tokens: estimateTokens(promptOptions.append), frozen: false });
  return `${prompt}\n\n${promptOptions.append}`;
}

const unifiedConfig = {
  name: 'unified',
  async getToolSchemas(context) {
    const requested = context.runtime?.tools;
    if (requested === 'none') return [];
    const schemas = await getUnifiedToolSchemas(context);
    if (!Array.isArray(requested)) return schemas;
    // Narrowing only: a named list selects from the surface this agent
    // already has. A name the agent is not allowed simply matches nothing.
    const wanted = new Set(requested);
    return schemas.filter((schema) => wanted.has(schema.function?.name));
  },
  async buildSystemPrompt(context) {
    const promptOptions = context.runtime?.prompt || null;
    const agentOverride = await loadAgentOverride(context);
    // Rebuilt below; never let a turn report the previous turn's skills.
    context._skillsPromptText = null;
    if (promptOptions?.platform === 'none') return buildPersonaOnlyPrompt(context, agentOverride, promptOptions);
    // Each section is skipped at the LOOKUP, not just left out of the text:
    // memory, skills and custom instructions are DB reads per call.
    const skillsCatalogSection = promptOptions?.skills === false ? '' : await loadSkillsCatalogSection(context);
    const memorySection = promptOptions?.memory === false ? '' : await loadFrozenMemorySection(context, context.agentId && context.agentId !== 'agent-chat' ? context.agentId : null);
    const customInstructionsSection = promptOptions?.customInstructions === false ? '' : await loadCustomInstructionsSection(context);
    const workspaceSection = promptOptions?.workspace === false ? '' : await loadFrozenWorkspaceSection(context);
    const asyncToolsEnabled = await loadAsyncToolsEnabled(context);

    // Every block the assembler appends is recorded and sized, so the context
    // panel itemizes the whole prompt instead of five dynamic rows and one
    // opaque "Core instructions" residue. All of them are conversation-stable.
    const blocks = [];
    const prompt = await buildUnifiedSystemPrompt(context, {
      blocks,
      skillsCatalogSection,
      memorySection,
      customInstructionsSection,
      workspaceSection,
      agentOverride,
      asyncToolsEnabled,
      residentElementIds: loadFrozenPromptGates(context, asyncToolsEnabled),
      // 'lean' keeps the tool and execution rules but drops what only a chat
      // window renders: artifacts, inline HTML, file embeds, chart guide.
      chatUiBlocks: promptOptions?.platform !== 'lean',
    });
    context._promptSections = blocks.map((b) => ({ id: b.id, label: b.label, tokens: estimateTokens(b.text), frozen: true }));
    // The exact skill text sent, so the manifest can list skills one by one
    // (see skillsInventory.js) rather than as one row of the system prompt.
    context._skillsPromptText = {
      catalog: skillsCatalogSection || '',
      assigned: agentOverride?.specialtySkillsSection || '',
    };

    // Main chat / sub-chat role: fixed for the conversation's life (the role
    // row is written before the conversation's first turn).
    const roleSection = promptOptions?.platform === 'lean' ? '' : await loadConversationRoleSection(context);
    let assembled = prompt;
    if (roleSection) {
      context._promptSections.push({ id: 'conversation-role', label: 'Conversation role', tokens: estimateTokens(roleSection), frozen: true });
      assembled = `${assembled}\n\n${roleSection}`;
    }

    // Voice and text-message guidance: in EVERY prompt, never per turn. The
    // system block is cached whole, so a section that appeared only on spoken
    // or texted turns re-wrote the system and the entire history at
    // cache-write price whenever the user switched between typing and talking.
    // Which turn is spoken/texted is carried by a marker on that user message
    // instead (turnRegister.js). Nothing here may read context.voiceMode or
    // context.textMode.
    const registersSection = `${buildVoiceRegisterSection()}\n\n${buildTextRegisterSection()}`;
    context._promptSections.push({ id: 'turn-registers', label: 'Voice and text-message turns', tokens: estimateTokens(registersSection), frozen: true });
    assembled = `${assembled}\n\n${registersSection}`;

    return withCallerContract(assembled, promptOptions, context);
  },
  maxToolRounds: 100,
  responseType: 'stream',
  contextKey: null,
};

const suggestionsConfig = {
  name: 'suggestions',
  async getToolSchemas() {
    return [];
  },
  buildSystemPrompt(context) {
    const { agentContext } = context;
    let availableToolsList = '';

    if (agentContext && agentContext.availableTools) {
      availableToolsList = agentContext.availableTools.map((tool) => `- ${tool.function.name}: ${tool.function.description}`).join('\n');
    }

    return `You are a helpful assistant that generates smart, contextual suggestions for the user based on their conversation history.

Your task is to analyze the conversation and generate 3 relevant suggestions that:
1. Build upon what was just discussed
2. Explore related topics or next logical steps
3. Showcase the available tools when appropriate

Available tools to reference in suggestions:
${availableToolsList}

Return ONLY a JSON array with exactly 3 suggestion objects, each with:
- text: The suggestion text (keep it concise, action-oriented)
- icon: An appropriate emoji or symbol

Make suggestions relevant to the conversation context.

IMPORTANT: Return ONLY the JSON array, no markdown formatting, no code blocks, no extra text.`;
  },
  maxToolRounds: 0,
  responseType: 'json',
  contextKey: 'agentContext',
};

export const CHAT_CONFIGS = {
  orchestrator: unifiedConfig,
  agent: unifiedConfig,
  workflow: unifiedConfig,
  tool: unifiedConfig,
  widget: unifiedConfig,
  goal: unifiedConfig,
  artifact: unifiedConfig,
  suggestions: suggestionsConfig,
};

/**
 * Providers whose first turn starts from keyword-matched tool groups instead of
 * the full resident set. AGNT Flash only: priced per fresh token, no cache-write
 * premium upstream. See the resident-groups note in the auto surface above.
 */
export function detectChatType(req, context = {}) {
  const path = req.path || req.route?.path || '';

  if (path.includes('/agent-chat')) return 'agent';
  if (path.includes('/workflow-chat')) return 'workflow';
  if (path.includes('/tool-chat')) return 'tool';
  if (path.includes('/widget-chat')) return 'widget';
  if (path.includes('/plugin-chat')) return 'plugin';
  if (path.includes('/goal-chat')) return 'goal';
  if (path.includes('/artifact-chat')) return 'artifact';
  if (path.includes('/suggestions')) return 'suggestions';

  const body = req.body || {};
  // Canvas turns carry several surfaces' state at once. The ladder below is
  // first-match-wins, so without this guard a canvas conversation with a
  // Workflow Forge window open would be classified 'workflow' and silently
  // drop from 100 tool rounds to 25 mid-task. `workspaceState` is sent by the
  // canvas and by nothing else.
  if (body.workspaceState) return 'orchestrator';
  if (body.agentId || body.agentContext || body.agentState) return 'agent';
  if (body.workflowId || body.workflowContext || body.workflowState) return 'workflow';
  if (body.toolId || body.toolContext || body.toolState) return 'tool';
  if (body.widgetId || body.widgetContext || body.widgetState) return 'widget';
  if (body.pluginContext || body.pluginState) return 'plugin';
  if (body.goalId || body.goalContext) return 'goal';
  if (body.codeId || body.codeContext) return 'artifact';
  if (context.type) return context.type;

  return 'orchestrator';
}

export function getChatConfig(chatType) {
  if (chatType === 'suggestions') return suggestionsConfig;

  const overrides = CHAT_OVERRIDES[chatType] || CHAT_OVERRIDES.orchestrator;
  if (!CHAT_OVERRIDES[chatType]) {
    console.warn(`Unknown chat type: ${chatType}, falling back to orchestrator`);
  }

  return {
    ...unifiedConfig,
    name: chatType,
    ...overrides,
    responseType: 'stream',
  };
}
