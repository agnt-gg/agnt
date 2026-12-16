import { hasPort } from '../utils/runtimePorts.js';

/**
 * The runtime ports a workflow run reads, and the module that provides each one.
 *
 * A provider registers its port when it is imported. The server imports every provider through its
 * routes; the workflow process has no routes, so a port nobody here happened to import was simply
 * absent, and the node that read it failed on its first scheduled run while the same workflow passed
 * when run from the server. Adding a port a node reads means adding its provider to this table:
 * workflowProcessBoot.test.js forks the real process and fails on any port left unregistered.
 */
const PROVIDERS = {
  'workspace.getRootSync': () => import('../utils/workspaceRoot.js'),
  'orchestrator.getAgentContext': () => import('../services/AgentService.js'),
  'orchestrator.buildAgentRuntime': () => import('../services/orchestrator/agentRuntime.js'),
  'orchestrator.tools': () => import('../services/orchestrator/tools.js'),
  'orchestrator.getAvailableToolSchemas': () => import('../services/orchestrator/tools.js'),
  'orchestrator.getToolsForCategories': () => import('../services/orchestrator/toolSelector.js'),
  'tools.generateWithAiLlm': () => import('../tools/library/actions/generate-with-ai-llm.js'),
  'plugins.getAuthProvider': () => import('../plugins/pluginAuth.js'),
  'plugins.getOAuthAccessToken': () => import('../plugins/pluginOAuth.js'),
  'team.createCloudClient': () => import('../services/CloudTeamClient.js'),
  'auth.credentialUserId': () => import('../services/auth/tenantOwnership.js'),
  'crypto.encrypt': () => import('../utils/encryption.js'),
  'crypto.decrypt': () => import('../utils/encryption.js'),
  'receipts.readReturned': () => import('../services/security/runReceipts.js'),
  'ai.getConnection': () => import('../services/ai/connectionRuntime.js'),
};

export const WORKFLOW_PROCESS_PORTS = Object.freeze(Object.keys(PROVIDERS));

export const missingWorkflowProcessPorts = () => WORKFLOW_PROCESS_PORTS.filter((name) => !hasPort(name));

/**
 * Load every provider whose port is not registered yet. One provider failing to load does not stop
 * the others, so a single broken module costs the nodes that read its port, not every workflow.
 * @returns {Promise<string[]>} one line per port that could not be provided; empty when all are.
 */
export async function loadWorkflowProcessPorts(providers = PROVIDERS, isRegistered = hasPort) {
  const problems = [];
  for (const [name, load] of Object.entries(providers)) {
    if (isRegistered(name)) continue;
    try {
      await load();
    } catch (error) {
      problems.push(`${name}: its provider failed to load (${error?.message || error})`);
      continue;
    }
    if (!isRegistered(name)) problems.push(`${name}: its provider loaded but did not register it`);
  }
  return problems;
}
