import { taskFailureReason, goalEvaluationPasses, taskEvaluationRejection } from './taskOutcome.js';
import { getRuntimeHook, registerRuntimeHook } from '../../utils/runtimeHooks.js';
import { parseNeedsInput } from './taskReview.js';
import { summarizeRunOutput } from './runOutput.js';
import GoalModel from '../../models/GoalModel.js';
import { databaseRepository } from '../authorization/ScopeRepository.js';
import { asRecordedRunner } from '../authorization/ResourceCreators.js';
import TaskModel from '../../models/TaskModel.js';
import GoalIterationModel from '../../models/GoalIterationModel.js';
import AgentTaskMatcher from './AgentTaskMatcher.js';
import LlmExecutionService from '../ai/LlmExecutionService.js';
import { raceWithAbort, GoalCancelledError, isCancellationError } from '../../utils/abortUtils.js';
import { buildAgentRuntime } from '../orchestrator/agentRuntime.js';
import GoalEvaluator from './GoalEvaluator.js';
import GoalProcessor from './GoalProcessor.js';
import SkillForgeOrchestrator from './SkillForgeOrchestrator.js';
import InsightTriggers from '../evolution/InsightTriggers.js';
import { broadcastToUser, RealtimeEvents } from '../../utils/realtimeSync.js';
import { detached } from '../../utils/detached.js';
import { getNodeId } from '../cluster/nodeIdentity.js';
import { checkSpendAdmission } from '../cluster/admission.js';
import autonomousMessageService from '../AutonomousMessageService.js';
import db from '../../models/database/index.js';
import fs from 'fs/promises';
import path from 'path';

/**
 * How many tasks this node will run at once.
 *
 * ---------------------------------------------------------------------------
 * WHY A CEILING AT ALL
 * ---------------------------------------------------------------------------
 * Two separate problems share this one number.
 *
 * The first is local: a group of sibling tasks used to be dispatched with an
 * unbounded `Promise.allSettled`, so a goal with fifty tasks at the same
 * order_index started fifty agent turns inside one process — fifty concurrent
 * provider streams, fifty tool sandboxes, one event loop.
 *
 * The second is the fleet: those claims complete in single-digit milliseconds,
 * while a worker polls on a multi-second interval. A primary that took the
 * whole group therefore won every race by four orders of magnitude and left
 * its workers idle — measured, with two healthy credentialed workers taking
 * ZERO claims on a six-task goal. Adding nodes changed nothing, because the
 * busiest machine in the cluster was also the greediest.
 *
 * Bounding the take fixes both: the primary runs a sane number itself and
 * leaves the rest PENDING, which is precisely the state the pull design needs
 * work to be in for anyone else to take it.
 *
 * ---------------------------------------------------------------------------
 * WHY UNCLAIMED WORK IS NOT STRANDED
 * ---------------------------------------------------------------------------
 * A ceiling alone would be a serious regression: `executeGoalTasks` visits
 * each order_index group exactly once, so tasks left behind would simply never
 * run on a single-node install. The group is therefore drained in WAVES — take
 * up to N, run them, come back for whatever is still pending — until nothing
 * claimable remains. A lone node still finishes every task in the group; it
 * just stops doing all of them simultaneously.
 *
 * The default is small on purpose. Real goals put a handful of tasks at one
 * order_index, so this changes nothing for them, and it caps the pathological
 * case that nobody designed for.
 */
const DEFAULT_LOCAL_TASK_CONCURRENCY = 4;

// A goal task gets the chat's tool-round budget (the user's maxToolRounds
// setting); this is the fallback when the setting cannot be read.
const DEFAULT_TASK_TOOL_ROUNDS = 100;
// Work turns per task in one run: continuing after the tool rounds run out,
// or fixing what the reviewer found. Each turn is a full agent turn in the
// same conversation. Bounded so a task that cannot pass still ends, and the
// goal loop's re-plan gets its chance.
const TASK_WORK_TURNS = 5;
const CONTINUE_WORK_MESSAGE = 'You ran out of tool rounds before finishing. Continue the task from exactly where you stopped: do not redo work that is already done. When the task is complete, end with a short summary of what you produced and where it is saved.';
const FIX_WORK_PREFIX = 'A reviewer checked your work on this task and it does not pass yet. Fix every point below, building on what you already did (do not start over or redo finished work), then end with a short summary of what you produced and where it is saved.\n\nREVIEW:';

function localTaskConcurrency() {
  const raw = Number(process.env.AGNT_LOCAL_TASK_CONCURRENCY);
  if (!Number.isFinite(raw) || raw < 1) return DEFAULT_LOCAL_TASK_CONCURRENCY;
  return Math.floor(raw);
}

class TaskOrchestrator {
  static runningGoals = new Map(); // Track active goals

  /**
   * Abort a running goal's in-flight work and remove it from tracking.
   * reason: 'paused' | 'stopped'. The abort reason (a GoalCancelledError)
   * propagates through raceWithAbort so awaits unblock immediately.
   */
  static _cancelGoal(goalId, reason) {
    const entry = this.runningGoals.get(goalId);
    this.runningGoals.delete(goalId);
    if (entry?.abortController && !entry.abortController.signal.aborted) {
      entry.abortController.abort(new GoalCancelledError(goalId, reason));
    }
    if (entry?.userId) {
      broadcastToUser(entry.userId, RealtimeEvents.GOAL_UPDATED, {
        id: goalId,
        status: reason,
      });
    }
  }

  static _getGoalSignal(goalId) {
    return this.runningGoals.get(goalId)?.abortController?.signal || null;
  }

  static _isCancellation(error) {
    return isCancellationError(error);
  }

  static async executeGoal(goalId, userId, experimentContext = null, provider = null, model = null, conversationId = null) {
    try {
      // Mark goal as executing
      await GoalModel.updateStatus(goalId, 'executing');

      // Reset any failed/stuck tasks to pending so they can be re-executed
      const tasks = await TaskModel.findByGoalId(goalId);
      for (const task of tasks) {
        if (task.status === 'failed' || task.status === 'running') {
          await TaskModel.updateStatus(task.id, 'pending', 0);
        }
      }

      // Start monitoring this goal with real workflow execution
      this.runningGoals.set(goalId, {
        userId,
        startTime: Date.now(),
        status: 'executing',
        abortController: new AbortController(),
        experimentContext,
        provider,
        model,
        conversationId,
      });

      // Broadcast status change to frontend
      broadcastToUser(userId, RealtimeEvents.GOAL_UPDATED, {
        id: goalId,
        status: 'executing',
      });

      // Start real task execution with workflows
      this.executeGoalTasks(goalId, userId, provider, model);

      return {
        goalId,
        status: 'started',
        message: 'Goal execution initiated with agent-based task execution',
      };
    } catch (error) {
      console.error('Error starting goal execution:', error);
      throw error;
    }
  }
  static async executeGoalTasks(goalId, userId, provider = null, model = null) {
    console.log(`Starting workflow-based execution for goal ${goalId}`);
    const signal = this._getGoalSignal(goalId);

    try {
      // Get all tasks for this goal, ordered by order_index
      const tasks = await TaskModel.findByGoalId(goalId);

      if (tasks.length === 0) {
        console.log(`No tasks found for goal ${goalId}`);
        return;
      }

      // Group tasks by order_index for parallel execution
      const taskGroups = new Map();
      for (const task of tasks) {
        const orderIndex = task.order_index || 0;
        if (!taskGroups.has(orderIndex)) {
          taskGroups.set(orderIndex, []);
        }
        taskGroups.get(orderIndex).push(task);
      }

      // Sort groups by order_index
      const sortedGroupKeys = [...taskGroups.keys()].sort((a, b) => a - b);

      // Execute groups sequentially, tasks within each group in parallel
      let previousGroupOutputs = null;

      for (const orderIndex of sortedGroupKeys) {
        const group = taskGroups.get(orderIndex);

        if (!this.runningGoals.has(goalId)) {
          console.log(`Goal ${goalId} was stopped, ending execution`);
          return;
        }

        // Filter out already-completed tasks, but collect their outputs
        const tasksToExecute = [];
        for (const task of group) {
          if (task.status === 'completed') {
            console.log(`[TaskOrchestrator] Task ${task.id} already completed, skipping`);
            try {
              const output = task.output ? (typeof task.output === 'string' ? JSON.parse(task.output) : task.output) : null;
              if (output) previousGroupOutputs = output;
            } catch { /* ignore parse errors */ }
          } else {
            tasksToExecute.push(task);
          }
        }

        if (tasksToExecute.length === 0) continue;

        // Dispatch this group in BOUNDED WAVES rather than all of it at once.
        //
        // localTaskConcurrency() above explains why the ceiling exists. This
        // loop is what makes the ceiling SAFE: each group is visited exactly
        // once by the outer loop, so simply claiming fewer tasks would strand
        // the remainder forever on an install with nobody else to run them.
        // Instead the group is drained — take up to N, run them, come back for
        // whatever is still pending — until nothing claimable is left.
        //
        // TERMINATION: every pass either claims at least one task, which
        // strictly shrinks the queue because claimed tasks are not carried
        // forward, or claims none and breaks. So the loop runs at most once
        // per task in the group.
        const waveSize = localTaskConcurrency();
        let queue = tasksToExecute;
        let stopGoal = false;

        while (queue.length > 0) {
          // Re-checked per wave, not just per group: a wave can take minutes,
          // and a goal stopped during one must not have another dispatched.
          if (!this.runningGoals.has(goalId)) {
            console.log(`Goal ${goalId} was stopped, ending execution`);
            return;
          }

          // The budget gate is applied HERE too, not only on the cluster route.
          // A ceiling that workers respect and the primary ignores is not a
          // ceiling. Checked once per WAVE rather than once per task: it is a
          // spend limit, not a quota, and a wave is this node's unit of
          // "starting new work". Returns admit:true immediately — with no query
          // at all — when no limit is configured, which is every install that
          // has not asked for one.
          const admission = await checkSpendAdmission(userId);
          if (!admission.admit) {
            // Stop admitting NEW work. Anything already running is untouched —
            // killing a turn mid-flight for a billing reason destroys more value
            // than the overage it prevents.
            console.warn(
              `[TaskOrchestrator] goal ${goalId} paused at the spend ceiling ` +
                `(${admission.reason}, spent $${admission.spentUsd ?? '?'} of $${admission.hardLimitUsd ?? '?'})`
            );
            await GoalModel.updateStatus(goalId, 'paused');
            broadcastToUser(userId, RealtimeEvents.GOAL_UPDATED, { id: goalId, status: 'paused' });
            return;
          }

          // Check dependencies for the tasks in this wave, then take a claim on
          // each one we intend to run.
          //
          // The claim is the ONLY thing standing between two nodes and running
          // the same task twice, and it is deliberately here rather than inside
          // executeTask: a task must be excluded from this wave's batch before
          // any work begins on it, not abandoned halfway through.
          const executableTasks = [];
          const deferred = [];
          for (const task of queue) {
            if (executableTasks.length >= waveSize) {
              // Past this node's ceiling. Left PENDING and UNCLAIMED on
              // purpose: pending is the only state another node can take work
              // from, and this node comes back for it next wave if none does.
              deferred.push(task);
              continue;
            }
            const canExecute = await TaskModel.canExecuteTask(task.id);
            if (!canExecute) {
              // Deferred rather than dropped — an earlier wave of this same
              // group may be exactly what satisfies the dependency.
              console.log(`Task ${task.id} dependencies not met, skipping for now`);
              deferred.push(task);
              continue;
            }
            const claimed = await TaskModel.claim(task.id, getNodeId());
            if (!claimed) {
              // Someone else holds a live lease on it. Not an error, and not
              // something to retry here — whoever holds it is running it.
              console.log(`[TaskOrchestrator] Task ${task.id} is claimed by another node — skipping`);
              continue;
            }
            executableTasks.push(task);
          }

          // Nothing left this node can start: either the fleet holds the rest,
          // or what remains is blocked on dependencies this group cannot meet.
          if (executableTasks.length === 0) break;

          if (executableTasks.length === 1) {
            // Single task — run directly
            try {
              const taskOutputs = await this.executeTask(executableTasks[0], userId, previousGroupOutputs, provider, model, signal);
              if (taskOutputs) {
                previousGroupOutputs = taskOutputs;
                console.log(`[TaskOrchestrator] Task ${executableTasks[0].id} completed with outputs for next group`);
              }
            } catch (error) {
              if (this._isCancellation(error)) {
                console.log(`Goal ${goalId} cancelled during task ${executableTasks[0].id} — ending execution`);
                return;
              }
              console.error(`Error executing task ${executableTasks[0].id}:`, error);
              await TaskModel.updateStatus(executableTasks[0].id, 'failed');
              stopGoal = true;
              break;
            }
          } else {
            // Multiple tasks in this wave — run them in parallel
            console.log(`[TaskOrchestrator] Running ${executableTasks.length} tasks in parallel (order_index: ${orderIndex})`);
            const results = await Promise.allSettled(
              executableTasks.map(task => this.executeTask(task, userId, previousGroupOutputs, provider, model, signal))
            );

            // Collect outputs from all parallel tasks
            const groupOutputs = [];
            let hasFailure = false;
            let cancelled = false;
            for (let i = 0; i < results.length; i++) {
              const result = results[i];
              if (result.status === 'fulfilled' && result.value) {
                groupOutputs.push({
                  taskId: executableTasks[i].id,
                  taskTitle: executableTasks[i].title,
                  ...result.value,
                });
              } else if (result.status === 'rejected') {
                if (this._isCancellation(result.reason)) {
                  cancelled = true;
                  continue;
                }
                console.error(`Error executing parallel task ${executableTasks[i].id}:`, result.reason);
                await TaskModel.updateStatus(executableTasks[i].id, 'failed');
                hasFailure = true;
              }
            }

            if (cancelled) {
              console.log(`Goal ${goalId} cancelled during parallel task execution — ending execution`);
              return;
            }

            // Merge parallel outputs for the next group
            if (groupOutputs.length > 0) {
              previousGroupOutputs = {
                parallelResults: groupOutputs,
                summary: groupOutputs.map(o => `[${o.taskTitle}]: ${typeof o.content === 'string' ? o.content.substring(0, 500) : 'completed'}`).join('\n\n'),
              };
            }

            if (hasFailure && groupOutputs.length === 0) {
              // Every task in this wave failed — stop execution
              stopGoal = true;
              break;
            }
          }

          queue = deferred;
        }

        if (stopGoal) break;
      }

      // Check if all tasks are complete
      // Skip completeGoal if running inside the autonomous loop — the loop handles its own completion
      const goalData = this.runningGoals.get(goalId);
      if (!goalData?.autonomous) {
        const isComplete = await this.checkGoalCompletion(goalId);
        if (isComplete) {
          await this.completeGoal(goalId);
        } else if (this.runningGoals.has(goalId)) {
          await GoalModel.updateStatus(goalId, 'needs_review');
          broadcastToUser(userId, RealtimeEvents.GOAL_UPDATED, {id:goalId,status:'needs_review'});
          this.runningGoals.delete(goalId);
        }
      }
    } catch (error) {
      if (this._isCancellation(error)) {
        console.log(`Goal ${goalId} cancelled — execution halted`);
        return;
      }
      console.error(`Error in goal execution for goal ${goalId}:`, error);
      await this.handleGoalError(goalId, error);
    }
  }
  /**
   * Keep this node's claim on a task alive for as long as the task is running.
   *
   * WHY A TIMER AND NOT A PROGRESS HOOK
   * ───────────────────────────────────
   * The lease has to outlive the work, and the work is an agent turn: it can
   * sit inside a single provider call for minutes and report nothing. Renewing
   * from a progress callback would let the lease lapse during exactly the
   * quiet stretch it exists to cover, and the reaper would then hand a
   * *running* task to another node — turning a safety mechanism into the
   * duplicate execution it was added to prevent.
   *
   * Renews at a third of the lease, so two consecutive missed ticks are still
   * survivable. unref'd, so a pending renewal can never hold the process open.
   *
   * @returns {() => void} stop function; safe to call more than once
   */
  static _holdClaim(taskId, leaseMs = TaskModel.DEFAULT_LEASE_MS) {
    const timer = setInterval(() => {
      TaskModel.renewClaim(taskId, getNodeId(), leaseMs).catch((error) => {
        // Never throw out of a timer — an unhandled rejection here would take
        // down the process over a bookkeeping write.
        console.warn(`[TaskOrchestrator] lease renewal failed for task ${taskId}: ${error.message}`);
      });
    }, Math.max(1000, Math.floor(leaseMs / 3)));
    if (typeof timer.unref === 'function') timer.unref();

    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
    };
  }

  static async executeTask(task, userId, previousTaskOutputs = null, provider = null, model = null, signal = null) {
    console.log(`[TaskOrchestrator] Executing task: ${task.title} (ID: ${task.id})`);

    // The caller already claimed this task; this keeps that claim from lapsing
    // while the agent works. Stopped in the finally below, on every path.
    const releaseLeaseTimer = this._holdClaim(task.id);

    try {
      // Step 1: Select and assign appropriate agent
      console.log(`[TaskOrchestrator] Step 1: Selecting agent for task ${task.id}`);
      const agent = await AgentTaskMatcher.selectAgentForTask(task, userId);

      // Only assign agent to task if it's not a built-in agent
      if (!agent.isBuiltIn) {
        await TaskModel.assignAgent(task.id, agent.id);
        console.log(`[TaskOrchestrator] Step 1 Complete: Agent ${agent.name} (${agent.id}) assigned to task ${task.id}`);
      } else {
        console.log(`[TaskOrchestrator] Step 1 Complete: Using built-in agent ${agent.name} (${agent.id}) for task ${task.id}`);
      }

      // Step 2: Prepare task message for agent
      console.log(`[TaskOrchestrator] Step 2: Preparing task message`);
      const { reviewerFeedback } = (await GoalModel.getWorldState(task.goal_id)) || {};
      const taskMessage = this.prepareTaskMessage(task, previousTaskOutputs, reviewerFeedback);
      console.log(`[TaskOrchestrator] Step 2 Complete: Task message prepared`);

      // Step 3: Update task status to running with input data
      console.log(`[TaskOrchestrator] Step 3: Updating task ${task.id} status to 'running'`);
      const taskInput = {
        message: taskMessage,
        previousOutputs: previousTaskOutputs,
        agent: { id: agent.id, name: agent.name },
      };
      await TaskModel.updateStatus(task.id, 'running', 0, new Date().toISOString(), null, taskInput);
      console.log(`[TaskOrchestrator] Step 3 Complete: Task ${task.id} marked as running with input data`);

      // Broadcast task running
      broadcastToUser(userId, RealtimeEvents.GOAL_TASK_UPDATED, {
        goalId: task.goal_id,
        taskId: task.id,
        title: task.title,
        status: 'running',
        agentName: agent.name,
      });

      // Step 4: Work the task to completion, like the chat does: one
      // conversation that keeps going until the work passes its own review.
      // The agent continues when it runs out of tool rounds, and fixes what the
      // reviewer found by building on its own work (it sees everything it
      // already did) instead of starting over blind. Bounded by
      // TASK_WORK_TURNS so a task that cannot pass still ends.
      console.log(`[TaskOrchestrator] Step 4: Executing task via agent ${agent.name}`);
      const ledgerCtx = { origin: 'goal_task', originId: task.goal_id };
      const { result, review } = await this._workTask(task, agent, taskMessage, userId, provider, model, signal, ledgerCtx);
      console.log(`[TaskOrchestrator] Step 4 Complete: Agent finished working the task`);

      if (review.rejected) {
        const needsInput = review.code === 'NEEDS_INPUT' ? review.needsInput : null;
        const providerFailed = review.code === 'PROVIDER_ERROR';
        const reason = (needsInput || providerFailed ? review.feedback : `Did not pass review (${review.code}): ${review.feedback}`).slice(0, 2000);
        const output = {
          content: result?.content,
          toolExecutions: result?.tool_executions || [],
          outcome: needsInput ? 'needs_input' : providerFailed ? 'provider_error' : 'incomplete',
          ...(needsInput ? { needsInput } : {}),
          timestamp: new Date().toISOString(),
        };
        await TaskModel.updateStatus(task.id, 'failed', 0, null, null, null, output, reason);
        throw Object.assign(new Error(reason), { code: needsInput ? 'TASK_NEEDS_INPUT' : providerFailed ? 'TASK_PROVIDER_ERROR' : 'TASK_REVIEW_FAILED' });
      }

      // Step 5: Process and store results
      console.log(`[TaskOrchestrator] Step 5: Processing task results`);
      const taskOutputs = await this.processTaskResult(task.id, result);
      console.log(`[TaskOrchestrator] Step 5 Complete: Task ${task.id} completed successfully`);

      // Broadcast task completed
      broadcastToUser(userId, RealtimeEvents.GOAL_TASK_UPDATED, {
        goalId: task.goal_id,
        taskId: task.id,
        title: task.title,
        status: 'completed',
        agentName: agent.name,
      });

      return taskOutputs; // Return outputs for next task
    } catch (error) {
      if (this._isCancellation(error)) {
        // Pause/stop/delete: leave the task resumable, never mark it failed.
        console.log(`[TaskOrchestrator] Task ${task.id} cancelled (${error.message}) — resetting to pending`);
        await TaskModel.updateStatus(task.id, 'pending', 0).catch(() => {});
        // Hand the claim back now rather than making the whole fleet wait out
        // a lease on a task this node has openly stopped working on.
        await TaskModel.releaseClaim(task.id, getNodeId()).catch(() => {});
        broadcastToUser(userId, RealtimeEvents.GOAL_TASK_UPDATED, {
          goalId: task.goal_id,
          taskId: task.id,
          title: task.title,
          status: 'pending',
        });
        throw error;
      }
      console.error(`[TaskOrchestrator] Error executing task ${task.id}:`, error);
      console.log(`[TaskOrchestrator] Marking task ${task.id} as failed due to error`);
      await TaskModel.updateStatus(task.id, 'failed');
      await TaskModel.releaseClaim(task.id, getNodeId()).catch(() => {});

      // Broadcast task failed
      broadcastToUser(userId, RealtimeEvents.GOAL_TASK_UPDATED, {
        goalId: task.goal_id,
        taskId: task.id,
        title: task.title,
        status: 'failed',
        error: error.message,
      });

      throw error;
    } finally {
      releaseLeaseTimer();
    }
  }
  /**
   * Grade one task's fresh result against its OWN description, the same way
   * the final evaluation grades each task (taskReview.js). The goal's
   * deliverables are context here, not requirements: they belong to the goal
   * as a whole and are checked once, by the acceptance checklist, after every
   * task has run.
   *
   * NEEDS_INPUT: the grader found the work is blocked on a prerequisite only
   * the user can supply (a credential, access, an uninstalled tool), with
   * evidence in the output. Retrying and re-planning cannot supply it, so the
   * task stops with the ask and the loop stops instead of re-planning.
   *
   * Self-reported blockers are otherwise left to processTaskResult; they are
   * shown to the grader only to find a needs-input block. A grader that cannot
   * run lets the work through: the final evaluation still fails closed on it,
   * and an outage must not burn the retry.
   * @returns {Promise<{rejected:boolean, code?:string, feedback?:string, needsInput?:{what:string,why:string}}>}
   */
  static async _reviewTaskResult(task, result, userId, provider, model) {
    const needsInputReview = (needsInput) => ({
      rejected: true,
      code: 'NEEDS_INPUT',
      needsInput,
      feedback: `Needs from you: ${needsInput.what}${needsInput.why ? ` (${needsInput.why})` : ''}`.slice(0, 1500),
    });
    const selfReportedBlock = taskFailureReason(result);
    try {
      const goal = await GoalModel.findOne(task.goal_id);
      const output = { content: result?.content, toolExecutions: result?.tool_executions || [] };
      const reviewed = { ...task, status: 'completed', error: null, output };
      if (selfReportedBlock) {
        if (!String(result?.content || '').trim()) return { rejected: false };
        const graded = await GoalEvaluator.aiEvaluateTaskOutput(reviewed, output, goal?.success_criteria || {}, userId, provider, model);
        const needsInput = parseNeedsInput(graded?.needsInput);
        return needsInput ? needsInputReview(needsInput) : { rejected: false };
      }
      const graded = await GoalEvaluator.evaluateTask(reviewed, goal?.success_criteria || {}, userId, provider, model);
      const code = taskEvaluationRejection(graded);
      if (!code || code === 'EVALUATION_UNAVAILABLE' || graded?.criteriaMet?.evaluated === false) return { rejected: false };
      if (graded.needsInput) return needsInputReview(graded.needsInput);
      return { rejected: true, code, feedback: String(graded.feedback || 'Criteria not met').slice(0, 1500) };
    } catch (error) {
      if (this._isCancellation(error)) throw error;
      console.warn(`[TaskOrchestrator] Review unavailable for task ${task.id}: ${error.message}`);
      return { rejected: false };
    }
  }

  static prepareTaskMessage(task, previousTaskOutputs, reviewerFeedback = []) {
    let message = `TASK ASSIGNMENT:
Title: ${task.title}
Description: ${task.description}

OBJECTIVE: Complete this task using your assigned tools. Provide clear, actionable results.`;

    if (Array.isArray(reviewerFeedback) && reviewerFeedback.length) {
      message += `

REVIEWER FEEDBACK (a person reviewed earlier work on this goal; address every point that applies to this task):
${reviewerFeedback.map((entry) => `- ${entry.text}`).join('\n')}`;
    }

    if (previousTaskOutputs) {
      message += `

PREVIOUS TASK DATA:
${JSON.stringify(previousTaskOutputs, null, 2)}

IMPORTANT: Use the previous task outputs as input data for your work. Build upon what has already been completed.`;
    }

    message += `

DELIVERABLES:
- Provide clear output/results that can be used by subsequent tasks
- Use your tools as needed to accomplish the objective
- Report completion status and any relevant findings

Begin working on this task now.`;

    return message;
  }
  /**
   * Run one task until its work passes review, it needs the user, or it runs
   * out of work turns. Each turn continues the same conversation:
   *   - tool rounds exhausted -> "continue from where you stopped" (no review:
   *     the work is unfinished, grading it would only reject it)
   *   - review rejected       -> the findings, to fix on top of what exists
   *   - review passed / NEEDS_INPUT -> done
   * The reviewer always sees the tool executions of every turn, so evidence
   * produced in an earlier turn still counts.
   * @returns {Promise<{result:object, review:object}>}
   */
  static async _workTask(task, agent, taskMessage, userId, provider, model, signal, ledgerCtx) {
    const allToolExecutions = [];
    let conversation = null;
    let nextMessage = taskMessage;
    let result = null;
    let review = { rejected: true, code: 'NOT_RUN', feedback: 'The task did not run.' };
    for (let turn = 1; turn <= TASK_WORK_TURNS; turn++) {
      result = await this.executeTaskViaAgentChat(agent, nextMessage, userId, provider, model, signal, ledgerCtx, { priorMessages: conversation });
      allToolExecutions.push(...(result.tool_executions || []));
      result = { ...result, tool_executions: [...allToolExecutions] };
      conversation = result.messages || null;
      const lastTurn = turn === TASK_WORK_TURNS;

      if (result.providerFailed) {
        // No model could answer. Grading a provider's error notice only
        // invents a reason, and another turn would fail the same way.
        review = { rejected: true, code: 'PROVIDER_ERROR', feedback: `No model could run this task: ${result.error}`.slice(0, 1500) };
        break;
      }

      if (result.toolRoundsExhausted && !lastTurn) {
        console.log(`[TaskOrchestrator] Task ${task.id} used its tool rounds (turn ${turn}) — continuing the same conversation`);
        nextMessage = CONTINUE_WORK_MESSAGE;
        continue;
      }
      review = await this._reviewTaskResult(task, result, userId, provider, model);
      if (!review.rejected || review.code === 'NEEDS_INPUT' || lastTurn) break;
      console.log(`[TaskOrchestrator] Task ${task.id} did not pass review (${review.code}, turn ${turn}) — fixing in the same conversation`);
      nextMessage = `${FIX_WORK_PREFIX}\n${review.feedback}`;
    }
    return { result, review };
  }

  static async executeTaskViaAgentChat(agent, taskMessage, userId, reqProvider = null, reqModel = null, signal = null, ledgerCtx = null, { priorMessages = null } = {}) {
    console.log(`[TaskOrchestrator] Sending task to agent ${agent.name} via chat`);

    try {
      // A continuing turn carries the conversation so far. Its system message
      // is dropped: the runtime prompt is rebuilt and prepended below, and a
      // kept copy would be merged into it a second time.
      const messages = [
        ...(Array.isArray(priorMessages) ? priorMessages.filter((message) => message?.role !== 'system') : []),
        { role: 'user', content: taskMessage },
      ];

      // Priority: request provider/model → agent config → user settings
      let provider = reqProvider;
      let model = reqModel;

      // If not from request, check agent config
      if (!provider && agent.provider && agent.provider.trim() !== '') {
        provider = agent.provider;
      }
      if (!model && agent.model && agent.model.trim() !== '') {
        model = agent.model;
      }

      // User settings: the default provider/model when neither the request nor
      // the agent names one, and the tool-round budget the chat uses.
      const UserModel = (await import('../../models/UserModel.js')).default;
      const userSettings = await UserModel.getUserSettings(userId).catch(() => null);
      const maxToolRounds = Number.isInteger(userSettings?.maxToolRounds) && userSettings.maxToolRounds > 0
        ? userSettings.maxToolRounds : DEFAULT_TASK_TOOL_ROUNDS;
      if (!provider || !model) {
        if (!provider) {
          provider = userSettings?.selectedProvider;
          console.log(`[TaskOrchestrator] Using user's default provider: ${provider}`);
        }
        if (!model) {
          model = userSettings?.selectedModel;
          console.log(`[TaskOrchestrator] Using user's default model: ${model}`);
        }
      }

      // Validate that we have provider and model
      if (!provider || !model) {
        throw new Error('No provider/model configured. Please set your default provider and model in user settings.');
      }

      console.log(`[TaskOrchestrator] Executing with provider: ${provider}, model: ${model}`);

      // SAME RUNTIME AS THE AGENT CHAT. This block previously filtered
      // getAvailableToolSchemas() — called with no userId, so Tool Forge
      // tools were absent entirely (issue #64) — by assignedTools alone,
      // ignoring toolAccessMode, the agent defaults and the universal
      // primitives. The prompt then told the agent to call activate_skill
      // and save_agent_memory, neither of which was in its schema list.
      // Resolved after provider/model so the prompt's block gates see the
      // provider that will actually serve the turn.
      const { systemPrompt, toolSchemas: availableTools, context: runtimeContext } = await buildAgentRuntime({
        agentId: agent.id,
        ...(agent.isBuiltIn === true ? {builtInAgent:agent} : {}),
        userId,
        latestUserMessage: taskMessage,
        provider,
      });

      const providerChain = await this._providerChainFor(userId, provider, model, ledgerCtx?.origin);

      // Execute with tools using LlmExecutionService
      // CRITICAL FIX: Pass userId in context so tools can access OAuth tokens
      const result = await LlmExecutionService.executeWithTools({
        provider,
        model,
        providerChain,
        userId,
        messages,
        toolSchemas: availableTools,
        systemPrompt,
        context: {
          // Preserve the resolved tool ceiling and discovery/prompt state from
          // the same runtime that built availableTools. Identity below is
          // supplied by this trusted caller, not by the task message.
          ...runtimeContext,
          userId, // CRITICAL: Add userId to context for tool authentication
          agentId: agent.id,
          agentName: agent.name,
        },
        // PRD-122: attribute this call's spend to whatever caused it.
        //
        // Supplied by the caller rather than hard-coded, because this method
        // has two callers with genuinely different answers: the goal system
        // (goal_task) and the run_agent tool (agent). Hard-coding 'goal_task'
        // filed every run_agent invocation under goal spend with a null goal
        // id — real money attributed to a goal that does not exist.
        ledger: ledgerCtx || { origin: 'system', originId: null },
        // The chat's budget (user setting, default 100). This was 10: a goal
        // task was cut off mid-work after ten tool rounds, a tenth of what the
        // same request gets in the chat, then graded on the unfinished work.
        maxToolRounds,
        signal,
      });

      // Format response to match expected structure
      return {
        content: result.content,
        toolRoundsExhausted: result.toolRoundsExhausted === true,
        messages: result.messages,
        // A recovered provider error is a notice, not the agent's reply. With
        // a chain it means no model in it could answer.
        ...(result.error || result.success === false || result.recoveredFromError
          ? {success:false,error:result.error || result.recoveredError || 'Execution failed'} : {}),
        ...(result.recoveredFromError ? { providerFailed: true } : {}),
        tool_executions: result.toolExecutions.map((execution) => ({
          name: execution.name,
          callId: execution.callId ?? null,
          arguments: execution.arguments,
          response: execution.response,
        })),
        usage: result.usage || null,
        ...(result.executionTelemetry ? {executionTelemetry:result.executionTelemetry,requestMetrics:result.executionTelemetry.requestMetrics} : {}),
      };
    } catch (error) {
      console.error('[TaskOrchestrator] Error executing task via agent chat');
      throw error;
    }
  }

  /**
   * Who to try for a task, in order: the requested pair first, then the
   * account's default and fallbacks (and, for background origins, routed
   * picks) — the chain every other background model call uses
   * (ModelRouter.resolveChain). A pinned model the account cannot run (a
   * retired id, a plan that does not include it) then falls back to one it
   * can. The requested pair is kept exactly as given. Null = that pair only.
   */
  static async _providerChainFor(userId, provider, model, origin) {
    try {
      const { resolveChain, canonicalProvider } = await import('../ai/ModelRouter.js');
      const { chain } = await resolveChain({ userId, origin: origin || 'goal_task', requested: { provider, model } });
      const requestedKey = `${canonicalProvider(provider)}::${String(model).toLowerCase()}`;
      const others = chain.filter((tier) => `${canonicalProvider(tier.provider)}::${String(tier.model || '').toLowerCase()}` !== requestedKey);
      return [{ provider, model }, ...others.map(({ provider: tierProvider, model: tierModel }) => ({ provider: tierProvider, model: tierModel }))];
    } catch (error) {
      console.warn(`[TaskOrchestrator] No fallback chain for ${provider}/${model}: ${error.message}`);
      return null;
    }
  }
  static async processTaskResult(taskId, agentResponse) {
    console.log(`[TaskOrchestrator] Processing results for task ${taskId}`);

    // Extract structured data from agent response
    const outputs = {
      content: agentResponse.content,
      toolExecutions: agentResponse.tool_executions || [],
      files: this.extractFileReferences(agentResponse),
      timestamp: new Date().toISOString(),
      usage: agentResponse.usage || null,
    };

    const failure = taskFailureReason(agentResponse);
    if (failure) {
      outputs.outcome = 'blocked';
      await TaskModel.updateStatus(taskId, 'failed', 0, null, outputs.timestamp, null, outputs);
      throw Object.assign(new Error(failure), {code:'TASK_BLOCKED'});
    }

    // Mark task as completed with output data
    await TaskModel.updateStatus(taskId, 'completed', 100, null, outputs.timestamp, null, outputs);

    // Store results (for backward compatibility)
    await this.storeTaskResults(taskId, outputs);

    return outputs;
  }
  static extractFileReferences(agentResponse) {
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
  }
  static async loadToolLibrary() {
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
  }
  static async checkGoalCompletion(goalId) {
    const tasks = await TaskModel.findByGoalId(goalId);
    const completedTasks = tasks.filter((t) => t.status === 'completed');
    return completedTasks.length === tasks.length && tasks.length > 0;
  }
  static async completeGoal(goalId) {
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
  }

  /**
   * Send goal completion results back to the originating chat conversation.
   * Collects all task outputs and triggers an autonomous message so Annie can
   * synthesize a final response for the user.
   */
  static async _sendGoalResultsToChat(goalId, conversationId, evaluation) {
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
  }

  /**
   * Failed tasks whose stored outcome says they need something only the user
   * can supply, with the ask: [{ taskId, title, what, why }].
   */
  static async _tasksNeedingInput(goalId) {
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
  }

  /** Failed tasks whose stored outcome is a provider failure, with the error. */
  static async _tasksWithProviderFailure(goalId) {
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
  }

  /** The first task this run lost to a provider failure, or null. */
  static async _taskProviderFailure(goalId) {
    return (await this._tasksWithProviderFailure(goalId))[0] || null;
  }

  /**
   * Stop the run because no model could run a task. The goal fails with the
   * provider's error (a scheduled run records it as the run's error); the
   * plan is left as it is, and the next run tries again.
   */
  static async _stopForProviderFailure(goalId, userId, iteration, failure, conversationId) {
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
  }

  /** A new or resumed run retries the tasks a provider failure stopped. Never throws. */
  static async _releaseProviderFailures(goalId) {
    try {
      for (const entry of await this._tasksWithProviderFailure(goalId)) {
        await TaskModel.updateStatus(entry.taskId, 'pending', 0);
      }
    } catch (error) {
      console.error(`[AGI Loop] Could not release the tasks goal ${goalId} lost to a provider failure:`, error);
    }
  }

  /**
   * Stop the loop because work is blocked on the user, and say exactly what is
   * needed: in world_state.needsInput, on the realtime channel and in the chat
   * the goal came from. Resuming re-runs the blocked tasks.
   */
  static async _stopForInput(goalId, userId, iteration, needsInput, conversationId) {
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
  }

  /**
   * A new or resumed run starts with no outstanding ask. With releaseTasks,
   * tasks stopped on one go back to pending so they run again. Never throws.
   */
  static async _clearNeedsInput(goalId, { releaseTasks = false } = {}) {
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
  }

  /**
   * Send goal failure/stuck notification back to the originating chat conversation.
   */
  static async _sendGoalFailureToChat(goalId, conversationId, reason, details, evaluation = null) {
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
  }
  static async handleGoalError(goalId, error) {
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
  }
  static async getGoalStatus(goalId) {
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
  }
  static async pauseGoal(goalId) {
    await GoalModel.updateStatus(goalId, 'paused');
    this._cancelGoal(goalId, 'paused');
  }
  static async resumeGoal(goalId, provider = null, model = null) {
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
  }
  static async stopGoal(goalId) {
    await GoalModel.updateStatus(goalId, 'stopped');
    this._cancelGoal(goalId, 'stopped');
  }
  static async storeTaskResults(taskId, results) {
    // For now, just log the results. Later you might want to store these in a task_results table
    console.log(`Storing results for task ${taskId}:`, JSON.stringify(results, null, 2));
  }

  // ==================== AGI LOOP: Autonomous Goal Execution ====================

  /**
   * Execute a goal autonomously with iterative feedback loop.
   * Evaluate → Re-plan failed tasks → Re-execute → Repeat until pass or max iterations.
   */
  /**
   * One scheduled run of a goal (a routine): the whole job, done again.
   *
   * Every run starts fresh: tasks back to their plan and to pending
   * (resetForNewRun) and the loop from iteration 1. Before this, a routine
   * kept its first run's completed tasks, so later runs skipped them and
   * re-graded day one's output; a run that ended "stopped" was RESUMED by the
   * next day's run (2026-10-21); and a re-plan's rewrite of a task became
   * that task for every later run.
   *
   * A run in which no task ran did no work and is reported as an error, never
   * completed. A goal that is gone (deleted, or not this user's) asks the
   * scheduler to switch its schedule off (`disableSchedule`).
   */
  static async runScheduledGoal(goalId, userId, options = {}) {
    const goal = await GoalModel.findOne(goalId);
    if (!goal || goal.deleted_at || goal.user_id !== userId) {
      return { goalId, status: 'error', reason: 'goal_missing', error: 'The goal this routine runs no longer exists.', disableSchedule: true };
    }
    if (this.runningGoals.has(goalId)) {
      return { goalId, status: 'error', reason: 'already_running', error: 'The goal was still running from before; this run was skipped.' };
    }
    const startedAt = new Date().toISOString();
    await this._recordTaskPlans(goalId);
    await TaskModel.resetForNewRun(goalId);
    const result = await this.executeGoalAutonomous(goalId, userId, { ...options, freshRun: true });
    if (result?.status === 'stopped') return result;
    const tasks = await TaskModel.findByGoalId(goalId);
    const worked = tasks.some((task) => task.started_at && task.started_at >= startedAt);
    if (!worked) {
      return { ...(result || {}), goalId, status: 'error', reason: 'no_tasks_ran', error: `No task ran in this run${result?.reason ? ` (${result.reason})` : ''}.` };
    }
    // The next run resets these tasks, so the run keeps its own copy of what it produced.
    return { ...(result || {}), goalId, runOutput: summarizeRunOutput(tasks) };
  }

  /**
   * Record the plan of each task that has none yet, before this run can
   * re-plan it or prune the history the plan is read from. The plan is the
   * earliest definition on record: the first iteration snapshot (taken
   * before any re-plan), else the task as it stands. Never throws: without a
   * recorded plan, resetForNewRun keeps the task's current definition.
   */
  static async _recordTaskPlans(goalId) {
    try {
      const recorded = await TaskModel.recordPlan(goalId, () => GoalIterationModel.earliestTaskSnapshot(goalId));
      if (recorded > 0) console.log(`[AGI Loop] Recorded the plan of ${recorded} task(s) of goal ${goalId}`);
    } catch (error) {
      console.error(`[AGI Loop] Could not record the task plans of goal ${goalId}:`, error);
    }
  }

  static async executeGoalAutonomous(goalId, userId, { maxIterations = 50, provider = null, model = null, conversationId = null, freshRun = false } = {}) {
    try {
      console.log(`[AGI Loop] Starting autonomous execution for goal ${goalId} (max ${maxIterations} iterations)`);
      await this._recordTaskPlans(goalId);

      // Must run before updateLoopStatus below overwrites the previous run's
      // loop state — that state is what tells us whether to resume or start fresh.
      // A fresh run (runScheduledGoal) never resumes an earlier run.
      const resume = freshRun ? await this._freshRunState(goalId) : await this._resolveResumeState(goalId, maxIterations);

      await GoalModel.updateMaxIterations(goalId, maxIterations);
      await GoalModel.updateLoopStatus(goalId, 'starting');
      await GoalModel.updateStatus(goalId, 'executing');
      // Starting the loop again is how the user answers a needs-input stop:
      // the tasks it blocked run again (other failures keep their re-plan).
      await this._clearNeedsInput(goalId, { releaseTasks: true });
      await this._releaseProviderFailures(goalId);

      this.runningGoals.set(goalId, {
        userId,
        startTime: Date.now(),
        status: 'executing',
        abortController: new AbortController(),
        autonomous: true,
        provider,
        model,
        conversationId,
      });

      // Bootstrap: goals created without tasks (e.g. proposals inserted
      // directly into the goals table by an agent) can never pass evaluation —
      // the loop would burn LLM eval calls on an empty task list and stop as
      // "stuck". Plan tasks from the goal description before entering the loop.
      let bootstrappedTasks = await TaskModel.findByGoalId(goalId);
      if (bootstrappedTasks.length === 0) {
        console.log(`[AGI Loop] Goal ${goalId} has 0 tasks — bootstrapping task plan from goal description`);
        await GoalModel.updateLoopStatus(goalId, 'planning');
        try {
          bootstrappedTasks = await GoalProcessor.planTasksForExistingGoal(goalId, userId, provider, model);
          console.log(`[AGI Loop] Bootstrapped ${bootstrappedTasks.length} tasks for goal ${goalId}`);
        } catch (bootstrapError) {
          console.error(`[AGI Loop] Task bootstrap failed for goal ${goalId}:`, bootstrapError.message);
        }
        await GoalModel.updateLoopStatus(goalId, 'starting');
      }

      // Fail fast: if there are still no tasks, exit with a clear error
      // instead of looping evaluate/replan against nothing.
      if (bootstrappedTasks.length === 0) {
        console.error(`[AGI Loop] Goal ${goalId} has no tasks and task planning failed — aborting (no_tasks)`);
        await GoalModel.updateLoopStatus(goalId, 'error');
        await GoalModel.updateStatus(goalId, 'failed');
        broadcastToUser(userId, RealtimeEvents.GOAL_LOOP_ERROR, {
          goalId,
          error: 'no_tasks: goal has no tasks and automatic task planning failed',
        });
        if (conversationId) {
          this._sendGoalFailureToChat(goalId, conversationId, 'no_tasks', 'Goal has no tasks and automatic task planning failed — nothing to execute.').catch(() => {});
        }
        this.runningGoals.delete(goalId);
        return { goalId, status: 'error', reason: 'no_tasks' };
      }

      let identicalReplanCount = 0;
      let lastReplanHash = null;

      // Keep/discard tracking (monotone improvement guarantee), seeded from
      // the previous run's persisted state when resuming an interrupted loop.
      let bestScore = resume.bestScore;
      let bestIteration = resume.bestIteration;
      let bestTaskSnapshot = resume.bestTaskSnapshot;

      for (let iteration = resume.startIteration; iteration <= maxIterations; iteration++) {
        const iterationStart = Date.now();

        // Check if goal was paused/stopped
        if (!this.runningGoals.has(goalId)) {
          console.log(`[AGI Loop] Goal ${goalId} was stopped, ending loop at iteration ${iteration}`);
          await GoalModel.updateLoopStatus(goalId, 'stopped');
          return { goalId, status: 'stopped', iteration };
        }

        console.log(`[AGI Loop] === Iteration ${iteration}/${maxIterations} for goal ${goalId} ===`);
        await GoalModel.updateIteration(goalId, iteration);
        await GoalModel.updateLoopStatus(goalId, 'executing');

        broadcastToUser(userId, RealtimeEvents.GOAL_ITERATION_START, {
          goalId,
          iteration,
          maxIterations,
          phase: 'executing',
          bestScore,
          bestIteration,
        });

        // Phase 1: Execute tasks
        try {
          await this.executeGoalTasks(goalId, userId, provider, model);
        } catch (error) {
          console.error(`[AGI Loop] Task execution error at iteration ${iteration}:`, error);
          // Don't break — evaluate what we have
        }

        // Cancellation check between phases: don't burn an evaluation LLM call after pause/stop
        if (!this.runningGoals.has(goalId)) {
          console.log(`[AGI Loop] Goal ${goalId} was paused/stopped during execution at iteration ${iteration}`);
          await GoalModel.updateLoopStatus(goalId, 'stopped');
          return { goalId, status: 'stopped', iteration };
        }

        // No model could run a task: the plan is not the problem, so a re-plan
        // would rewrite it for nothing, and grading would grade an error notice.
        const providerFailure = await this._taskProviderFailure(goalId);
        if (providerFailure) return this._stopForProviderFailure(goalId, userId, iteration, providerFailure, conversationId);

        // A task blocked on something only the user can supply stops the loop
        // here: grading and re-planning would spend rounds that cannot succeed.
        const needsInput = await this._tasksNeedingInput(goalId);
        if (needsInput.length) return this._stopForInput(goalId, userId, iteration, needsInput, conversationId);

        // Phase 2: Evaluate
        broadcastToUser(userId, RealtimeEvents.GOAL_ITERATION_EVALUATE, {
          goalId,
          iteration,
          phase: 'evaluating',
        });

        const gradingEntry = this.runningGoals.get(goalId);
        const gradingCurrent = () => this.runningGoals.get(goalId) === gradingEntry && !gradingEntry?.abortController?.signal.aborted;
        const assertGradingCurrent = () => { if (!gradingCurrent()) throw Object.assign(new Error('Superseded goal execution'),{code:'STALE_GOAL_EVALUATION'}); };
        let evaluation;
        let evaluationFailed = false;
        try {
          evaluation = await raceWithAbort(
            // A failed grade is the loop's to act on (re-plan, or needs_review
            // when it stops); it must not flag a still-running goal for review.
            GoalEvaluator.evaluateGoal(goalId, userId, 'automatic', provider, model, {assertCurrent:assertGradingCurrent,keepStatusOnFail:true}),
            this._getGoalSignal(goalId)
          );
        } catch (error) {
          if (!gradingCurrent() || this._isCancellation(error)) {
            console.log(`[AGI Loop] Goal ${goalId} cancelled during evaluation at iteration ${iteration}`);
            return { goalId, status: 'stopped', iteration };
          }
          if (['STALE_GOAL_EVALUATION','EVALUATION_COMMIT_UNKNOWN'].includes(error.code)) {
            if (this.runningGoals.get(goalId) === gradingEntry) this.runningGoals.delete(goalId);
            // The loop is stopping on an evaluation whose commit is uncertain;
            // the goal must not keep reading as running. A stale evaluation
            // belongs to whoever changed the goal, so it is left alone.
            if (error.code === 'EVALUATION_COMMIT_UNKNOWN') {
              await GoalModel.updateLoopStatus(goalId, 'stopped').catch(() => {});
              await GoalModel.updateStatus(goalId, 'needs_review').catch((statusError) => console.error(`[AGI Loop] Could not flag goal ${goalId} for review:`, statusError));
            }
            return {goalId,status:'needs_review',reason:error.code,iteration};
          }
          console.error(`[AGI Loop] Evaluation error at iteration ${iteration}:`, error);
          evaluationFailed = true;
          evaluation = { passed: false, scores: { overall: 0 }, feedback: error.message };
        }

        if (!gradingCurrent()) return {goalId,status:'stopped',iteration};
        // Counters never overrule negative/unknown evaluation or failed evidence.
        const evaluatedTasks = await TaskModel.findByGoalId(goalId);
        evaluation.passed = goalEvaluationPasses(evaluation, evaluatedTasks, evaluationFailed);
        if (evaluationFailed || (evaluation.taskEvaluations || []).some(t => t.criteriaMet?.error === true || t.criteriaMet?.evaluated === false)) {
          await GoalModel.updateLoopStatus(goalId, 'stopped');
          await GoalModel.updateStatus(goalId, 'needs_review');
          broadcastToUser(userId, RealtimeEvents.GOAL_UPDATED, {id:goalId,status:'needs_review'});
          this.runningGoals.delete(goalId);
          return {goalId,status:'needs_review',reason:'evaluation_failed',iteration};
        }

        const iterationDuration = Date.now() - iterationStart;

        const currentScore = evaluation.scores?.overall || 0;
        const isImprovement = currentScore > bestScore;

        // Update best tracking if improved
        if (isImprovement) {
          bestScore = currentScore;
          bestIteration = iteration;
          // Snapshot current tasks for potential revert
          bestTaskSnapshot = await this._captureTaskSnapshot(goalId);
          // Persist best-tracking so an interrupted run can resume with it
          // (the snapshot itself is recovered from that iteration's DB record).
          try {
            const stateWithBest = await GoalModel.getWorldState(goalId);
            stateWithBest.best = { score: bestScore, iteration: bestIteration, updatedAt: new Date().toISOString() };
            await GoalModel.updateWorldState(goalId, stateWithBest);
          } catch (bestError) {
            console.error(`[AGI Loop] Failed to persist best-tracking (non-fatal):`, bestError.message);
          }
          console.log(`[AGI Loop] New best score: ${bestScore}% at iteration ${iteration}`);
        } else {
          console.log(`[AGI Loop] No improvement (${currentScore}% <= best ${bestScore}%) — will try different approach`);
        }

        // Phase 3: Check if passed
        if (evaluation.passed) {
          console.log(`[AGI Loop] Goal ${goalId} PASSED at iteration ${iteration} (${evaluation.scores.overall}%)`);

          await GoalModel.updateLoopStatus(goalId, 'completed');
          // Validation was committed atomically by GoalEvaluator; do not republish stale status.

          // Record iteration (non-fatal if this fails)
          try {
            await GoalIterationModel.create(
              goalId, iteration, evaluation.scores.overall, true,
              await GoalModel.getWorldState(goalId), [], iterationDuration,
              await this._captureTaskSnapshot(goalId)
            );
            await GoalIterationModel.prune(goalId);
          } catch (recordError) {
            console.error(`[AGI Loop] Failed to record iteration (non-fatal):`, recordError.message);
          }

          broadcastToUser(userId, RealtimeEvents.GOAL_LOOP_COMPLETED, {
            goalId,
            iteration,
            score: evaluation.scores.overall,
            bestScore: evaluation.scores.overall,
            passed: true,
          });

          // Auto-merge: send results summary back to the originating conversation
          // Detached: the goal has passed; nothing after this may undo that.
          if (conversationId) {
            detached('AGI Loop: auto-merge to chat', () => this._sendGoalResultsToChat(goalId, conversationId, evaluation));
          }

          // Fire-and-forget: trigger unified insight extraction + SkillForge (non-blocking)
          detached('AGI Loop: insight/SkillForge analysis', () => InsightTriggers.onGoalCompleted(goalId, userId, provider, model));

          this.runningGoals.delete(goalId);
          return { goalId, status: 'completed', iteration, score: evaluation.scores.overall };
        }

        // Cancellation check between phases: don't burn a replanning LLM call after pause/stop
        if (!this.runningGoals.has(goalId)) {
          console.log(`[AGI Loop] Goal ${goalId} was paused/stopped before replanning at iteration ${iteration}`);
          await GoalModel.updateLoopStatus(goalId, 'stopped');
          return { goalId, status: 'stopped', iteration };
        }

        // Phase 4: Record the graded iteration BEFORE re-planning. Re-planning
        // resets tasks to pending (clearing their review errors) and rewrites
        // their title and description in place, so this is the only moment
        // the work, its outputs and its rejection reasons can be captured.
        // A pause or stuck-stop during the re-plan must not lose the round.
        const iterationRecordId = await this._recordIteration(goalId, iteration, evaluation, iterationDuration);

        // Phase 5: Re-plan failed tasks
        console.log(`[AGI Loop] Goal ${goalId} needs improvement (${evaluation.scores.overall}%) — re-planning`);
        await GoalModel.updateLoopStatus(goalId, 'replanning');

        broadcastToUser(userId, RealtimeEvents.GOAL_ITERATION_REPLAN, {
          goalId,
          iteration,
          score: currentScore,
          bestScore,
          bestIteration,
          isImprovement,
          phase: 'replanning',
        });

        const replannedTasks = await raceWithAbort(
          this._replanFailedTasks(goalId, evaluation, userId, provider, model, {
            bestScore,
            bestIteration,
            isImprovement,
            bestTaskSnapshot,
            currentIteration: iteration,
          }),
          this._getGoalSignal(goalId)
        );
        if (iterationRecordId !== null) {
          try {
            await GoalIterationModel.setReplannedTasks(iterationRecordId, replannedTasks);
          } catch (recordError) {
            console.error(`[AGI Loop] Failed to attach re-plan to iteration ${iteration} of goal ${goalId}:`, recordError);
          }
        }

        // Guard: detect identical re-plans
        const replanHash = JSON.stringify(replannedTasks.map((t) => t.title + t.description).sort());
        if (replanHash === lastReplanHash) {
          identicalReplanCount++;
          if (identicalReplanCount >= 3) {
            console.error(`[AGI Loop] Identical re-plan detected 3x for goal ${goalId} — stopping`);
            await GoalModel.updateLoopStatus(goalId, 'stuck');
            await GoalModel.updateStatus(goalId, 'needs_review');
            broadcastToUser(userId, RealtimeEvents.GOAL_LOOP_ERROR, {
              goalId,
              iteration,
              error: 'Identical re-plan detected 3 times — stopping to prevent infinite loop',
            });
            if (conversationId) {
              this._sendGoalFailureToChat(goalId, conversationId, 'stuck', 'Goal got stuck — identical replans detected 3 times.', evaluation).catch(() => {});
            }
            this.runningGoals.delete(goalId);
            return { goalId, status: 'stuck', iteration, reason: 'identical_replan' };
          }
        } else {
          identicalReplanCount = 0;
          lastReplanHash = replanHash;
        }

        broadcastToUser(userId, RealtimeEvents.GOAL_ITERATION_END, {
          goalId,
          iteration,
          score: currentScore,
          bestScore,
          bestIteration,
          isImprovement,
          replannedCount: replannedTasks.length,
          duration: iterationDuration,
        });
      }

      // Max iterations reached
      console.log(`[AGI Loop] Max iterations (${maxIterations}) reached for goal ${goalId}`);
      await GoalModel.updateLoopStatus(goalId, 'max_iterations');
      await GoalModel.updateStatus(goalId, 'needs_review');
      broadcastToUser(userId, RealtimeEvents.GOAL_LOOP_ERROR, {
        goalId,
        iteration: maxIterations,
        error: 'Max iterations reached',
      });
      if (conversationId) {
        this._sendGoalFailureToChat(goalId, conversationId, 'max_iterations', `Goal reached the maximum of ${maxIterations} iterations without passing.`).catch(() => {});
      }
      this.runningGoals.delete(goalId);
      return { goalId, status: 'max_iterations', iteration: maxIterations };
    } catch (error) {
      if (this._isCancellation(error)) {
        console.log(`[AGI Loop] Goal ${goalId} cancelled — loop halted`);
        await GoalModel.updateLoopStatus(goalId, 'stopped').catch(() => {});
        return { goalId, status: 'stopped' };
      }
      console.error(`[AGI Loop] Fatal error for goal ${goalId}:`, error);
      await GoalModel.updateLoopStatus(goalId, 'error');
      await this.handleGoalError(goalId, error);
      broadcastToUser(userId, RealtimeEvents.GOAL_LOOP_ERROR, {
        goalId,
        error: error.message,
      });
      return { goalId, status: 'error', error: error.message };
    }
  }

  /**
   * Re-plan failed/low-scoring tasks using LLM analysis.
   * Resets failed tasks to pending with updated descriptions.
   */
  static async _replanFailedTasks(goalId, evaluation, userId, provider = null, model = null, loopContext = {}) {
    const goal = await GoalModel.findOne(goalId);
    const tasks = await TaskModel.findByGoalId(goalId);
    const worldState = await GoalModel.getWorldState(goalId);

    // Identify tasks needing re-work
    const taskEvaluations = evaluation.taskEvaluations || [];
    const failedTasks = tasks.filter((task) => {
      const taskEval = taskEvaluations.find((te) => te.taskId === task.id);
      return task.status === 'failed' || (taskEval && taskEval.score < 70);
    });

    // What each task looked like when it was graded. Re-planning rewrites
    // tasks in place, so this is recorded on the iteration as their history.
    const replanRecord = (task, next = {}) => {
      const taskEval = taskEvaluations.find((te) => te.taskId === task.id);
      return {
        id: task.id,
        title: next.title || task.title,
        description: next.description || task.description,
        previous: {
          title: task.title,
          description: task.description,
          status: task.status,
          error: task.error ?? null,
          score: taskEval?.score ?? null,
          feedback: taskEval?.feedback ?? null,
        },
      };
    };

    if (failedTasks.length === 0) {
      // If no specific failures, reset all non-completed tasks
      const incompleteTasks = tasks.filter((t) => t.status !== 'completed' || t.status === 'needs_review');
      for (const task of incompleteTasks) {
        await TaskModel.updateStatus(task.id, 'pending', 0);
      }
      return incompleteTasks.map((t) => replanRecord(t));
    }

    // Use LLM to generate improved task descriptions
    const { bestScore = 0, bestIteration = 0, isImprovement = true, currentIteration = 0 } = loopContext;

    // Get iteration history from world state for context
    const iterationHistory = worldState?.iterationHistory || [];
    const historyContext = iterationHistory.length > 0
      ? `\nITERATION HISTORY (what has been tried before):\n${iterationHistory.map(h =>
          `  Iteration #${h.iteration}: ${h.score}% ${h.passed ? '(PASSED)' : '(FAILED)'}`
        ).join('\n')}`
      : '';

    const approachGuidance = !isImprovement
      ? `\n⚠️ CRITICAL: The previous iteration scored ${evaluation.scores?.overall || 0}% which is WORSE than the best score of ${bestScore}% (iteration #${bestIteration}).
The previous approach did NOT work. You MUST try a fundamentally DIFFERENT strategy.
Do NOT repeat or slightly vary the same approach. Think about what went wrong and try something new.`
      : '';

    const prompt = `You are re-planning failed tasks for an autonomous goal execution system.
This is iteration #${currentIteration}. Best score so far: ${bestScore}% (iteration #${bestIteration}).

GOAL: ${goal.title}
DESCRIPTION: ${goal.description}

SUCCESS CRITERIA:
${JSON.stringify(goal.success_criteria, null, 2)}

CURRENT WORLD STATE (what has been accomplished so far):
${JSON.stringify(worldState, null, 2)}
${historyContext}

EVALUATION FEEDBACK:
Score: ${evaluation.scores?.overall || 0}%
Feedback: ${evaluation.feedback || 'No feedback available'}
${approachGuidance}

FAILED/LOW-SCORING TASKS:
${failedTasks
  .map((task) => {
    const taskEval = taskEvaluations.find((te) => te.taskId === task.id);
    const taskOutput = task.output ? (typeof task.output === 'string' ? JSON.parse(task.output) : task.output) : null;
    return `- Task: ${task.title}
  Description: ${task.description}
  Score: ${taskEval?.score || 0}%
  Feedback: ${taskEval?.feedback || 'No feedback'}
  Previous Output: ${taskOutput ? JSON.stringify(taskOutput.content || taskOutput, null, 2).substring(0, 500) : 'None'}
  Error: ${task.error || 'None'}`;
  })
  .join('\n\n')}

ALL TASKS (for context):
${tasks.map((t) => `- [${t.status}] ${t.title}`).join('\n')}

Respond with ONLY a valid JSON array of improved task objects:
[
  {
    "taskId": "existing-task-id-to-update",
    "title": "Updated task title (max 50 chars)",
    "description": "Improved, more specific description based on what went wrong"
  }
]

Rules:
- Keep the same task IDs — you are updating existing tasks, not creating new ones
- Make descriptions more specific based on what failed
- Incorporate feedback from the evaluation
- Build upon what was already accomplished (world state)
- If the previous approach didn't improve the score, try a fundamentally different strategy
- Return ONLY the JSON array`;

    try {
      // Re-planning a goal: high stake (goal_task) — account chain first,
      // routed picks as backups.
      const { complete } = await import('../ai/ModelRouter.js');
      const { text: result } = await complete({
        userId,
        origin: 'goal_task',
        requested: { provider, model },
        messages: [
          { role: 'system', content: 'You are a task re-planning assistant. Return valid JSON only.' },
          { role: 'user', content: prompt },
        ],
      });

      let cleanedResult = result;
      if (typeof result === 'string') {
        cleanedResult = result
          .replace(/<think>[\s\S]*?<\/think>/gi, '')
          .replace(/```json\s*/g, '')
          .replace(/```\s*/g, '')
          .trim();
      }

      const updatedTasks = JSON.parse(cleanedResult);
      if (!Array.isArray(updatedTasks)) throw new Error('Re-plan is not a JSON array');

      // Apply updates and reset tasks to pending. Only updates that name a
      // task under re-plan are applied, and only those are reported.
      const applied = [];
      for (const update of updatedTasks) {
        const existingTask = failedTasks.find((t) => t.id === update?.taskId);
        if (existingTask && !applied.some((entry) => entry.id === existingTask.id)) {
          applied.push(replanRecord(existingTask, update));
          // Reset to pending with updated description
          await TaskModel.updateStatus(update.taskId, 'pending', 0);
          // Update description if the model suggested one
          if (update.description) {
            await new Promise((resolve, reject) => {
              db.run(
                'UPDATE tasks SET title = ?, description = ?, updated_at = ? WHERE id = ?',
                [update.title || existingTask.title, update.description, new Date().toISOString(), update.taskId],
                (err) => (err ? reject(err) : resolve())
              );
            });
          }
        }
      }

      // A task under re-plan the model left out still gets another attempt,
      // unchanged; left failed, it would never run again.
      for (const task of failedTasks) {
        if (applied.some((entry) => entry.id === task.id)) continue;
        await TaskModel.updateStatus(task.id, 'pending', 0);
        applied.push(replanRecord(task));
      }

      console.log(`[AGI Loop] Re-planned ${applied.length} tasks for goal ${goalId} (${updatedTasks.length} proposed)`);
      return applied;
    } catch (error) {
      console.error(`[AGI Loop] Re-plan LLM failed, doing simple reset:`, error);

      // Fallback: just reset failed tasks to pending
      for (const task of failedTasks) {
        await TaskModel.updateStatus(task.id, 'pending', 0);
      }
      return failedTasks.map((t) => replanRecord(t));
    }
  }

  /**
   * Update world state with what's been accomplished so far.
   */
  static async _updateWorldState(goalId, iteration, evaluation) {
    const tasks = await TaskModel.findByGoalId(goalId);
    const existingState = await GoalModel.getWorldState(goalId);

    const worldState = {
      ...existingState,
      lastIteration: iteration,
      lastScore: evaluation.scores?.overall || 0,
      lastEvaluatedAt: new Date().toISOString(),
      completedTasks: tasks
        .filter((t) => t.status === 'completed')
        .map((t) => {
          let outputPreview = null;
          try {
            const parsed = t.output ? (typeof t.output === 'string' ? JSON.parse(t.output) : t.output) : null;
            if (parsed?.content) {
              outputPreview = typeof parsed.content === 'string' ? parsed.content.substring(0, 200) : JSON.stringify(parsed.content).substring(0, 200);
            }
          } catch { /* ignore parse errors */ }
          return { id: t.id, title: t.title, output: outputPreview };
        }),
      failedTasks: tasks
        .filter((t) => t.status === 'failed')
        .map((t) => ({ id: t.id, title: t.title, error: t.error })),
      pendingTasks: tasks.filter((t) => t.status === 'pending').map((t) => ({ id: t.id, title: t.title })),
      // Cap: a goal that re-runs on a schedule accumulates history forever;
      // only the recent window is useful context for replanning.
      iterationHistory: [
        ...(existingState.iterationHistory || []),
        {
          iteration,
          score: evaluation.scores?.overall || 0,
          passed: evaluation.passed,
          timestamp: new Date().toISOString(),
        },
      ].slice(-50),
    };

    await GoalModel.updateWorldState(goalId, worldState);
    return worldState;
  }

  /**
   * Record a graded, not-passed iteration: world state and task snapshot as
   * graded, before re-planning changes them. Returns the iteration row id, or
   * null when it could not be written. Recording never stops the loop, but a
   * failure is logged with its full error so it cannot go unnoticed again.
   */
  static async _recordIteration(goalId, iteration, evaluation, durationMs) {
    let worldState = {};
    try {
      worldState = await this._updateWorldState(goalId, iteration, evaluation);
    } catch (stateError) {
      console.error(`[AGI Loop] Failed to update world state for iteration ${iteration} of goal ${goalId}:`, stateError);
    }
    try {
      const id = await GoalIterationModel.create(
        goalId, iteration, evaluation.scores?.overall || 0, false,
        worldState, [], durationMs,
        await this._captureTaskSnapshot(goalId)
      );
      await GoalIterationModel.prune(goalId);
      return id ?? null;
    } catch (recordError) {
      console.error(`[AGI Loop] Failed to record iteration ${iteration} of goal ${goalId}:`, recordError);
      return null;
    }
  }

  /**
   * Capture the full state of a goal's tasks for iteration records.
   * Stored per-iteration in goal_iterations.task_snapshot; this is what
   * revert-to-iteration and resume-best restore from.
   */
  static async _captureTaskSnapshot(goalId) {
    const tasks = await TaskModel.findByGoalId(goalId);
    return tasks.map((t) => ({
      id: t.id,
      title: t.title,
      description: t.description,
      status: t.status,
      progress: t.progress || 0,
      output: t.output ?? null,
      error: t.error ?? null,
    }));
  }

  /**
   * Decide where a new autonomous run should start.
   *
   * A loop interrupted mid-run (backend restart, pause/stop) resumes from the
   * iteration after the last recorded one, seeded with the persisted best
   * score/snapshot. A loop whose previous run reached a terminal state
   * (completed, stuck, error, max_iterations) starts fresh — including
   * clearing best-tracking, because the monotone-improvement guarantee is
   * per-run: yesterday's outputs are stale context for today's scheduled run.
   */
  /** Iteration 1, no best-tracking carried over from an earlier run. */
  static async _freshRunState(goalId) {
    try {
      const worldState = await GoalModel.getWorldState(goalId);
      if (worldState?.best) {
        delete worldState.best;
        await GoalModel.updateWorldState(goalId, worldState);
      }
    } catch (error) {
      console.error(`[AGI Loop] Could not clear best-tracking for a fresh run of ${goalId}:`, error.message);
    }
    return { startIteration: 1, bestScore: 0, bestIteration: 0, bestTaskSnapshot: null };
  }

  static async _resolveResumeState(goalId, maxIterations) {
    const fresh = { startIteration: 1, bestScore: 0, bestIteration: 0, bestTaskSnapshot: null };
    try {
      const goal = await GoalModel.findOne(goalId);
      const interruptedStatuses = ['starting', 'executing', 'replanning', 'stopped', 'reverted'];
      const lastIteration = goal?.current_iteration || 0;
      const resumable = !!goal
        && interruptedStatuses.includes(goal.loop_status)
        && lastIteration >= 1
        && lastIteration < maxIterations;

      const worldState = await GoalModel.getWorldState(goalId);

      if (!resumable) {
        if (worldState.best) {
          delete worldState.best;
          await GoalModel.updateWorldState(goalId, worldState);
        }
        return fresh;
      }

      const best = worldState.best || {};
      let bestTaskSnapshot = null;
      if (best.iteration >= 1) {
        const bestRecord = await GoalIterationModel.findOne(goalId, best.iteration);
        bestTaskSnapshot = bestRecord?.task_snapshot?.length ? bestRecord.task_snapshot : null;
      }

      console.log(`[AGI Loop] Resuming goal ${goalId} from iteration ${lastIteration + 1} (best ${best.score || 0}% at iteration ${best.iteration || 0})`);
      return {
        startIteration: lastIteration + 1,
        bestScore: best.score || 0,
        bestIteration: best.iteration || 0,
        bestTaskSnapshot,
      };
    } catch (error) {
      console.error(`[AGI Loop] Resume-state resolution failed (starting fresh):`, error.message);
      return fresh;
    }
  }
}


/**
 * Goal work in a teamspace runs as the person who last created, edited or ran the goal there (runActor.js,
 * recorded by GoalService and ScopeApiMiddleware), however it starts: a click, a resume, or a schedule with
 * no request at all. Without this a teammate's goal ran its tools as the workspace, which acts for the owner.
 * Both methods take (goalId, userId, ...) and every goal run goes through one of them.
 */
{
  const goalRunners = databaseRepository(db);
  for (const name of ['executeGoalTasks', 'executeGoalAutonomous']) {
    const run = TaskOrchestrator[name];
    if (typeof run !== 'function') throw new Error('TaskOrchestrator.' + name + ' is missing');
    TaskOrchestrator[name] = function (goalId, userId, ...rest) {
      return asRecordedRunner(goalRunners, 'goals', goalId, userId, () => run.call(this, goalId, userId, ...rest));
    };
  }
}

registerRuntimeHook('goal.executeTaskViaAgentChat', (...args) => TaskOrchestrator.executeTaskViaAgentChat(...args));

export default TaskOrchestrator;
