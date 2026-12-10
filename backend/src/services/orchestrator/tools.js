import { registerPort, registerDefaultPort, getPort } from '../../utils/runtimePorts.js';
import { withToolActor, currentToolActor, hostedToolBoundaryRequired } from '../security/toolRunAuthority.js';
import { runActorFor, runAuthorizationFor } from '../authorization/runActor.js';
import { assetOwnersFor } from '../authorization/teamAssetOwner.js';
import { resolveToolCapabilities } from '../security/toolCapabilities.js';
import { isPluginTool } from '../security/memberSafePlugins.js';
import path from 'path';
import AGNT from '../../libs/agnt2.js';
import toolRegistry from './toolRegistry.js';
import { ASYNC_TOOL_PARAMS, isAsyncCapableSchema } from './asyncToolParams.js';
import { getGoalToolSchemas, executeGoalTool } from './goalTools.js';
import { getAgentToolSchemas, executeAgentTool } from './agentTools.js';
import { getWorkflowToolSchemas, executeWorkflowTool } from './workflowTools.js';
import { getCodeToolSchemas, executeCodeFunction } from './codeTools.js';
import { getToolForgeToolSchemas, executeToolForgeTool } from './toolForgeTools.js';
import { getWidgetToolSchemas, executeWidgetTool } from './widgetTools.js';
import { getPluginToolSchemas, executePluginTool } from './pluginTools.js';
import { getTutorialToolSchemas, executeTutorialTool } from './tutorialTools.js';
import { getAppearanceToolSchemas, executeAppearanceTool } from './appearanceTools.js';
import { getCanvasToolSchemas, executeCanvasTool, isCanvasTool } from './canvasTools.js';
import { getTaskToolSchemas, executeTaskTool } from './taskTools.js';
import AuthManager from '../auth/AuthManager.js';
import jwt from 'jsonwebtoken';
import ParameterResolver from '../../workflow/ParameterResolver.js';
import { createPluginAi } from '../ai/pluginAi.js';
import CustomToolModel from '../../models/CustomToolModel.js';
import { runCustomTool, isCustomToolSuccess, toToolSchema } from './customToolRunner.js';
import { hiddenOnThisInstance, isMissingProgramError, notInstalledMessage } from './localCliTools.js';
import { coerceArgumentTypes, applyDeclaredDefaults } from '../../utils/argumentCoercion.js';
import { checkAction, sanitizeArguments, scanOutput } from '../security/nopeService.js';
import { execTools } from './tools/execTools.js';
import { createWebAndDataTools } from './tools/webAndDataTools.js';
import { communicationTools } from './tools/communicationTools.js';
import { platformTools } from './tools/platformTools.js';
import { agentChatTools } from './tools/agentChatTools.js';
import { mediaTools } from './tools/mediaTools.js';



/**
 * Resolve data references in tool arguments
 * Replaces {{DATA_REF:id}} patterns with actual data from preserved content
 * @param {object} args - Tool arguments that may contain data references
 * @param {object} conversationContext - The conversation context containing preserved data
 * @returns {object} - Arguments with resolved data references
 */
function resolveDataReferences(args, conversationContext) {
  if (!conversationContext || !conversationContext.preservedContent) {
    return args;
  }

  // Recursively scan and replace data references
  function scanAndResolve(obj) {
    if (typeof obj === 'string') {
      // Check for {{DATA_REF:id}} pattern
      const dataRefMatch = obj.match(/^\{\{DATA_REF:(.+?)\}\}$/);
      if (dataRefMatch) {
        const dataId = dataRefMatch[1];
        if (conversationContext.preservedContent[dataId]) {
          console.log(`[Data Resolve] Resolved reference ${dataId} (${conversationContext.preservedContent[dataId].length} chars)`);
          return conversationContext.preservedContent[dataId];
        } else {
          console.warn(`[Data Resolve] Reference ${dataId} not found in preserved content`);
          return obj; // Return original if not found
        }
      }
      return obj;
    } else if (Array.isArray(obj)) {
      return obj.map((item) => scanAndResolve(item));
    } else if (obj !== null && typeof obj === 'object') {
      const newObj = {};
      for (const [key, value] of Object.entries(obj)) {
        newObj[key] = scanAndResolve(value);
      }
      return newObj;
    }
    return obj;
  }

  return scanAndResolve(args);
}

export { startWorkflow } from './tools/platformTools.js';
export { storedImageFor, resolveAnalyzeImageSource } from './tools/mediaTools.js';

export const TOOLS = {
  ...execTools,
  ...createWebAndDataTools((opts) => getAvailableToolSchemas(opts)),
  ...communicationTools,
  ...platformTools,
  ...agentChatTools,
  ...mediaTools,
};





/**
 * Inject async execution parameters into a tool schema
 */
function injectAsyncParams(schema) {
  if (!schema?.function?.parameters?.properties) return schema;
  // Documentation, not capability: the dispatcher reads `_executeAsync` off
  // the raw arguments of ANY tool. Skipping an instant tool here removes a
  // reminder the model does not need, never an ability it might want. See
  // asyncToolParams.js for the measurement that motivated the gate.
  if (!isAsyncCapableSchema(schema)) return schema;

  return {
    ...schema,
    function: {
      ...schema.function,
      parameters: {
        ...schema.function.parameters,
        properties: {
          ...schema.function.parameters.properties,
          ...ASYNC_TOOL_PARAMS,
        },
        // Don't add async params to required - they're always optional
      },
    },
  };
}

/**
 * @param {object} [options]
 * @param {boolean} [options.asyncEnabled=true] - When false, the universal
 *   async-control parameters (`_executeAsync`, `_interval`, `_stopAfter`,
 *   `_duration`, `_delayFirst`, `_estimatedMinutes`) are NOT grafted onto
 *   tool schemas. The LLM never sees them and will not call tools async.
 *   Used by the per-user "Async tool execution" toggle in chat surfaces.
 *   Defaults to true so unrelated callers (saved agents, goal flows,
 *   /api/tools listings, internal lookups) keep their current behaviour.
 */export async function getAvailableToolSchemas({ asyncEnabled = true, userId = null } = {}) {
  await toolRegistry.ensureInitialized();

  const nativeToolSchemas = Object.values(TOOLS).map((tool) => tool.schema);
  const agentToolSchemas = await getAgentToolSchemas();
  const workflowToolSchemas = await getWorkflowToolSchemas();
  const goalToolSchemas = getGoalToolSchemas();
  const codeToolSchemas = getCodeToolSchemas();
  const toolForgeToolSchemas = getToolForgeToolSchemas();
  const widgetToolSchemas = getWidgetToolSchemas();
  const pluginToolForgeSchemas = getPluginToolSchemas();
  const tutorialToolSchemas = getTutorialToolSchemas();
  const appearanceToolSchemas = getAppearanceToolSchemas();
  const canvasToolSchemas = getCanvasToolSchemas();
  const taskToolSchemas = getTaskToolSchemas();
  const registryToolSchemas = toolRegistry.getOpenApiSchemas();
  const { default: PluginAccounts } = await import('../../plugins/PluginAccountStore.js');
  const ownedPluginNames = new Set(await PluginAccounts.names(userId));
  const pluginToolSchemas = toolRegistry.getAllPluginTools().filter(tool => ownedPluginNames.has(tool.pluginName)).map(tool => tool.openApiSchema);

  // User-authored Tool Forge tools, discoverable so the LLM can see and the
  // validator can check their args. Scoped to the requesting user; off when no
  // userId is supplied so global callers keep the exact previous behavior.
  let customToolSchemas = [];
  if (userId) {
    try {
      const customTools = await CustomToolModel.findAllByUserId(userId);
      customToolSchemas = (customTools || []).filter((t) => t && t.type).map((t) => toToolSchema(t));
    } catch (err) {
      console.warn('[Orchestrator] Failed to load custom tool schemas:', err.message);
    }
  }

  // MCP tools are first-class entries — one schema per tool from each
  // configured MCP server. Lazy-imported so a slow/failed MCP discovery
  // never blocks normal tool resolution; failures degrade to an empty list.
  let mcpToolSchemas = [];
  try {
    const { default: MCPToolService } = await import('../MCPToolService.js');
    mcpToolSchemas = await MCPToolService.getSchemas();
  } catch (err) {
    console.warn('[Orchestrator] Failed to load MCP tool schemas:', err.message);
  }

  // Combine and deduplicate by function name to ensure unique tool names
  // Precedence is intentional: native/orchestrator tools win duplicate names,
  // then domain-specific Annie tools, then registry/plugin/MCP tools.
  const allSchemas = [
    ...nativeToolSchemas,
    ...agentToolSchemas,
    ...workflowToolSchemas,
    ...goalToolSchemas,
    ...codeToolSchemas,
    ...toolForgeToolSchemas,
    ...widgetToolSchemas,
    ...pluginToolForgeSchemas,
    ...tutorialToolSchemas,
    ...appearanceToolSchemas,
    ...canvasToolSchemas,
    ...taskToolSchemas,
    ...registryToolSchemas,
    ...pluginToolSchemas,
    ...customToolSchemas,
    ...mcpToolSchemas,
  ];
  const uniqueSchemas = [];
  const seenNames = new Set();
  const duplicateNames = new Set();

  for (const schema of allSchemas) {
    if (schema.function && schema.function.name) {
      // A tool whose program is not installed here is not offered (localCliTools.js).
      if (hiddenOnThisInstance(schema.function.name)) continue;
      if (seenNames.has(schema.function.name)) {
        duplicateNames.add(schema.function.name);
        continue;
      }
      seenNames.add(schema.function.name);
      // Inject async execution params into every tool — unless the caller
      // has gated them off (per-user toggle in chat surfaces).
      uniqueSchemas.push(asyncEnabled ? injectAsyncParams(schema) : schema);
    }
  }

  if (duplicateNames.size > 0) {
    console.warn(`[Orchestrator] Duplicate tool names ignored by registry precedence: ${[...duplicateNames].join(', ')}`);
  }

  console.log(
    `[Orchestrator] Available tools: ${uniqueSchemas.length} (${nativeToolSchemas.length} native, ${agentToolSchemas.length} agent, ${workflowToolSchemas.length} workflow, ${goalToolSchemas.length} goal, ${codeToolSchemas.length} code, ${toolForgeToolSchemas.length} tool-forge, ${widgetToolSchemas.length} widget, ${tutorialToolSchemas.length} tutorial, ${registryToolSchemas.length} registry, ${pluginToolSchemas.length} plugins, ${customToolSchemas.length} custom, ${mcpToolSchemas.length} mcp)`
  );

  return uniqueSchemas;
}

/**
 * Reload plugin tools in the orchestrator (called when plugins are installed/uninstalled)
 */
export async function reloadPluginTools() {
  await toolRegistry.ensureInitialized();
  return await toolRegistry.reloadPluginTools();
}

/**
 * Validates tool arguments against the tool's schema
 */
function validateToolArguments(toolName, args, schema) {
  try {
    const requiredParams = schema.function.parameters.required || [];
    const properties = schema.function.parameters.properties || {};

    const missingParams = [];
    const invalidParams = [];

    // Check for missing required parameters
    for (const param of requiredParams) {
      if (args[param] === undefined || args[param] === null) {
        missingParams.push(param);
      }
    }

    // Check parameter types.
    //
    // JSON Schema distinguishes `integer` and `number`, but JavaScript only
    // has one numeric type — `typeof 20` is `'number'`. Naive string equality
    // therefore rejects every well-formed integer the LLM emits (JSON has no
    // way to mark `20` as "the integer 20" vs "the number 20"). Treat an
    // integer-typed schema as satisfied by any JS number whose value is an
    // integer; non-integer floats (20.5) still fail correctly.
    //
    // Likewise accept JSON Schema's `array` keyword regardless of how the
    // surrounding type-tagging shakes out (already handled above via the
    // explicit Array.isArray check).
    for (const [paramName, paramValue] of Object.entries(args)) {
      if (properties[paramName]) {
        const expectedType = properties[paramName].type;
        const actualType = Array.isArray(paramValue) ? 'array' : typeof paramValue;

        if (!expectedType || paramValue === null || paramValue === undefined) continue;

        let matches = actualType === expectedType;
        if (!matches && expectedType === 'integer' && actualType === 'number') {
          matches = Number.isInteger(paramValue);
        }

        if (!matches) {
          invalidParams.push({
            param: paramName,
            expected: expectedType,
            actual: actualType,
            value: paramValue,
          });
        }
      }
    }

    if (missingParams.length > 0 || invalidParams.length > 0) {
      const errorDetails = [];

      if (missingParams.length > 0) {
        errorDetails.push(`Missing required parameters: ${missingParams.join(', ')}`);
      }

      if (invalidParams.length > 0) {
        const typeErrors = invalidParams.map((p) => `${p.param} (expected ${p.expected}, got ${p.actual})`).join(', ');
        errorDetails.push(`Invalid parameter types: ${typeErrors}`);
      }

      return {
        valid: false,
        error: `Tool '${toolName}' validation failed: ${errorDetails.join('; ')}`,
      };
    }

    return { valid: true };
  } catch (error) {
    console.warn(`Schema validation error for tool '${toolName}':`, error);
    return { valid: true }; // Allow execution if validation fails
  }
}

async function executeToolInner(toolName, args, authToken, context) {
  try {
    // Args arrive already resolved by the executeTool wrapper below (PRD-051).
    const resolvedArgs = args;

    // MCP tools are namespaced as mcp__<server>__<tool> and dispatched via
    // MCPToolService — earliest in the chain so they can never collide with
    // a native or registry tool whose name happens to start with `mcp_`.
    if (typeof toolName === 'string' && toolName.startsWith('mcp__')) {
      try {
        const { default: MCPToolService } = await import('../MCPToolService.js');
        console.log(`[Orchestrator] Executing MCP tool: ${toolName}`);
        const result = await MCPToolService.executeTool(toolName, resolvedArgs);
        return JSON.stringify({ success: true, tool: toolName, result });
      } catch (mcpErr) {
        console.error(`MCP tool execution error for ${toolName}:`, mcpErr);
        return JSON.stringify({
          success: false,
          tool: toolName,
          error: `MCP tool '${toolName}' failed: ${mcpErr.message}`,
        });
      }
    }

    const nativeTool = TOOLS[toolName];
    if (nativeTool) {
      console.log(`Executing native orchestrator tool: ${toolName}`);

      // Repair lossless type mismatches (e.g. "440" -> 440) before validating —
      // models emit stringified scalars constantly and a hard reject wastes a
      // full model round-trip on an error the runtime can fix deterministically.
      const coercedArgs = coerceArgumentTypes(resolvedArgs, nativeTool.schema);
      const validation = validateToolArguments(toolName, coercedArgs, nativeTool.schema);
      if (!validation.valid) {
        console.error(`Tool validation failed for ${toolName}:`, validation.error);
        return JSON.stringify({
          success: false,
          error: validation.error,
          tool: toolName,
          provided_args: Object.keys(resolvedArgs),
          schema_hint: `Check the tool schema for '${toolName}' to see required parameters and types.`,
        });
      }

      // Execute the tool with error handling
      try {
        const result = await nativeTool.execute(coercedArgs, authToken, context);
        return result;
      } catch (toolError) {
        console.error(`Tool execution error for ${toolName}:`, toolError);
        return JSON.stringify({
          success: false,
          error: `Tool '${toolName}' execution failed: ${toolError.message}`,
          tool: toolName,
          details: toolError.toString(),
        });
      }
    }

    const agentToolNames = new Set((await getAgentToolSchemas()).map(s => s.function.name));
    if (agentToolNames.has(toolName)) {
      console.log(`Executing agent tool: ${toolName}`);
      return await executeAgentTool(toolName, resolvedArgs, authToken, context);
    }

    const workflowToolNames = new Set((await getWorkflowToolSchemas()).map(s => s.function.name));
    if (workflowToolNames.has(toolName)) {
      console.log(`Executing workflow tool: ${toolName}`);
      return await executeWorkflowTool(toolName, resolvedArgs, authToken, context);
    }

    const goalToolNames = new Set(getGoalToolSchemas().map(s => s.function.name));
    if (goalToolNames.has(toolName)) {
      console.log(`Executing goal tool: ${toolName}`);
      return await executeGoalTool(toolName, resolvedArgs, authToken, context);
    }

    const codeToolNames = new Set(getCodeToolSchemas().map(s => s.function.name));
    if (codeToolNames.has(toolName)) {
      console.log(`Executing artifact/code tool: ${toolName}`);
      return await executeCodeFunction(toolName, resolvedArgs);
    }

    const toolForgeToolNames = new Set(getToolForgeToolSchemas().map(s => s.function.name));
    if (toolForgeToolNames.has(toolName)) {
      console.log(`Executing tool-forge tool: ${toolName}`);
      return await executeToolForgeTool(toolName, resolvedArgs, authToken, context);
    }

    const widgetToolNames = new Set(getWidgetToolSchemas().map(s => s.function.name));
    if (widgetToolNames.has(toolName)) {
      console.log(`Executing widget tool: ${toolName}`);
      return await executeWidgetTool(toolName, resolvedArgs, authToken, context);
    }

    const pluginForgeToolNames = new Set(getPluginToolSchemas().map(s => s.function.name));
    if (pluginForgeToolNames.has(toolName)) {
      console.log(`Executing plugin-forge tool: ${toolName}`);
      return await executePluginTool(toolName, resolvedArgs, authToken, context);
    }

    const tutorialToolNames = new Set(getTutorialToolSchemas().map(s => s.function.name));
    if (tutorialToolNames.has(toolName)) {
      console.log(`Executing tutorial tool: ${toolName}`);
      const result = await executeTutorialTool(toolName, resolvedArgs, authToken, context);
      return JSON.stringify(result);
    }

    const appearanceToolNames = new Set(getAppearanceToolSchemas().map(s => s.function.name));
    if (appearanceToolNames.has(toolName)) {
      console.log(`Executing appearance tool: ${toolName}`);
      const result = await executeAppearanceTool(toolName, resolvedArgs, authToken, context);
      return JSON.stringify(result);
    }

    if (isCanvasTool(toolName)) {
      console.log(`Executing canvas tool: ${toolName}`);
      const result = await executeCanvasTool(toolName, resolvedArgs, authToken, context);
      return JSON.stringify(result);
    }

    // Tasks in chat: a checkpoint card, after which the turn ends (OrchestratorService).
    const taskToolNames = new Set(getTaskToolSchemas().map(s => s.function.name));
    if (taskToolNames.has(toolName)) {
      console.log(`Executing task tool: ${toolName}`);
      const result = await executeTaskTool(toolName, resolvedArgs, authToken, context);
      return JSON.stringify(result);
    }

    // A goal task's two tools for its goal's board. The goal layer registers
    // them as a port when it loads (goal/feed/goalBoardTools.js).
    const goalBoardTools = getPort('goal.boardTools');
    if (goalBoardTools?.handles(toolName)) {
      console.log(`Executing goal board tool: ${toolName}`);
      return JSON.stringify(goalBoardTools.execute(toolName, resolvedArgs, context));
    }

    const registryToolName = toolName.replace(/_/g, '-');
    const registryTool = toolRegistry.getTool(registryToolName);

    if (registryTool) {
      const toolSource = registryTool.isPlugin ? `plugin (${registryTool.pluginName})` : 'registry';
      console.log(`[Orchestrator] Executing ${toolSource} tool: ${registryToolName}`);

      // Same lossless coercion as the native path — registry/plugin schemas
      // use the identical { function: { parameters } } shape.
      const coercedArgs = coerceArgumentTypes(args, registryTool.openApiSchema);
      const validation = validateToolArguments(registryToolName, coercedArgs, registryTool.openApiSchema);
      if (!validation.valid) {
        console.error(`Registry tool validation failed for ${registryToolName}:`, validation.error);
        return JSON.stringify({
          success: false,
          error: validation.error,
          tool: registryToolName,
          provided_args: Object.keys(args),
          schema_hint: `Check the tool schema for '${registryToolName}' to see required parameters and types.`,
        });
      }

      // The defaults the manifest declares, as a workflow node would carry
      // them: the schema told the model it may leave these out.
      const params = { ...applyDeclaredDefaults(coercedArgs, registryTool.openApiSchema) };

      // Get userId from context first (passed from agnt-agent.js), fallback to decoding authToken
      // Supports multiple JWT field names: id, userId, user_id, sub
      let userId = context?.userId || null;

      if (!userId && authToken) {
        try {
          const decodedToken = jwt.decode(authToken.replace('Bearer ', ''));
          userId = decodedToken?.id || decodedToken?.userId || decodedToken?.user_id || decodedToken?.sub || null;
        } catch (e) {
          console.warn('Could not decode auth token to get userId.', e.message);
        }
      }

      const mockWorkflowEngine = {
        userId: userId,
        ...context,
        // Add empty maps/objects required by ParameterResolver
        currentTriggerData: {},
        nodeNameToId: new Map(),
        outputs: {},
        // Add DB object for execute-python workflowContext
        DB: {},
      };

      // Attach ParameterResolver to mockWorkflowEngine
      mockWorkflowEngine.parameterResolver = new ParameterResolver(mockWorkflowEngine);
      // The account's AI, as plugin tools get it inside workflows (WorkflowEngine.ai).
      mockWorkflowEngine.ai = createPluginAi(() => userId, mockWorkflowEngine);

      if (registryTool.authConfig.authRequired) {
        if (!userId) {
          return JSON.stringify({
            success: false,
            error: `Authentication required for tool '${registryToolName}', but user could not be identified from token.`,
          });
        }

        const accessToken = await AuthManager.getValidAccessToken(userId, registryTool.authConfig.authProvider);
        if (!accessToken) {
          // An AI model named as a sign-in (claude-code, openai-codex, ...):
          // subscriptions hold no token to hand a tool, and "not connected"
          // was false. The tool should use the account's AI (reported 2026-10-21).
          const { getAllProviderKeys } = await import('../ai/providerConfigs.js');
          const named = String(registryTool.authConfig.authProvider || '').toLowerCase();
          if (getAllProviderKeys().some((key) => String(key).toLowerCase() === named)) {
            return JSON.stringify({
              success: false,
              code: 'AI_NOT_A_SIGN_IN',
              error: `'${registryTool.authConfig.authProvider}' is an AI model, not a sign-in a tool can use. In the Plugin Forge set this tool's sign-in to "No sign-in" and have its code call workflowEngine.ai.generate(...), which uses your selected AI.`,
            });
          }
          return JSON.stringify({
            success: false,
            // Same code plugins return themselves, so callers can offer Connect.
            code: 'CONNECTION_REQUIRED',
            error: `'${registryTool.authConfig.authProvider}' is not connected. Connect it in Settings → Connections, then run this again.`,
          });
        }
        params.__auth = { token: accessToken, provider: registryTool.authConfig.authProvider };
        params.accessToken = accessToken; // Legacy: pre-migration plugins still read this
      }

      const inputData = {};

      try {
        const result = await registryTool.implementation.execute(params, inputData, mockWorkflowEngine);

        if (typeof result === 'object' && result !== null) {
          return JSON.stringify(result);
        }
        return String(result);
      } catch (toolError) {
        console.error(`Registry tool execution error for ${registryToolName}:`, toolError);
        return JSON.stringify({
          success: false,
          error: `Registry tool '${registryToolName}' execution failed: ${toolError.message}`,
          tool: registryToolName,
          details: toolError.toString(),
        });
      }
    }

    // User-authored Tool Forge tools (rows in the `tools` table). Checked LAST
    // so a saved custom tool can never shadow a native / agent / workflow /
    // goal / code / tool-forge / widget / registry / plugin tool with the same
    // name. Resolves by tool id first, then by unique `type` slug scoped to the
    // requesting user. Only the owner (or a shareable tool) can execute.
    try {
      const customTool = context?.userId ? await findCustomTool(toolName, context.userId, registryToolName) : null;
      if (customTool) {
        console.log(`[Orchestrator] Executing custom Tool Forge tool: ${customTool.id} (${customTool.type})`);
        const output = await runCustomTool(customTool, args, context?.userId);
        return JSON.stringify({ success: isCustomToolSuccess(output), tool: toolName, result: output });
      }
    } catch (customErr) {
      console.error(`Custom tool execution error for ${toolName}:`, customErr);
      return JSON.stringify({
        success: false,
        tool: toolName,
        error: `Custom tool '${toolName}' execution failed: ${customErr.message}`,
        details: customErr.toString(),
      });
    }

    console.error(`Tool '${toolName}' not found in native tools or registry.`);
    return JSON.stringify({
      success: false,
      error: `Tool '${toolName}' not found.`,
      available_tools_hint: 'Use getAvailableToolSchemas() to see all available tools.',
    });
  } catch (error) {
    console.error(`Unexpected error in executeTool for '${toolName}':`, error);
    return JSON.stringify({
      success: false,
      error: `Unexpected error executing tool '${toolName}': ${error.message}`,
      tool: toolName,
      details: error.toString(),
    });
  }
}

/**
 * PRD-051 Phase 1 — the tool-execution chokepoint, gated.
 *
 * Every LLM-issued tool call (all chat surfaces, AsyncToolQueue, goal and
 * autonomous loops via LlmExecutionService) flows through here. The NOPE gate
 * BLOCKS critical-severity violations (rm -rf, DROP TABLE, disk format,
 * reverse shells, curl|bash, cloud-metadata SSRF, ...) and AUDITS everything
 * below critical. All 20 exit paths of executeToolInner (including its
 * catch-all error return) pass through scanOutput on the single return below.
 *
 * Data-reference resolution happens exactly once, here, before the gate —
 * so the gate checks the REAL resolved arguments, and executeToolInner
 * receives them pre-resolved.
 */
/**
 * The name the security gate judges a call by. A saved Tool Forge tool has a user-chosen name with no
 * capability profile, so it is judged by what it executes (customToolCapabilities). Only when the name is
 * nothing else: a profiled built-in, a plugin tool or an MCP tool keeps its own name, so a custom tool can
 * never lend its profile to a tool that would actually run instead (custom tools resolve LAST).
 */
/**
 * A saved Tool Forge tool this caller may run, by id or type: their own, a shareable one, or, on a team
 * instance, the team library's (teamAssetOwner.js). Chat saves tools through the REST API, which on a team
 * instance stores them in the team library, so /tools/:name/execute must look there too, or a tool the
 * caller just made is "not found" (and refused as unprofiled) there while chat runs it.
 */
async function findCustomTool(toolName, userId, alternateName = null) {
  const owners = await assetOwnersFor(userId);
  const byId = await CustomToolModel.findOne(toolName);
  if (byId && (byId.is_shareable || owners.includes(byId.created_by))) return byId;
  for (const owner of owners) {
    const match = (await CustomToolModel.findAllByUserId(owner)).find((tool) => tool.type === toolName || (alternateName && tool.type === alternateName));
    if (match) return match;
  }
  return null;
}

async function gateNameFor(toolName, userId) {
  if (resolveToolCapabilities(toolName, {}) || isPluginTool(toolName) || String(toolName).startsWith('mcp__') || !userId) return toolName;
  try {
    const custom = await findCustomTool(toolName, userId);
    if (!custom) return toolName;
    const { customToolGateName } = await import('../security/customToolCapabilities.js');
    return customToolGateName(custom.base || custom.config?.base, custom.code || custom.config?.code);
  } catch { return toolName; }
}

export function executeTool(toolName, args, authToken, context) {
  // The person running it (a teammate in a teamspace), not the workspace that owns the data: isolation,
  // the owner's team policy and the membership check judge THEM. Data and credentials stay on context.userId.
  const actor = runActorFor(context?.userId, context?.actorId);
  const authorization = runAuthorizationFor(authToken, actor, context?.userId);
  return withToolActor(actor, () => executeToolWithActor(toolName, args, authorization, context, actor), authorization);
}

async function executeToolWithActor(toolName, args, authToken, context, actor = context?.userId) {
  const {requireTeamTool}=await import('../authorization/TeamToolPolicy.js');
  requireTeamTool(toolName);
  let teamPermissions=null;
  if(process.env.AGNT_TENANT_SLUG){const {requireHostedToolAuthority}=await import('../authorization/HostedToolAuthority.js');teamPermissions=await requireHostedToolAuthority(actor,authToken);}
  // CRITICAL: Resolve data references in arguments before gate + execution
  const resolvedArgs = resolveDataReferences(args, context);

  // The team owner's rules for this member (authorization/teamPolicy.js),
  // before AGNT's own guarantees, so a refusal names the owner's setting.
  if (process.env.AGNT_TENANT_SLUG) {
    const { teamPolicyRefusal } = await import('../authorization/teamPolicy.js');
    const refusal = teamPolicyRefusal(toolName, actor, teamPermissions);
    if (refusal) {
      return JSON.stringify({
        success: false,
        tool: toolName,
        team_policy_blocked: true,
        permission: refusal.permission,
        error: `${refusal.message} This action was not executed. Tell the user exactly that; do not retry it or work around it with another tool.`,
      });
    }
  }

  const gate = await checkAction({
    toolName: await gateNameFor(toolName, context?.userId),
    args: resolvedArgs,
    userId: actor,
    role: context?.role,
    surface: 'orchestrator',
  });
  if (!gate.allowed) {
    // Naming the argument that matched turns an opaque rule id into something
    // triageable: a block on `params.content` is a false positive on sight,
    // a block on `command` is the gate doing its job.
    const matchedFields = [...new Set(gate.violations.filter((v) => v.decision === 'block' && v.field).map((v) => v.field))];
    const where = matchedFields.length ? ` (matched in ${matchedFields.join(', ')})` : '';
    // A member-isolation block is a guarantee with no setting behind it. Said
    // as "which policy rule blocked it", it sent members hunting for one.
    const isolation = gate.violations.find((v) => v.source === 'member-isolation');
    return JSON.stringify({
      success: false,
      tool: toolName,
      policy_blocked: true,
      error: isolation
        ? `${isolation.description} (rule: ${isolation.rule}) This action was not executed. Tell the user this plainly. Do not suggest changing a setting: none exists for this. If they need code run, use sandbox_run.`
        : `Blocked by security policy: ${gate.blockedRules.join(', ')}${where} — this action was not executed. Explain what was attempted and which policy rule blocked it. Do not retry with trivial rewording.`,
      violations: gate.violations,
      security: gate.policy,
    });
  }  const outputScanning = gate.policy?.outputScanning || 'report';
  const credentialDecision = gate.policy?.credentials || 'audit';
  const executionArgs = sanitizeArguments(resolvedArgs, toolName, outputScanning, credentialDecision);
  const result = await executeToolInner(toolName, executionArgs, authToken, context);
  return scanOutput(result, toolName, outputScanning, credentialDecision);
}

registerPort('orchestrator.reloadPluginTools', () => reloadPluginTools());
registerPort('orchestrator.getAvailableToolSchemas', (...args) => getAvailableToolSchemas(...args));
registerDefaultPort('orchestrator.tools', { executeTool: (...a) => executeTool(...a), getAvailableToolSchemas: (...a) => getAvailableToolSchemas(...a) });
