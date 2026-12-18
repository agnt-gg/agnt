import { taskFailureReason, goalEvaluationPasses, taskEvaluationRejection } from './taskOutcome.js';
import { registerPort, registerDefaultPort } from '../../utils/runtimePorts.js';
import { parseNeedsInput } from './taskReview.js';
import GoalModel from '../../models/GoalModel.js';
import { databaseRepository } from '../authorization/ScopeRepository.js';
import { asRecordedRunner } from '../authorization/ResourceCreators.js';
import TaskModel from '../../models/TaskModel.js';
import AgentTaskMatcher from './AgentTaskMatcher.js';
import LlmExecutionService from '../ai/LlmExecutionService.js';
import { raceWithAbort, GoalCancelledError, isCancellationError } from '../../utils/abortUtils.js';
import { buildAgentRuntime } from '../orchestrator/agentRuntime.js';
import GoalEvaluator from './GoalEvaluator.js';
import { broadcastToUser, RealtimeEvents } from '../../utils/realtimeSync.js';
import { getNodeId } from '../security/nodeIdentity.js';
import { checkSpendAdmission } from '../execution/spendAdmission.js';
import db from '../../models/database/index.js';
import path from 'path';
import { taskOrchestratorAutonomousMethods } from './TaskOrchestratorAutonomous.js';
import { taskOrchestratorLifecycleMethods } from './TaskOrchestratorLifecycle.js';
import { TaskFeed, goalFeedEnabled } from './feed/TaskFeed.js';
import { getGoalBoardToolSchemas } from './feed/goalBoardTools.js';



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

  static runningGoals = new Map();
 // Track active goals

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
      const { feed, taskMessage } = await this._briefTask(task, userId, previousTaskOutputs, reviewerFeedback);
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
      const { result, review } = await this._workTask(task, agent, taskMessage, userId, provider, model, signal, ledgerCtx, feed);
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
      this._boardStep('result', task.id, () => feed?.publishResult(taskOutputs));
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


  /**
   * Open the goal board's feed for a task that is about to start. Null when
   * the feed is off, the goal has no other task, or the board cannot be read:
   * the task then gets the previous step's output, as it did before the board.
   * @returns {Promise<{feed: TaskFeed, briefing: string, coversUpstream: boolean}|null>}
   */
  static async _openTaskFeed(task, userId) {
    if (!goalFeedEnabled()) return null;
    try {
      const feed = TaskFeed.open({ userId, task, goalTasks: await TaskModel.findByGoalId(task.goal_id) });
      if (!feed) return null;
      return { feed, briefing: feed.briefing(), coversUpstream: feed.hasUpstreamResults() };
    } catch (error) {
      console.warn(`[TaskOrchestrator] Goal board unavailable for task ${task.id}; using the previous step's output instead: ${error.message}`);
      return null;
    }
  }

  /**
   * The task's opening message, and its feed when it has one. The task is
   * briefed from the goal's board (feed/TaskFeed.js); the previous step's raw
   * output is passed only when the board has nothing from that step, so a task
   * never starts knowing less than it used to.
   */
  static async _briefTask(task, userId, previousTaskOutputs, reviewerFeedback) {
    const board = await this._openTaskFeed(task, userId);
    if (!board) return { feed: null, taskMessage: this.prepareTaskMessage(task, previousTaskOutputs, reviewerFeedback) };
    const handOff = board.coversUpstream ? null : previousTaskOutputs;
    return { feed: board.feed, taskMessage: this.prepareTaskMessage(task, handOff, reviewerFeedback, board.briefing) };
  }

  /**
   * What a feed adds to a task's execution: the board's two tools, the task
   * named on the tool context as their caller, and board updates between tool
   * rounds. Without a feed, the execution is unchanged.
   */
  static _boardExecution(feed, availableTools, runtimeContext) {
    if (!feed) return { toolSchemas: availableTools, context: {}, hooks: {} };
    const boardTools = getGoalBoardToolSchemas();
    const ceiling = runtimeContext?._toolCeiling;
    return {
      toolSchemas: [...availableTools, ...boardTools],
      context: {
        goalTask: feed.identity,
        ...(ceiling instanceof Set ? { _toolCeiling: new Set([...ceiling, ...boardTools.map((schema) => schema.function.name)]) } : {}),
      },
      hooks: { betweenRounds: (round) => this._boardStep('update', feed.taskId, () => feed.roundUpdate(round)) },
    };
  }

  /** The board helps a task; when a board step fails the task carries on without it and the log says so. */
  static _boardStep(what, taskId, step) {
    try {
      return step();
    } catch (error) {
      console.warn(`[TaskOrchestrator] Goal board ${what} skipped for task ${taskId}: ${error.message}`);
      return null;
    }
  }

  static prepareTaskMessage(task, previousTaskOutputs, reviewerFeedback = [], boardBriefing = null) {
    let message = `TASK ASSIGNMENT:
Title: ${task.title}
Description: ${task.description}

OBJECTIVE: Complete this task using your assigned tools. Provide clear, actionable results.`;

    if (Array.isArray(reviewerFeedback) && reviewerFeedback.length) {
      message += `

REVIEWER FEEDBACK (a person reviewed earlier work on this goal; address every point that applies to this task):
${reviewerFeedback.map((entry) => `- ${entry.text}`).join('\n')}`;
    }

    if (boardBriefing) {
      message += `

${boardBriefing}`;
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
  static async _workTask(task, agent, taskMessage, userId, provider, model, signal, ledgerCtx, feed = null) {
    const allToolExecutions = [];
    let conversation = null;
    let nextMessage = taskMessage;
    let result = null;
    let review = { rejected: true, code: 'NOT_RUN', feedback: 'The task did not run.' };
    const taskConversationId = task?.id ? `goal-task:${task.id}` : null;
    for (let turn = 1; turn <= TASK_WORK_TURNS; turn++) {
      result = await this.executeTaskViaAgentChat(agent, nextMessage, userId, provider, model, signal, ledgerCtx, { priorMessages: conversation, conversationId: taskConversationId, ...(feed ? { feed } : {}) });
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


  static async executeTaskViaAgentChat(agent, taskMessage, userId, reqProvider = null, reqModel = null, signal = null, ledgerCtx = null, { priorMessages = null, feed = null, conversationId = null } = {}) {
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
      const board = this._boardExecution(feed, availableTools, runtimeContext);

      // Execute with tools using LlmExecutionService
      // CRITICAL FIX: Pass userId in context so tools can access OAuth tokens
      const result = await LlmExecutionService.executeWithTools({
        provider,
        model,
        providerChain,
        userId,
        messages,
        toolSchemas: board.toolSchemas,
        systemPrompt,
        context: {
          // Preserve the resolved tool ceiling and discovery/prompt state from
          // the same runtime that built availableTools. Identity below is
          // supplied by this trusted caller, not by the task message.
          ...runtimeContext,
          ...board.context,
          userId, // CRITICAL: Add userId to context for tool authentication
          agentId: agent.id,
          agentName: agent.name,
          ...(conversationId ? { conversationId } : {}),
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
        ...board.hooks,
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
}

Object.assign(TaskOrchestrator, taskOrchestratorLifecycleMethods, taskOrchestratorAutonomousMethods);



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

registerPort('goal.executeTaskViaAgentChat', (...args) => TaskOrchestrator.executeTaskViaAgentChat(...args));
registerDefaultPort('goal.runScheduledGoal', (...args) => TaskOrchestrator.runScheduledGoal(...args));

export default TaskOrchestrator;
