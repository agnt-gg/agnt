import { getRuntimeHook, registerRuntimeHook } from '../../utils/runtimeHooks.js';
import { parseNeedsInput } from './taskReview.js';
import GoalModel from '../../models/GoalModel.js';
import TaskModel from '../../models/TaskModel.js';
import GoalEvaluator from './GoalEvaluator.js';
import InsightTriggers from '../evolution/InsightTriggers.js';
import { broadcastToUser, RealtimeEvents } from '../../utils/realtimeSync.js';
import { detached } from '../../utils/detached.js';
import autonomousMessageService from '../AutonomousMessageService.js';
import fs from 'fs/promises';
import path from 'path';

export const taskOrchestratorLifecycleMethods = {
  _triggerGoalCompletedInsight(...args) { return InsightTriggers.onGoalCompleted(...args); },

  extractFileReferences(agentResponse) {
    const files = [];

    // Look for file paths in tool executions
    if (agentResponse.tool_executions) {
      agentResponse.tool_executions.forEach((execution) => {
        if (execution.name === 'file_operations' && execution.arguments.path) {
          files.push(execution.arguments.path);
        }
      });
    }

    // Look for file paths in content (simple pattern matching)
    if (typeof agentResponse.content === 'string') {
      const filePathPattern = /(?:file:\/\/|path:\s*)([^\s,;]+\.[a-zA-Z0-9]+)/g;
      const matches = agentResponse.content.matchAll(filePathPattern);
      for (const match of matches) {
        files.push(match[1]);
      }
    }

    return files;
  },

  async loadToolLibrary() {
    try {
      // Load the tool library from the frontend tools directory
      // Navigate from backend/src/systems/goals/ to frontend/src/tools/
      const toolLibraryPath = path.resolve(__dirname, '../../tools/toolLibrary.json');
      console.log(`[TaskOrchestrator] Loading tool library from: ${toolLibraryPath}`);

      const toolLibraryContent = await fs.readFile(toolLibraryPath, 'utf-8');
      const toolLibrary = JSON.parse(toolLibraryContent);

      console.log(`[TaskOrchestrator] Successfully loaded tool library with ${Object.keys(toolLibrary).length} categories`);
      return toolLibrary;
    } catch (error) {
      console.error('[TaskOrchestrator] Error loading tool library:', error);
      console.log('[TaskOrchestrator] Using fallback tool library');

      // Fallback to a basic tool library if the file can't be loaded
      return {
        triggers: [
          {
            title: 'Manual Trigger',
            category: 'trigger',
            type: 'manual-trigger',
            icon: 'play',
            description: 'Manually trigger the workflow execution',
          },
        ],
        actions: [
          {
            title: 'Generate with AI LLM',
            category: 'action',
            type: 'generate-with-ai-llm',
            icon: 'magic',
            description: 'Generate content using AI language models',
          },
        ],
        utilities: [
          {
            title: 'Content Output',
            category: 'utility',
            type: 'content-output',
            icon: 'text',
            description: 'Display or output content',
          },
        ],
      };
    }
  },

  async checkGoalCompletion(goalId) {
    const tasks = await TaskModel.findByGoalId(goalId);
    const completedTasks = tasks.filter((t) => t.status === 'completed');
    return completedTasks.length === tasks.length && tasks.length > 0;
  },

  async completeGoal(goalId) {
    const entry = this.runningGoals.get(goalId);
    if (!entry) return;
    const {userId,provider=null,model=null,conversationId=null} = entry;
    const isCurrent = () => this.runningGoals.get(goalId) === entry && !entry.abortController?.signal.aborted;
    const assertCurrent = () => { if (!isCurrent()) throw Object.assign(new Error('Superseded goal execution'),{code:'STALE_GOAL_EVALUATION'}); };
    const notify = data => { try { broadcastToUser(userId,RealtimeEvents.GOAL_UPDATED,data); } catch(error) { console.warn('Goal notification failed after state persistence:',error.message); } };
    try {
      assertCurrent();
      const snapshot = await GoalModel.findOne(goalId);
      assertCurrent();
      if (!snapshot || ['paused','stopped'].includes(snapshot.status)) return;
      const changed = await GoalModel.updateStatus(goalId,'needs_review',null,{userId,revision:snapshot.lifecycle_revision});
      if (changed !== 1) return;
      assertCurrent();
      notify({id:goalId,status:'needs_review'});
      let evaluation;
      try {
        evaluation = await GoalEvaluator.evaluateGoal(goalId,userId,'automatic',provider,model,{assertCurrent});
      } catch(error) {
        // needs_review was set before grading. Never overwrite a pause, corrected
        // evidence, or committed/uncertain evaluation with an unconditional write.
        console.warn('Goal evaluation not committed:',error.message);
        return;
      }
      if (!isCurrent()) return;
      notify({id:goalId,status:evaluation.status,evaluation:{passed:evaluation.passed,scores:evaluation.scores,feedback:evaluation.feedback}});
      // Notification/insight errors do not downgrade a committed decision.
      if (conversationId) detached('Goal results to chat', () => this._sendGoalResultsToChat(goalId, conversationId, evaluation));
      if (evaluation.passed) detached('Goal insights', () => InsightTriggers.onGoalCompleted(goalId, userId, provider, model));
      if (entry.experimentContext) {
        const onRunCompleted = getRuntimeHook('experiment.onRunCompleted');
        if (onRunCompleted) Promise.resolve(onRunCompleted(goalId, entry.experimentContext, evaluation)).catch(error => console.warn(error.message));
      }
    } finally {
      if (this.runningGoals.get(goalId) === entry) this.runningGoals.delete(goalId);
    }
  },


  /**
   * Send goal completion results back to the originating chat conversation.
   * Collects all task outputs and triggers an autonomous message so Annie can
   * synthesize a final response for the user.
   */
  async _sendGoalResultsToChat(goalId, conversationId, evaluation) {
    const goal = await GoalModel.findOne(goalId);
    const tasks = await TaskModel.findByGoalId(goalId);

    // Collect task results
    const taskSummaries = tasks.map(task => {
      let output = null;
      try {
        output = task.output ? (typeof task.output === 'string' ? JSON.parse(task.output) : task.output) : null;
      } catch { /* ignore parse errors */ }

      return {
        title: task.title,
        status: task.status,
        agentId: task.agent_id,
        content: output?.content ? (typeof output.content === 'string' ? output.content.substring(0, 1000) : JSON.stringify(output.content).substring(0, 1000)) : null,
      };
    });

    const systemMessage = {
      role: 'user',
      content: `[System: Goal completed — synthesize results for user]

${evaluation.passed ? '✅ GOAL VALIDATED' : '⚠️ GOAL NEEDS REVIEW'}: "${goal.title}"

Score: ${evaluation.scores?.overall || 0}% | Status: ${evaluation.passed ? 'PASSED' : 'NEEDS REVIEW'}
${evaluation.feedback ? `Evaluation: ${evaluation.feedback}` : ''}

TASK RESULTS:
${taskSummaries.map(t => `**${t.title}** (${t.status}):\n${t.content || 'No output'}`).join('\n\n---\n\n')}

INSTRUCTIONS:
The goal you delegated has completed. Synthesize the results from all tasks into a clear, comprehensive response for the user.
- Summarize what was accomplished
- Highlight key findings or deliverables from each task
- If the goal needs review (score < 70%), mention what might need improvement
- Be conversational and helpful`,
    };

    await autonomousMessageService.triggerAutonomousMessage(conversationId, systemMessage);
    console.log(`[TaskOrchestrator] Auto-merge results sent to conversation ${conversationId} for goal ${goalId}`);
  },


  /**
   * Failed tasks whose stored outcome says they need something only the user
   * can supply, with the ask: [{ taskId, title, what, why }].
   */
  async _tasksNeedingInput(goalId) {
    const tasks = await TaskModel.findByGoalId(goalId);
    return tasks.flatMap((task) => {
      if (task.status !== 'failed') return [];
      let output;
      try {
        output = typeof task.output === 'string' ? JSON.parse(task.output) : task.output;
      } catch {
        return [];
      }
      const needsInput = output?.outcome === 'needs_input' ? parseNeedsInput(output.needsInput) : null;
      return needsInput ? [{ taskId: task.id, title: task.title, ...needsInput }] : [];
    });
  },


  /** Failed tasks whose stored outcome is a provider failure, with the error. */
  async _tasksWithProviderFailure(goalId) {
    const tasks = await TaskModel.findByGoalId(goalId);
    return tasks.flatMap((task) => {
      if (task.status !== 'failed') return [];
      let output;
      try {
        output = typeof task.output === 'string' ? JSON.parse(task.output) : task.output;
      } catch {
        return [];
      }
      return output?.outcome === 'provider_error'
        ? [{ taskId: task.id, title: task.title, error: task.error || 'No model could run this task.' }]
        : [];
    });
  },


  /** The first task this run lost to a provider failure, or null. */
  async _taskProviderFailure(goalId) {
    return (await this._tasksWithProviderFailure(goalId))[0] || null;
  },


  /**
   * Stop the run because no model could run a task. The goal fails with the
   * provider's error (a scheduled run records it as the run's error); the
   * plan is left as it is, and the next run tries again.
   */
  async _stopForProviderFailure(goalId, userId, iteration, failure, conversationId) {
    const error = `${failure.title}: ${failure.error}`;
    console.log(`[AGI Loop] Goal ${goalId} stopped at iteration ${iteration}; no model could run a task (${error})`);
    await GoalModel.updateLoopStatus(goalId, 'error');
    await GoalModel.updateStatus(goalId, 'failed');
    broadcastToUser(userId, RealtimeEvents.GOAL_UPDATED, { id: goalId, status: 'failed' });
    broadcastToUser(userId, RealtimeEvents.GOAL_LOOP_ERROR, { goalId, iteration, error });
    if (conversationId) {
      this._sendGoalFailureToChat(goalId, conversationId, 'provider_error',
        `It stopped because no model could run "${failure.title}": ${failure.error}`).catch(() => {});
    }
    this.runningGoals.delete(goalId);
    return { goalId, status: 'error', reason: 'provider_error', error, iteration };
  },


  /** A new or resumed run retries the tasks a provider failure stopped. Never throws. */
  async _releaseProviderFailures(goalId) {
    try {
      for (const entry of await this._tasksWithProviderFailure(goalId)) {
        await TaskModel.updateStatus(entry.taskId, 'pending', 0);
      }
    } catch (error) {
      console.error(`[AGI Loop] Could not release the tasks goal ${goalId} lost to a provider failure:`, error);
    }
  },


  /**
   * Stop the loop because work is blocked on the user, and say exactly what is
   * needed: in world_state.needsInput, on the realtime channel and in the chat
   * the goal came from. Resuming re-runs the blocked tasks.
   */
  async _stopForInput(goalId, userId, iteration, needsInput, conversationId) {
    const ask = needsInput.map((entry) => `${entry.title}: ${entry.what}`).join('; ');
    console.log(`[AGI Loop] Goal ${goalId} needs input at iteration ${iteration}; stopping instead of re-planning (${ask})`);
    try {
      const state = (await GoalModel.getWorldState(goalId)) || {};
      state.needsInput = needsInput.map((entry) => ({ ...entry, iteration, at: new Date().toISOString() }));
      await GoalModel.updateWorldState(goalId, state);
    } catch (stateError) {
      console.error(`[AGI Loop] Could not record what goal ${goalId} needs:`, stateError);
    }
    await GoalModel.updateLoopStatus(goalId, 'needs_input');
    await GoalModel.updateStatus(goalId, 'needs_review');
    broadcastToUser(userId, RealtimeEvents.GOAL_UPDATED, { id: goalId, status: 'needs_review' });
    broadcastToUser(userId, RealtimeEvents.GOAL_LOOP_ERROR, { goalId, iteration, error: `Needs from you: ${ask}`, needsInput });
    if (conversationId) {
      this._sendGoalFailureToChat(goalId, conversationId, 'needs_input',
        `It stopped instead of retrying, because it needs something only the user can provide. ${ask}. Once that is provided, resume the goal and the blocked tasks run again.`).catch(() => {});
    }
    this.runningGoals.delete(goalId);
    return { goalId, status: 'needs_input', iteration, needsInput, reason: `Needs from you: ${ask}` };
  },


  /**
   * A new or resumed run starts with no outstanding ask. With releaseTasks,
   * tasks stopped on one go back to pending so they run again. Never throws.
   */
  async _clearNeedsInput(goalId, { releaseTasks = false } = {}) {
    if (releaseTasks) {
      try {
        for (const entry of await this._tasksNeedingInput(goalId)) {
          await TaskModel.updateStatus(entry.taskId, 'pending', 0);
        }
      } catch (taskError) {
        console.error(`[AGI Loop] Could not release the tasks goal ${goalId} stopped on:`, taskError);
      }
    }
    try {
      const state = await GoalModel.getWorldState(goalId);
      if (state && state.needsInput) {
        delete state.needsInput;
        await GoalModel.updateWorldState(goalId, state);
      }
    } catch (stateError) {
      console.error(`[AGI Loop] Could not clear the outstanding ask for goal ${goalId}:`, stateError);
    }
  },


  /**
   * Send goal failure/stuck notification back to the originating chat conversation.
   */
  async _sendGoalFailureToChat(goalId, conversationId, reason, details, evaluation = null) {
    const goal = await GoalModel.findOne(goalId);
    const tasks = await TaskModel.findByGoalId(goalId);

    const completedCount = tasks.filter(t => t.status === 'completed').length;
    const failedCount = tasks.filter(t => t.status === 'failed').length;
    const score = evaluation?.scores?.overall || 0;

    const systemMessage = {
      role: 'user',
      content: `[System: Goal did not pass — inform the user]

⚠️ GOAL NEEDS ATTENTION: "${goal.title}"

Status: ${reason.toUpperCase()}
${details}
${score > 0 ? `Best score achieved: ${score}%` : ''}
Tasks: ${completedCount}/${tasks.length} completed, ${failedCount} failed

INSTRUCTIONS:
The goal you delegated did not fully pass. Let the user know:
- What was accomplished (${completedCount} of ${tasks.length} tasks completed)
- Why it stopped (${details})
- Suggest next steps (retry with different approach, review partial results, etc.)
- Be helpful and constructive, not alarming`,
    };

    await autonomousMessageService.triggerAutonomousMessage(conversationId, systemMessage);
    console.log(`[TaskOrchestrator] Goal failure notification sent to conversation ${conversationId} for goal ${goalId}`);
  },

  async handleGoalError(goalId, error) {
    if (this._isCancellation(error)) {
      // Pause/stop/delete is not a failure — never overwrite 'paused'/'stopped' with 'failed'.
      console.log(`Goal ${goalId} cancelled — not marking as failed`);
      this.runningGoals.delete(goalId);
      return;
    }
    const goalData = this.runningGoals.get(goalId);
    const userId = goalData?.userId;

    await GoalModel.updateStatus(goalId, 'failed');
    this.runningGoals.delete(goalId);
    console.error(`Goal ${goalId} failed:`, error);

    // Broadcast failure to frontend
    if (userId) {
      broadcastToUser(userId, RealtimeEvents.GOAL_UPDATED, {
        id: goalId,
        status: 'failed',
      });
    }
  },

  async getGoalStatus(goalId) {
    const goal = await GoalModel.findOne(goalId);
    const tasks = await TaskModel.findByGoalId(goalId);

    // Handle case where goal doesn't exist
    if (!goal) {
      console.warn(`[TaskOrchestrator] Goal ${goalId} not found in database`);
      return {
        goalId,
        status: 'not_found',
        progress: 0,
        tasks: {
          total: tasks.length,
          completed: 0,
          running: 0,
          failed: 0,
        },
        currentTasks: [],
        allTasks: tasks.map((t) => ({
          id: t.id,
          goal_id: t.goal_id,
          title: t.title,
          description: t.description,
          status: t.status,
          progress: t.progress || 0,
          required_tools: Array.isArray(t.required_tools) ? t.required_tools : JSON.parse(t.required_tools || '[]'),
          agent_id: t.agent_id,
          agent_name: t.agent_name,
          workflow_id: t.workflow_id,
          input: t.input ? (typeof t.input === 'string' ? JSON.parse(t.input) : t.input) : null,
          output: t.output ? (typeof t.output === 'string' ? JSON.parse(t.output) : t.output) : null,
          error: t.error || null,
          created_at: t.created_at,
          started_at: t.started_at,
          completed_at: t.completed_at,
          order_index: t.order_index,
        })),
      };
    }

    const completedTasks = tasks.filter((t) => t.status === 'completed');
    const runningTasks = tasks.filter((t) => t.status === 'running');
    const failedTasks = tasks.filter((t) => t.status === 'failed');

    const overallProgress = tasks.length > 0 ? Math.round((completedTasks.length / tasks.length) * 100) : 0;

    return {
      goalId,
      status: goal.status,
      progress: overallProgress,
      tasks: {
        total: tasks.length,
        completed: completedTasks.length,
        running: runningTasks.length,
        failed: failedTasks.length,
      },
      currentTasks: runningTasks.map((t) => ({
        id: t.id,
        title: t.title,
        progress: t.progress || 0,
      })),
      allTasks: tasks.map((t) => ({
        id: t.id,
        goal_id: t.goal_id,
        title: t.title,
        description: t.description,
        status: t.status,
        progress: t.progress || 0,
        required_tools: Array.isArray(t.required_tools) ? t.required_tools : JSON.parse(t.required_tools || '[]'),
        agent_id: t.agent_id,
        workflow_id: t.workflow_id,
        created_at: t.created_at,
        started_at: t.started_at,
        completed_at: t.completed_at,
        order_index: t.order_index,
      })),
    };
  },

  async pauseGoal(goalId) {
    await GoalModel.updateStatus(goalId, 'paused');
    this._cancelGoal(goalId, 'paused');
  },

  async resumeGoal(goalId, provider = null, model = null) {
    const goal = await GoalModel.findOne(goalId);
    if (goal) {
      // Reset any failed/stuck tasks to pending so they can be re-executed
      const tasks = await TaskModel.findByGoalId(goalId);
      for (const task of tasks) {
        if (task.status === 'failed' || task.status === 'running') {
          await TaskModel.updateStatus(task.id, 'pending', 0);
        }
      }

      await GoalModel.updateStatus(goalId, 'executing');
      await this._clearNeedsInput(goalId);
      this.runningGoals.set(goalId, {
        userId: goal.user_id,
        startTime: Date.now(),
        status: 'executing',
        abortController: new AbortController(),
        provider,
        model,
      });

      broadcastToUser(goal.user_id, RealtimeEvents.GOAL_UPDATED, {
        id: goalId,
        status: 'executing',
      });

      this.executeGoalTasks(goalId, goal.user_id, provider, model);
    }
  },

  async stopGoal(goalId) {
    await GoalModel.updateStatus(goalId, 'stopped');
    this._cancelGoal(goalId, 'stopped');
  },

  async storeTaskResults(taskId, results) {
    // For now, just log the results. Later you might want to store these in a task_results table
    console.log(`Storing results for task ${taskId}:`, JSON.stringify(results, null, 2));
  }
};
