/**
 * AgentTaskMatcher - Intelligent agent selection for task execution
 *
 * This module handles matching tasks to the most appropriate agents based on:
 * - Tool requirements overlap
 * - Agent specialization/category
 * - Agent performance history
 * - Resource availability
 */

import AgentModel from '../../models/AgentModel.js';
import { resolveAssignedToolNames } from '../orchestrator/legacyToolAliases.js';

/** The tools the built-in task executor always carries. */
export const BUILT_IN_EXECUTOR_KIT = Object.freeze([
  'web_search',
  'web_scrape',
  'execute_javascript_code',
  'read_file', 'write_file', 'edit_file', 'list_files', 'grep_files', 'glob_files',
  'execute_shell_command', 'browser',
  'file_operations',
  'send_email',
  'generate_with_ai_llm',
]);

class AgentTaskMatcher {
  /**
   * Select the best agent for a given task
   * @param {Object} task - The task to assign
   * @param {string} userId - The user ID
   * @returns {Object} Selected agent
   */
  static async selectAgentForTask(task, userId) {
    try {
      console.log(`[AgentTaskMatcher] Selecting agent for task: ${task.title}`);

      // Get all available agents for this user
      const agents = await AgentModel.findAllByUserId(userId);

      // Parse required tools from task and normalize to underscores
      let requiredTools = Array.isArray(task.required_tools) ? task.required_tools : JSON.parse(task.required_tools || '[]');
      // Normalize tool names: convert hyphens to underscores for matching
      requiredTools = requiredTools.map((tool) => tool.replace(/-/g, '_'));

      console.log(`[AgentTaskMatcher] Task requires tools (normalized): ${requiredTools.join(', ')}`);

      const toolNamesOf = await this.agentToolResolver(userId);

      // If user has agents, try to find the best match that has ALL required tools
      if (agents.length > 0) {
        // First, find agents that have ALL required tools
        const fullyCapableAgents = agents.filter((agent) => {
          const normalizedAgentTools = toolNamesOf(agent);
          return requiredTools.length === 0 || requiredTools.every((tool) => normalizedAgentTools.includes(tool));
        });

        if (fullyCapableAgents.length > 0) {
          // Score the fully capable agents and pick the best one
          const scoredAgents = fullyCapableAgents.map((agent) => {
            const score = this.scoreAgent(agent, requiredTools, task, toolNamesOf(agent));
            return { agent, score };
          });

          // Sort by score (highest first)
          scoredAgents.sort((a, b) => b.score - a.score);

          console.log('[AgentTaskMatcher] Fully capable agents found:');
          scoredAgents.forEach(({ agent, score }) => {
            console.log(`  - ${agent.name}: ${score.toFixed(2)}`);
          });

          // Return the best fully capable agent
          const selected = scoredAgents[0];
          console.log(`[AgentTaskMatcher] Selected fully capable agent: ${selected.agent.name} (score: ${selected.score.toFixed(2)})`);
          return selected.agent;
        } else {
          console.log('[AgentTaskMatcher] No existing agent has all required tools, using built-in Task Executor');
        }
      } else {
        console.log('[AgentTaskMatcher] No user agents found, using built-in Task Executor');
      }

      // No suitable user agent found, return built-in task executor agent
      return await this.getBuiltInTaskExecutor(userId, task);
    } catch (error) {
      console.error('[AgentTaskMatcher] Error selecting agent:', error);
      // Return built-in agent as fallback
      return await this.getBuiltInTaskExecutor(userId, task);
    }
  }

  /**
   * Build agent => tool names (underscored) for matching. Stored names are kept
   * and, for legacy marketplace slugs ("gmail"), the registered runtime name
   * ("gmail_api") is ADDED - so aliasing can only make an agent match more,
   * never less. If the registry cannot be read, the stored names are used as-is.
   * @param {string} userId
   * @returns {Promise<(agent: object) => string[]>}
   */
  static async agentToolResolver(userId) {
    let registered = null;
    try {
      const { getAvailableToolSchemas } = await import('../orchestrator/tools.js');
      registered = new Set((await getAvailableToolSchemas({ userId })).map((s) => s.function?.name).filter(Boolean));
    } catch (error) {
      console.warn('[AgentTaskMatcher] Tool registry unavailable; matching on stored tool names:', error.message);
    }
    return (agent) => {
      const stored = (Array.isArray(agent.assignedTools) ? agent.assignedTools : JSON.parse(agent.tools || '[]'))
        .filter((tool) => typeof tool === 'string')
        .map((tool) => tool.replace(/-/g, '_'));
      if (!registered) return stored;
      return [...new Set([...stored, ...resolveAssignedToolNames(stored, registered).resolved])];
    };
  }

  /**
   * Score an agent's suitability for a task
   * @param {Object} agent - The agent to score
   * @param {Array} requiredTools - Tools required by the task
   * @param {Object} task - The task object
   * @returns {number} Score (0-100)
   */
  static scoreAgent(agent, requiredTools, task, resolvedTools = null) {
    let score = 0;

    // Parse agent's assigned tools (resolved runtime names when the caller has them)
    const agentTools = resolvedTools || (Array.isArray(agent.assignedTools) ? agent.assignedTools : JSON.parse(agent.tools || '[]'));

    // 1. Tool overlap score (0-40 points)
    if (requiredTools.length > 0) {
      const toolOverlap = requiredTools.filter((tool) => agentTools.includes(tool)).length;
      const toolScore = (toolOverlap / requiredTools.length) * 40;
      score += toolScore;
    } else {
      // If no specific tools required, give base score
      score += 20;
    }

    // 2. Agent has tools assigned (0-20 points)
    if (agentTools.length > 0) {
      score += 20;
    }

    // 3. Agent status (0-15 points)
    if (agent.status === 'active') {
      score += 15;
    } else if (agent.status === 'idle') {
      score += 10;
    }

    // 4. Success rate (0-15 points)
    if (agent.success_rate) {
      score += (agent.success_rate / 100) * 15;
    } else {
      // Default score for agents without history
      score += 10;
    }

    // 5. Resource availability (0-10 points)
    if (agent.creditLimit && agent.creditsUsed) {
      const availableCredits = agent.creditLimit - agent.creditsUsed;
      const creditRatio = availableCredits / agent.creditLimit;
      score += creditRatio * 10;
    } else {
      score += 10; // Default if no credit tracking
    }

    return score;
  }

  /**
   * The registered tools a task's plan names, as runtime names. Names the
   * registry does not know are dropped, so a stale or invented plan entry can
   * never make the executor fail to start.
   * @param {Object|null} task
   * @param {string|null} userId
   * @returns {Promise<string[]>}
   */
  static async plannedToolNames(task, userId) {
    let planned;
    try {
      planned = Array.isArray(task?.required_tools) ? task.required_tools : JSON.parse(task?.required_tools || '[]');
    } catch (error) {
      console.warn(`[AgentTaskMatcher] Task ${task?.id} has unreadable required_tools: ${error.message}`);
      return [];
    }
    const names = (Array.isArray(planned) ? planned : []).filter((tool) => typeof tool === 'string' && tool).map((tool) => tool.replace(/-/g, '_'));
    if (!names.length || !userId) return [];
    try {
      const { getAvailableToolSchemas } = await import('../orchestrator/tools.js');
      const registered = new Set((await getAvailableToolSchemas({ userId })).map((s) => s.function?.name).filter(Boolean));
      return resolveAssignedToolNames(names, registered).resolved;
    } catch (error) {
      console.warn('[AgentTaskMatcher] Could not resolve the tools a task plan names:', error.message);
      return [];
    }
  }

  /**
   * Get the built-in task executor agent (not persisted to database).
   * Uses the user's default provider/model settings, and runs with the same
   * dynamic tool system as the chat (open mode): its kit and the tools its
   * task names are always present, and discover_tools reaches everything else.
   * @param {string} userId - User ID to fetch settings from
   * @param {Object|null} task - The task it will run (its planned tools are pinned)
   * @returns {Promise<Object>} Built-in agent object
   */
  static async getBuiltInTaskExecutor(userId = null, task = null) {
    // Use user's configured provider/model — no hardcoded defaults
    let provider = null;
    let model = null;
    let userSettings = null;

    // Try to get user's default provider/model settings
    if (userId) {
      try {
        const UserModel = (await import('../../models/UserModel.js')).default;
        userSettings = await UserModel.getUserSettings(userId);

        if (userSettings?.selectedProvider) {
          provider = userSettings.selectedProvider;
        }
        if (userSettings?.selectedModel) {
          model = userSettings.selectedModel;
        }

        console.log(`[AgentTaskMatcher] Built-in agent using user's settings: ${provider}/${model}`);
        console.log(`[AgentTaskMatcher] User settings retrieved:`, JSON.stringify(userSettings, null, 2));
      } catch (error) {
        console.warn(`[AgentTaskMatcher] Could not load user settings: ${error.message}`);
      }
    }

    if (!provider || !model) {
      // No usable default: run on the user's own fallback chain, the same rule
      // chat turns follow. Never a hardcoded vendor — the account may not have
      // it, and the old pair was a retired model that always failed.
      const { firstFallbackTier } = await import('../orchestrator/resolveTurnProvider.js');
      const tier = firstFallbackTier(userSettings);
      provider = tier?.provider || null;
      model = tier?.model || null;
      console.warn(
        tier
          ? `[AgentTaskMatcher] No default provider/model; using fallback tier ${provider}/${model}`
          : '[AgentTaskMatcher] No default provider/model and no fallback tier configured'
      );
    }

    const plannedTools = await this.plannedToolNames(task, userId);

    return {
      id: 'built-in-task-executor',
      name: 'Task Executor',
      description: 'Built-in general-purpose agent for executing goal tasks. Can use various tools to complete assigned work.',
      status: 'active',
      icon: 'robot',
      category: 'system',
      toolAccessMode: 'open',
      assignedTools: [...new Set([...BUILT_IN_EXECUTOR_KIT, ...plannedTools])],
      assignedWorkflows: [],
      provider,
      model,
      creditLimit: 10000, // High limit for system agent
      creditsUsed: 0,
      success_rate: 95,
      isBuiltIn: true, // Flag to identify built-in agents
    };
  }

  /**
   * DEPRECATED: This method should not be used anymore.
   * The system now uses getBuiltInTaskExecutor() which returns a virtual agent
   * that doesn't get saved to the database.
   *
   * If you have an old "Task Executor" agent in your database, you should delete it
   * so the system will use the built-in agent with your current user settings.
   */
  static async createDefaultTaskAgent(userId) {
    console.warn('[AgentTaskMatcher] DEPRECATED: createDefaultTaskAgent should not be called. Use getBuiltInTaskExecutor instead.');
    throw new Error('createDefaultTaskAgent is deprecated. The system should use the built-in agent instead.');
  }

  /**
   * Helper method to clean up old Task Executor agents from the database
   * This removes any "Task Executor" agents that were created by the old system
   * @param {string} userId - The user ID
   * @returns {Promise<number>} Number of agents deleted
   */
  static async cleanupOldTaskExecutors(userId) {
    try {
      const agents = await AgentModel.findAllByUserId(userId);
      const taskExecutors = agents.filter((agent) => agent.name === 'Task Executor' && agent.category === 'general');

      let deletedCount = 0;
      for (const agent of taskExecutors) {
        await AgentModel.delete(agent.id, userId);
        deletedCount++;
        console.log(`[AgentTaskMatcher] Deleted old Task Executor agent: ${agent.id}`);
      }

      if (deletedCount > 0) {
        console.log(`[AgentTaskMatcher] Cleaned up ${deletedCount} old Task Executor agent(s)`);
      }

      return deletedCount;
    } catch (error) {
      console.error('[AgentTaskMatcher] Error cleaning up old Task Executors:', error);
      throw error;
    }
  }
}

export default AgentTaskMatcher;
