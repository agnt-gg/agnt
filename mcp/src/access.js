/**
 * Access levels, chosen by the user with AGNT_MCP_ACCESS.
 *
 *   read  find, check and recall: nothing runs
 *   run   also ask, run workflows, start goals and call tools (the default)
 *   full  also call tools that run programs, code or files on this computer
 */

export const ACCESS_LEVELS = Object.freeze(['read', 'run', 'full']);
export const DEFAULT_ACCESS = 'run';

export function parseAccessLevel(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_ACCESS;
  const level = String(raw).trim().toLowerCase();
  if (!ACCESS_LEVELS.includes(level)) {
    throw new Error(`AGNT_MCP_ACCESS must be one of ${ACCESS_LEVELS.join(', ')} (got "${raw}")`);
  }
  return level;
}

export function allows(level, needed) {
  return ACCESS_LEVELS.indexOf(level) >= ACCESS_LEVELS.indexOf(needed);
}

/**
 * Built-in tools that work directly on this computer: AGNT's shell, code,
 * file, desktop and browser tools, and its tool and plugin authoring tools.
 * Mirrors those groups in backend/src/services/orchestrator/toolSelector.js;
 * access.contract.test.js fails when the two drift.
 */
export const LOCAL_MACHINE_TOOLS = Object.freeze(new Set([
  // shell
  'execute_shell_command', 'codex_exec', 'grok_exec', 'cursor_exec',
  // code and files (core, artifact_code)
  'execute_javascript_code', 'file_operations', 'file_system_operation',
  'read_file', 'write_file', 'edit_file', 'list_files', 'grep_files', 'glob_files',
  // desktop and browser, including the browser tool's older names
  'computer_use', 'browser', 'ai_browser_use', 'ai_browser_control', 'ai_browser_act',
  // tool and plugin authoring
  'generate_tool_update', 'save_tool', 'load_tool', 'delete_tool', 'list_tools', 'run_tool',
  'generate_plugin', 'edit_plugin_file', 'write_plugin_file', 'delete_plugin_file',
  'install_plugin', 'test_plugin_tool', 'load_plugin',
  // other MCP servers, reached through AGNT
  'mcp_client',
]));

/** Plugin capabilities (from AGNT's plugin scan) that mean the plugin runs programs or code. */
export const LOCAL_MACHINE_CAPABILITIES = Object.freeze(new Set(['spawn-process', 'dynamic-eval']));

export function normalizeToolName(name) {
  return String(name || '').trim().replace(/-/g, '_');
}

/**
 * The access level a direct call to `toolName` needs.
 * `pluginCapabilities` is the owning plugin's detectedCapabilities, when the tool is a plugin's.
 */
export function accessRequiredFor(toolName, pluginCapabilities = null) {
  const name = normalizeToolName(toolName);
  if (name.startsWith('mcp__') || LOCAL_MACHINE_TOOLS.has(name)) return 'full';
  if (Array.isArray(pluginCapabilities) && pluginCapabilities.some((c) => LOCAL_MACHINE_CAPABILITIES.has(c))) return 'full';
  return 'run';
}
