import { buildDeferredCatalog } from './deferredTools.js';
import { getVirtualAgent } from './virtualAgent.js';
import { getAvailableToolSchemas } from './tools.js';
import { resolveAssignedToolNames, displayToolName, missingToolsNotice } from './legacyToolAliases.js';
import { selectTools, getToolsForCategories, DEFAULT_TOOLS, CORE_PRIMITIVES, DYNAMIC_GROUP_MATCHERS } from './toolSelector.js';
import { getPluginToolIndex, pluginToolsByCategory, choosePluginResidency } from './pluginToolIndex.js';
import { ORCHESTRATOR_RESIDENT_GROUPS, DEFERRED_MODE_RESIDENT_TOOLS } from './system-prompts/promptElements.js';
import { isCanvasTurn } from './pageContext.js';
import { estimateToolTokens } from '../../utils/contextManager.js';
import { withoutMainChatOnlyTools } from './system-prompts/conversationRole.js';

export const AGENT_DEFAULT_TOOLS = new Set([
  'discover_tools',
  'web_search',
  // Memory recall — default-on for every saved agent chat. Toggleable from
  // the per-channel tool selector if the user wants to opt out.
  'recall',
  'list_recent',
  'get_trace',
  // Skills + memory write-side. The unified prompt instructs every agent to
  // call activate_skill for catalog skills and save_agent_memory to persist
  // learnings — these MUST be in the schema list or the model improvises
  // (wrong skills, recreated content, no persistence). See PRD discussion:
  // agents were being told about tools they could not call.
  'activate_skill',
  'save_agent_memory',
  'get_agent_memories',
  'record_memory_use',
]);


export const KEYWORD_RESIDENT_PROVIDERS = Object.freeze(new Set(['agnt']));
export function isKeywordResidentProvider(provider) {
  return KEYWORD_RESIDENT_PROVIDERS.has(String(provider || '').toLowerCase());
}


export async function loadAsyncToolsEnabled(context) {
  if (context._frozenAsyncToolsEnabled !== undefined) return context._frozenAsyncToolsEnabled;

  let asyncToolsEnabled = false;
  try {
    if (context.userId) {
      const UserModel = (await import('../../models/UserModel.js')).default;
      const settings = await UserModel.getUserSettings(context.userId);
      asyncToolsEnabled = settings.asyncToolsEnabled === true;
    }
  } catch (e) {
    console.warn('[chatConfigs] Failed to load asyncToolsEnabled:', e.message);
  }

  context._frozenAsyncToolsEnabled = asyncToolsEnabled;
  return asyncToolsEnabled;
}

// Resolve the agent's assignedSkills (ids, names, or slugs) to catalog
// entries so the prompt can highlight them as the agent's specialty. Returns
// '' when the agent has no assigned skills or resolution fails.

export function getForcedToolGroups(context) {
  const groups = new Set();

  if (context.workflowId || context.workflowContext || context.workflowState) {
    groups.add('workflow_authoring');
    groups.add('agnt_platform');
  }
  if (context.agentId === 'agent-chat') {
    groups.add('agent_management');
    groups.add('agnt_platform');
  }
  if (context.toolId || context.toolContext || context.toolState) {
    groups.add('tool_authoring');
    groups.add('agnt_platform');
  }
  if (context.widgetId || context.widgetContext || context.widgetState) {
    groups.add('widget_authoring');
    groups.add('agnt_platform');
  }
  if (context.pluginContext || context.pluginState) {
    groups.add('plugin_authoring');
    groups.add('agnt_platform');
  }
  if (context.goalId || context.goalContext) {
    groups.add('goal_management');
    groups.add('agnt_platform');
  }
  if (context.codeId || context.codeContext) {
    groups.add('artifact_code');
  }
  if (context.imageData && context.imageData.length > 0) {
    groups.add('media');
  }

  if (groups.size > 0) groups.add('core');
  return groups;
}

// Backend mirror of the frontend SIDEBAR_DEFAULTS in chatChannelConfig.js.
// If a sidebar chat reaches the backend without an explicit enabledTools list
// (older client, malformed request, etc.), we still cap its tool surface to
// the page's specialty set instead of falling through to "everything in the
// matched groups". Mirrors must stay in sync with the frontend file.
// Tools that ALWAYS get unioned into the final whitelist for every chat
// surface regardless of what the user has selected. These are system
// primitives — capabilities the assistant must always know about even when
// the user has narrowed the per-channel selector. Without this, the v0.5.7
// strict-scoping silently hides MCP awareness from users who don't have
// `mcp_client` in their saved enabledTools list.
const UNIVERSAL_TOOLS = new Set([
  'mcp_client',
  // Tutorial / in-app guidance — every chat surface should be able to point
  // at UI elements or run a guided tour, regardless of specialty.
  'list_tutorial_targets',
  'highlight_element',
  'start_guided_tour',
  'end_guided_tour',
  'scan_page_elements',
]);

// NOTE ON MCP: `mcp__<server>__<tool>` entries used to be matched here by
// PREFIX, making every MCP tool implicitly universal — i.e. resident on every
// surface, on every turn, exempt from keyword gating and exempt from a
// restricted agent's declared tool ceiling. Measured live 2026-07-31: 78
// tools / 25,415 tokens, 67% of the whole discovery-path surface. They are now
// an ordinary gated category (`mcp` in DYNAMIC_GROUP_MATCHERS), keyword-
// triggered and loadable via discover_tools. `mcp_client` remains universal so
// the servers themselves are always discoverable. Availability unchanged;
// residency no longer assumed.
function isUniversalToolName(name) {
  return Boolean(name) && UNIVERSAL_TOOLS.has(name);
}

// Always-on = universal system primitives + the read-only CORE_PRIMITIVES.
// Both ride along regardless of what a channel has saved, because a saved
// `enabledTools` list is a frozen snapshot of the registry at save time and
// can never grow to include a later built-in on its own.
//
// Deliberately NOT applied to restricted saved agents: there `assignedTools`
// is a user-declared ceiling, and silently widening it would break that
// contract. Restricted agents keep UNIVERSAL_TOOLS only, as before.
function isAlwaysOnToolName(name) {
  if (!name) return false;
  return isUniversalToolName(name) || CORE_PRIMITIVES.has(name);
}

/**
 * Tools that REPLACE earlier ones, successor -> the predecessors it absorbs.
 *
 * WHY PERMISSION MUST BE INHERITED. A saved `enabledTools` selection is an
 * enumerated snapshot of the registry from the moment the user last touched
 * the tool selector, and it is applied as a hard ceiling that bounds even
 * discover_tools. When we consolidate three tools into one, the new name is
 * absent from every existing snapshot — so a user who explicitly enabled
 * browsing loses it, with no way to notice and no healing path. Measured live
 * 2026-09-01: the `browser` group filtered to zero members and disappeared
 * from discover_tools entirely, while the legacy tools it replaced stayed
 * visible in the same channel.
 *
 * This is NOT a blanket grant. The successor is permitted only where the user
 * already permitted something it replaces, so the ceiling still means exactly
 * what the user chose — it just survives us renaming the thing they chose.
 * A channel that never enabled browsing still gets nothing.
 */
const TOOL_SUCCESSORS = {
  browser: ['ai_browser_use', 'ai_browser_control', 'ai_browser_act'],
};

/**
 * The channel's selection, widened by inherited permissions.
 *
 * Memoised on the context because it is read by both the ceiling and the
 * runtime filter, and both must agree — a successor permitted by one and
 * refused by the other would be reachable but never resident.
 *
 * `context.enabledTools` itself is left untouched so provenance can still
 * distinguish what the user literally ticked from what was inherited.
 */
function permittedSelection(context) {
  if (!(context.enabledTools instanceof Set)) return null;
  if (context._permittedSelection instanceof Set) return context._permittedSelection;

  const permitted = new Set(context.enabledTools);
  for (const [successor, predecessors] of Object.entries(TOOL_SUCCESSORS)) {
    if (predecessors.some((p) => permitted.has(p))) permitted.add(successor);
  }
  context._permittedSelection = permitted;
  return permitted;
}

/**
 * ENABLED-TOOLS IS A CEILING, NOT A MANIFEST.
 *
 * A saved `enabledTools` list answers "what is this channel ALLOWED to use?".
 * It was being read as "what must be LOADED every turn?", which are different
 * questions with wildly different costs. Because the frontend enumerates the
 * registry into that list, ticking a box once made a schema resident forever.
 *
 * The previous mitigation was a COVERAGE percentage: a list covering >=95% of
 * the registry was treated as "no opinion" and degraded to discovery mode.
 * That fails exactly where it matters — measured live 2026-07-31, the main
 * orchestrator chat carried a 138-tool list at 42.5% coverage, sailed under
 * the threshold, and was honoured verbatim at 57,274 tokens per turn. A list
 * is not "curated" because it omits half the registry; it is curated when it
 * is SMALL. Coverage measured the wrong axis; cost is the axis that hurts.
 *
 * So: if the permitted surface is cheap, ship it verbatim and honour the
 * selection exactly. If it is expensive, keep it as the OUTER BOUND and let
 * the ordinary gating (DEFAULT_TOOLS + keyword groups + discover_tools)
 * choose what is resident inside it. Nothing the user permitted becomes
 * unreachable — discover_tools is bounded by the same ceiling (see
 * `_toolCeiling`), so everything permitted stays one call away.
 *
 * THRESHOLD DERIVATION (not a guess): on this 325-tool install DEFAULT_TOOLS
 * — the always-on baseline every chat pays unconditionally — measures 10,642
 * tokens. A selection costing no more than the baseline is not what anyone is
 * complaining about, so it ships untouched. 12,000 rounds that up for
 * headroom.
 */
export const WHITELIST_VERBATIM_BUDGET_TOKENS = 12_000;

/**
 * Resolve the channel's permitted tool set: the user's selection plus the
 * always-on primitives that must never be strandable by a stale snapshot.
 * Returns null when the client sent no selection at all ("no opinion").
 */
function resolveToolCeiling(context, allSchemas) {
  const selection = permittedSelection(context);
  if (!selection) return null;
  const ceiling = new Set();
  for (const s of allSchemas) {
    const name = s.function?.name;
    if (!name) continue;
    if (selection.has(name) || isAlwaysOnToolName(name)) ceiling.add(name);
  }
  return ceiling;
}

// Append-only tool ordering for the discovery path. Without this, a newly
// matched keyword group interleaves its tools at their registry positions,
// shifting every later schema and invalidating the provider's cached prompt
// prefix from the first moved entry onward. We remember first-seen order per
// conversation (_toolOrder — persisted across turns like _loadedToolGroups)
// and emit previously seen tools in their original order, then new arrivals
// appended — so each turn's tools array is an exact prefix-extension of the
// last. discover_tools mid-turn appends register their names directly (see
// OrchestratorService dynamic loading) so the next turn replays the same
// order.
// Record WHY each tool made it into the request, plus the shape of the
// surface as a whole. The selection rules already know all of this — without
// capturing it here the reason is lost by the time the panel renders, and
// "why is my context 120k" becomes unanswerable from the UI.
function recordToolManifest(context, { schemas, registryTotal, mode, provenance, groups, deniedCount }) {
  context._toolProvenance = provenance || {};
  context._toolSurfaceMeta = {
    registryTotal: registryTotal || 0,
    mode,
    groups: groups ? [...groups] : [],
    deniedCount: deniedCount || 0,
  };
  return schemas;
}

export function applyStableToolOrder(context, schemas) {
  const priorOrder = Array.isArray(context._toolOrder) ? context._toolOrder : [];
  const byName = new Map();
  const unnamed = [];
  for (const s of schemas) {
    const n = s.function?.name;
    if (n && !byName.has(n)) byName.set(n, s);
    else if (!n) unnamed.push(s);
  }
  const ordered = [];
  const seen = new Set();
  for (const n of priorOrder) {
    const s = byName.get(n);
    if (s && !seen.has(n)) {
      ordered.push(s);
      seen.add(n);
    }
  }
  const appended = [];
  for (const [n, s] of byName) {
    if (!seen.has(n)) {
      ordered.push(s);
      seen.add(n);
      appended.push(n);
    }
  }
  // Names absent this turn (e.g. a plugin briefly uninstalled) keep their
  // slot in _toolOrder so a later return doesn't reshuffle the array.
  const priorSet = new Set(priorOrder);
  context._toolOrder = [...priorOrder, ...appended.filter((n) => !priorSet.has(n))];
  return [...ordered, ...unnamed];
}

// mcp_client is a universal capability — every sidebar chat needs awareness
// of MCP servers regardless of its specialty. Including it in every list so
// the strict-scoping introduced in v0.5.7 doesn't accidentally hide it.
// Memory recall tools — default-on for every sidebar chat. They're not
// "specialty" in the page-specific sense (the page works without them) but
// they're useful enough across surfaces that we include them in the default
// tool list so first-open chats have them. The frontend treats them as
// regular toggleable tools — users can turn them off per-channel.
const MEMORY_DEFAULTS = ['recall', 'list_recent', 'get_trace'];

const SIDEBAR_SPECIALTY = {
  agent: ['generate_agent', 'modify_agent', 'save_agent', 'load_agent', 'delete_agent', 'list_agents', 'run_agent', 'get_agnt_api', 'mcp_client', ...MEMORY_DEFAULTS],
  workflow: ['update_workflow', 'revert_workflow', 'list_workflow_versions', 'create_checkpoint', 'get_available_tool_node_types', 'get_node_type_schema', 'start_workflow', 'stop_workflow', 'get_agnt_api', 'mcp_client', ...MEMORY_DEFAULTS],
  tool: ['generate_tool_update', 'save_tool', 'load_tool', 'delete_tool', 'list_tools', 'run_tool', 'get_agnt_api', 'mcp_client', ...MEMORY_DEFAULTS],
  widget: ['edit_widget_code', 'generate_widget', 'update_widget_config', 'save_widget', 'load_widget', 'get_agnt_api', 'mcp_client', ...MEMORY_DEFAULTS],
  // web_search/web_scrape ride along: wrapping a third-party API starts with
  // reading its documentation.
  plugin: ['generate_plugin', 'edit_plugin_file', 'write_plugin_file', 'delete_plugin_file', 'install_plugin', 'test_plugin_tool', 'load_plugin', 'get_agnt_api', 'web_search', 'web_scrape', 'mcp_client', ...MEMORY_DEFAULTS],
  artifact: ['read_file', 'write_file', 'edit_file', 'list_files', 'grep_files', 'glob_files', 'query_data', 'get_agnt_api', 'mcp_client', ...MEMORY_DEFAULTS],
};

function detectSidebarSpecialty(context) {
  // A One Canvas turn federates MANY surfaces, so no single specialty applies.
  // Narrowing here would be a severe regression rather than a safety net: the
  // canvas chat is an orchestrator chat, and the first ladder rung that
  // matched (say `workflowState`, because a Workflow Forge window is open)
  // would strip shell, files, search and everything else off a chat the user
  // expects to be fully capable. The canvas keeps the orchestrator's dynamic
  // selection — which already carries every forge group resident (see
  // ORCHESTRATOR_RESIDENT_GROUPS), so nothing is lost by declining to narrow.
  if (isCanvasTurn(context)) return null;
  if (context.agentId === 'agent-chat') return SIDEBAR_SPECIALTY.agent;
  if (context.workflowId || context.workflowContext || context.workflowState) return SIDEBAR_SPECIALTY.workflow;
  if (context.toolId || context.toolContext || context.toolState) return SIDEBAR_SPECIALTY.tool;
  if (context.widgetId || context.widgetContext || context.widgetState) return SIDEBAR_SPECIALTY.widget;
  if (context.pluginContext || context.pluginState) return SIDEBAR_SPECIALTY.plugin;
  if (context.codeId || context.codeContext) return SIDEBAR_SPECIALTY.artifact;
  return null;
}

export async function getSavedAgentToolSchemas(context, allSchemas) {
  const AgentModel = (await import('../../models/AgentModel.js')).default;
  const agent = getVirtualAgent(context) || await AgentModel.findOne(context.agentId);
  // Stored names may be legacy website slugs ("gmail") from marketplace
  // listings published before runtime names were enforced; resolve them
  // against what is registered NOW. Recorded on the context because the
  // prompt is built after this, from the same turn's context.
  const registeredNames = new Set(allSchemas.map((s) => s.function?.name).filter(Boolean));
  const { resolved: assignedToolNames, missing } = resolveAssignedToolNames(agent?.assignedTools, registeredNames);
  context._assignedTools = { agentId: context.agentId, resolved: assignedToolNames, missing };
  if (missing.length) {
    console.warn(`[UnifiedChat] Agent ${context.agentId} has assigned tools that are not registered: ${missing.join(', ')}`);
  }

  // RESTRICTED mode (the DEFAULT): assignedTools are the ceiling — the agent
  // sees only its assigned tools + agent defaults + universal primitives.
  // The assigned checklist in the editor reads as a boundary, so it behaves
  // as one unless the user explicitly opts the agent into 'open' via the
  // Tool Access toggle in the agent editor.
  if (agent?.toolAccessMode !== 'open') {
    const allowedToolNames = new Set([...AGENT_DEFAULT_TOOLS, ...assignedToolNames, ...UNIVERSAL_TOOLS]);
    let restrictedSchemas = allSchemas.filter((tool) => {
      const name = tool.function?.name;
      return name && allowedToolNames.has(name);
    });
    if (context.enabledTools) {
      const runtimeAllowed = new Set([...context.enabledTools, ...UNIVERSAL_TOOLS]);
      restrictedSchemas = restrictedSchemas.filter((s) => {
        const name = s.function?.name;
        return name && runtimeAllowed.has(name);
      });
    }
    // A declared ceiling that discover_tools could step over is not a ceiling.
    context._toolCeiling = new Set(restrictedSchemas.map((s) => s.function.name));
    console.log(
      `[UnifiedChat] Saved-agent (restricted) tool surface for ${context.agentId}: ${restrictedSchemas.length} tools`
    );
    return restrictedSchemas;
  }

  // OPEN mode (opt-in via toolAccessMode='open'): a saved agent gets the
  // SAME dynamic tool system as the main orchestrator chat — DEFAULT_TOOLS
  // always on, keyword-triggered groups per message, discover_tools loads
  // persisted across turns via _loadedToolGroups — PLUS its assignedTools as
  // pins that are guaranteed present every turn regardless of keyword
  // matching. In this mode assignedTools is not a ceiling; it is the agent's
  // always-on core kit.
  const latestUserMessage = context.latestUserMessage || '';
  const { matchedGroups } = selectTools(allSchemas, latestUserMessage);
  const forcedGroups = getForcedToolGroups(context);
  const previousGroups = context._loadedToolGroups || new Set();
  const allGroups = new Set([...previousGroups, ...matchedGroups, ...forcedGroups]);

  const groupToolNames = new Set();
  for (const group of allGroups) {
    const tools = getToolsForCategories(allSchemas, [group]);
    for (const t of tools) {
      if (t.function?.name) groupToolNames.add(t.function.name);
    }
  }

  const pinned = new Set(assignedToolNames); // resolved names, see getSavedAgentToolSchemas
  let filteredSchemas = allSchemas.filter((schema) => {
    const name = schema.function?.name;
    if (!name) return false;
    if (pinned.has(name)) return true;
    if (DEFAULT_TOOLS.has(name)) return true;
    if (AGENT_DEFAULT_TOOLS.has(name)) return true;
    if (isUniversalToolName(name)) return true;
    return groupToolNames.has(name);
  });

  context._loadedToolGroups = allGroups;
  // Open mode has no declared ceiling of its own; only a runtime selection
  // can bound it.
  context._toolCeiling = resolveToolCeiling(context, allSchemas);

  // Runtime enabledTools (per-channel tool selector) still narrows — the
  // user's checkboxes are the single source of truth when present. Universal
  // primitives ride along as always.
  if (context.enabledTools) {
    // permittedSelection, not enabledTools: a selection saved before a
    // consolidation must still permit the tool that replaced what it named.
    const runtimeAllowed = new Set([...permittedSelection(context), ...UNIVERSAL_TOOLS]);
    filteredSchemas = filteredSchemas.filter((s) => {
      const name = s.function?.name;
      return name && runtimeAllowed.has(name);
    });
  }

  console.log(
    `[UnifiedChat] Saved-agent tool surface for ${context.agentId}: ${filteredSchemas.length} tools (${assignedToolNames.length} pinned, groups: [${[...allGroups].join(', ')}])`
  );
  const agentProv = {};
  const assigned = new Set(assignedToolNames);
  for (const s of filteredSchemas) {
    const n = s.function?.name;
    if (!n) continue;
    if (assigned.has(n)) agentProv[n] = { reason: 'assigned' };
    else if (AGENT_DEFAULT_TOOLS.has(n)) agentProv[n] = { reason: 'default' };
    else if (isUniversalToolName(n)) agentProv[n] = { reason: 'universal' };
    else agentProv[n] = { reason: 'group' };
  }
  return recordToolManifest(context, {
    schemas: applyStableToolOrder(context, filteredSchemas),
    registryTotal: allSchemas.length,
    mode: 'agent',
    provenance: agentProv,
    groups: allGroups,
  });
}

/**
 * The registry a chat turn draws tools from: this user's tools, shaped by their
 * async-tools setting, without Main-chat-only tools (start_chat belongs to the
 * Main chat alone, conversationRole.js) outside the Main chat.
 *
 * The turn's own surface and discover_tools' mid-turn loads both read it here.
 * They used to build it separately, and the mid-turn copy passed neither the
 * setting (so a discovered tool carried async parameters with it off) nor the
 * Main-chat filter.
 */
export async function turnToolRegistry(context) {
  const asyncEnabled = await loadAsyncToolsEnabled(context);
  return withoutMainChatOnlyTools(await getAvailableToolSchemas({ asyncEnabled, userId: context.userId || null }), context);
}

export async function getUnifiedToolSchemas(context) {
  // Set only on the auto path below; every other surface loads tools as before.
  context._deferredToolCatalog = null;
  const allSchemas = await turnToolRegistry(context);

  if (context.agentId && context.agentId !== 'agent-chat') {
    return getSavedAgentToolSchemas(context, allSchemas);
  }

  // The channel's CEILING: everything the user has permitted here, plus the
  // always-on read-only primitives. `null` means the client expressed no
  // opinion at all. An EMPTY selection is a real answer ("zero tools") and
  // resolves to a ceiling of just the always-on set — not to null.
  const namedSchemas = allSchemas.filter((s) => s.function?.name);
  const ceiling = resolveToolCeiling(context, allSchemas);
  // Published on the context so discover_tools cannot reveal or load past it
  // (see tools.js discover_tools, and the dynamic-load filter in
  // OrchestratorService). Without this the ceiling would bound the FIRST turn
  // and nothing after it.
  context._toolCeiling = ceiling;

  if (ceiling) {
    const ceilingSchemas = namedSchemas.filter((s) => ceiling.has(s.function.name));
    const ceilingTokens = estimateToolTokens(ceilingSchemas);

    if (ceilingTokens <= WHITELIST_VERBATIM_BUDGET_TOKENS) {
      // Cheap enough that gating would buy nothing: honour the selection
      // exactly, which is also what a deliberately narrow list expects.
      console.log(
        `[UnifiedChat] enabledTools ceiling ${ceilingSchemas.length} tools / ~${ceilingTokens} tok ` +
        `<= ${WHITELIST_VERBATIM_BUDGET_TOKENS} -> verbatim whitelist`
      );
      const prov = {};
      for (const s of ceilingSchemas) {
        const n = s.function.name;
        prov[n] = { reason: isAlwaysOnToolName(n) && !context.enabledTools.has(n) ? 'universal' : 'selected' };
      }
      return recordToolManifest(context, {
        // Append-only, same as the discovery path. The ceiling is the user's
        // checkbox selection, which they can change MID-CONVERSATION: ticking
        // one more tool re-emits this list in registry order, so the new entry
        // lands in the MIDDLE and every schema after it shifts. Measured on
        // the raw filter, a group arriving at slot 0 leaves 0.1% of the
        // previous 29.5k-char tools block byte-identical — which discards the
        // cached prefix for the tools AND all message history behind them.
        schemas: applyStableToolOrder(context, ceilingSchemas),
        registryTotal: namedSchemas.length, mode: 'whitelist', provenance: prov,
      });
    }

    console.log(
      `[UnifiedChat] enabledTools ceiling ${ceilingSchemas.length} tools / ~${ceilingTokens} tok ` +
      `> ${WHITELIST_VERBATIM_BUDGET_TOKENS} -> gating WITHIN the ceiling (permitted stays reachable via discover_tools)`
    );
  }

  // No explicit selection from the client. For sidebar chats, fall back to
  // the page's specialty set (mirrored from the frontend) so we never leak
  // tools the user hasn't asked for. For the orchestrator (no specialty
  // set), keep the dynamic keyword-driven group selection.
  const specialty = ceiling ? null : detectSidebarSpecialty(context);
  if (specialty) {
    const specialtySet = new Set(specialty);
    const allowed = new Set([...specialtySet, ...UNIVERSAL_TOOLS, ...CORE_PRIMITIVES]);
    const filteredSchemas = allSchemas.filter((s) => {
      const name = s.function?.name;
      return name && allowed.has(name);
    });
    context._toolCeiling = new Set(filteredSchemas.map((s) => s.function.name));
    console.log(`[UnifiedChat] Sidebar specialty fallback (no enabledTools sent) -> ${filteredSchemas.length} tools`);
    const prov = {};
    for (const s of filteredSchemas) {
      const n = s.function?.name;
      // `specialty` is an array; the old `specialty.has ? ...` guard was always
      // falsy, so every tool was credited as 'specialty' including universals.
      if (n) prov[n] = { reason: specialtySet.has(n) ? 'specialty' : 'universal' };
    }
    return recordToolManifest(context, {
      // Append-only for the same reason. A sidebar's specialty set is stable,
      // but the REGISTRY behind it is not — installing a plugin mid-session
      // renumbers registry positions and would reshuffle an established
      // surface. Replaying first-seen order makes that a no-op.
      schemas: applyStableToolOrder(context, filteredSchemas),
      registryTotal: allSchemas.length, mode: 'specialty', provenance: prov,
    });
  }

  const latestUserMessage = context.latestUserMessage || '';
  // Deferred conversations: a keyword match no longer loads tools into the
  // array (that rewrote the cached prefix); the model discovers them instead,
  // and discovery is free. Page-forced groups stay, as before.
  const deferredMode = context._toolLoadingMode === 'deferred';
  // Lean only for a conversation that started deferred with the lean profile;
  // see DEFERRED_MODE_RESIDENT_TOOLS for why the floor below does not apply.
  const leanSurface = deferredMode && context._residentProfile === 'lean';
  const { matchedGroups } = deferredMode ? { matchedGroups: new Set() } : selectTools(allSchemas, latestUserMessage);
  const forcedGroups = getForcedToolGroups(context);
  const previousGroups = context._loadedToolGroups || new Set();
  // EVERY STATIC GROUP IS RESIDENT FROM TURN 1.
  //
  // Keyword gating made sense while the alternative was a 300-schema surface,
  // but it optimises resident tokens — which are billed at the cache-READ rate
  // — by trading them for discoveries, which append to the tool array and
  // rewrite the system block plus every message after it at the WRITE rate.
  // Measured on a real conversation: the three turns that called discover_tools
  // read 48%/49%/26% from cache; the one turn that loaded nothing read 94.6%.
  //
  // ~22k extra resident tokens cost ~2.2k token-equivalents/turn once warm; one
  // avoided break on a 100k conversation saves ~190k. See
  // ORCHESTRATOR_RESIDENT_GROUPS. The large tail (MCP + installed plugins)
  // stays behind discover_tools, which is the surface that actually motivated
  // gating in the first place.
  // AGNT Flash: keyword-matched groups only, not every static group. The
  // argument above prices tokens Anthropic's way (cache WRITE 1.25x, read 0.1x).
  // AGNT Flash bills a cold turn at the full fresh-input rate and its upstream
  // charges nothing extra to write a cache, so ~19k tokens of unused tool
  // definitions made a one-line first message cost 28k tokens (measured
  // 2026-10-06). Everything else stays one discover_tools call away, and a
  // group, once loaded, stays (previousGroups), so the cached prefix holds.
  const keywordResident = !deferredMode && isKeywordResidentProvider(context.normalizedProvider);
  const allGroups = new Set([
    ...previousGroups,
    ...(leanSurface || keywordResident ? [] : ORCHESTRATOR_RESIDENT_GROUPS),
    ...matchedGroups,
    ...forcedGroups,
  ]);
  const leanResident = leanSurface ? new Set(DEFERRED_MODE_RESIDENT_TOOLS) : null;

  // INSTALLED PLUGINS ARE RESIDENT BY DEFAULT. Installing a plugin is the
  // user saying "I want to use this", and AGNT One has no tool selector to say
  // it twice: a plugin behind discover_tools was one the model routinely
  // concluded was not installed (reported 2026-10-20, Atlas Cloud). Each
  // plugin becomes a `plugin:<name>` group, so it persists in
  // _loadedToolGroups and the surface only grows within a conversation. Which
  // plugins, when they do not all fit, is choosePluginResidency
  // (pluginToolIndex.js): named in the message, then newest, then the budget.
  // Deferred conversations skip this the way they skip keyword groups: every
  // permitted plugin tool is already in their deferred catalog.
  const pluginIndex = deferredMode ? [] : await getPluginToolIndex(context.userId);
  const pluginTools = pluginToolsByCategory(pluginIndex);
  if (pluginIndex.length > 0) {
    const resident = choosePluginResidency({
      index: pluginIndex,
      schemasByName: new Map(namedSchemas.map((s) => [s.function.name, s])),
      message: latestUserMessage,
      sticky: previousGroups,
      permitted: (name) => !ceiling || ceiling.has(name),
    });
    for (const plugin of resident) allGroups.add(plugin.category);
  }

  const groupToolNames = new Set();
  // First group to contribute a tool is the one credited in the manifest.
  const groupOfTool = new Map();
  for (const group of allGroups) {
    const tools = getToolsForCategories(allSchemas, [group], { pluginTools });
    for (const t of tools) {
      const n = t.function?.name;
      if (!n) continue;
      groupToolNames.add(n);
      if (!groupOfTool.has(n)) groupOfTool.set(n, group);
    }
  }

  const dynamicMatchers = [...allGroups].map((g) => DYNAMIC_GROUP_MATCHERS[g]).filter(Boolean);

  const filteredSchemas = allSchemas.filter((schema) => {
    const name = schema.function?.name;
    if (!name) return false;
    // The ceiling wins over everything, including DEFAULT_TOOLS: a tool the
    // user unchecked stays off. Always-on primitives were folded INTO the
    // ceiling when it was resolved, so they survive this test by membership
    // rather than by exception.
    if (ceiling && !ceiling.has(name)) return false;
    if (leanResident) {
      // Lean: the measured core, plus whatever the page forces. DEFAULT_TOOLS
      // and the universal set stay reachable as deferred definitions.
      if (leanResident.has(name)) return true;
      for (const fn of dynamicMatchers) if (fn(name)) return true;
      return groupToolNames.has(name);
    }
    if (DEFAULT_TOOLS.has(name)) return true;
    for (const fn of dynamicMatchers) if (fn(name)) return true;
    // UNIVERSAL_TOOLS ride along on the orchestrator/keyword path too —
    // without this the tutorial tools only loaded when the user message
    // matched the `tutorial` trigger regex, which meant the assistant
    // couldn't proactively offer to highlight things mid-conversation.
    if (isUniversalToolName(name)) return true;
    return groupToolNames.has(name);
  });

  context._loadedToolGroups = allGroups;
  console.log(`[UnifiedChat] Tool groups: [${[...allGroups].join(', ')}] -> ${filteredSchemas.length} tools`);

  // Everything the channel permits that is not resident, sent as deferred
  // definitions (Anthropic) or loaded into history on discovery (Responses).
  // Only this path defers: whitelist and specialty surfaces are already small.
  context._deferredToolCatalog = deferredMode
    ? buildDeferredCatalog(
      namedSchemas.filter((s) => !ceiling || ceiling.has(s.function.name)),
      new Set(filteredSchemas.map((s) => s.function?.name)),
    )
    : null;

  const loadedNames = context._loadedToolNames || new Set();
  const prov = {};
  for (const s of filteredSchemas) {
    const n = s.function?.name;
    if (!n) continue;
    // Order matters: a tool pulled in mid-conversation by discover_tools is
    // reported as discovered even if a group later covers it, because that is
    // the event that actually changed the surface.
    if (loadedNames.has(n)) prov[n] = { reason: 'discovered' };
    else if (DEFAULT_TOOLS.has(n)) prov[n] = { reason: 'default' };
    else if (groupOfTool.has(n)) prov[n] = { reason: 'group', group: groupOfTool.get(n) };
    else if (isUniversalToolName(n)) prov[n] = { reason: 'universal' };
    else prov[n] = { reason: 'default' };
  }
  return recordToolManifest(context, {
    schemas: applyStableToolOrder(context, filteredSchemas),
    registryTotal: allSchemas.length,
    mode: ceiling ? 'auto-degraded' : 'auto',
    provenance: prov,
    groups: allGroups,
    deniedCount: ceiling ? Math.max(0, namedSchemas.length - ceiling.size) : 0,
  });
}

