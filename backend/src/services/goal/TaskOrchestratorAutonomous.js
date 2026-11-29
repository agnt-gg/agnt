import { taskFailureReason, goalEvaluationPasses, taskEvaluationRejection } from './taskOutcome.js';
import { summarizeRunOutput } from './runOutput.js';
import GoalModel from '../../models/GoalModel.js';
import TaskModel from '../../models/TaskModel.js';
import GoalIterationModel from '../../models/GoalIterationModel.js';
import { raceWithAbort, GoalCancelledError, isCancellationError } from '../../utils/abortUtils.js';
import GoalEvaluator from './GoalEvaluator.js';
import GoalProcessor from './GoalProcessor.js';
import { broadcastToUser, RealtimeEvents } from '../../utils/realtimeSync.js';
import { detached } from '../../utils/detached.js';
import db from '../../models/database/index.js';

export const taskOrchestratorAutonomousMethods = {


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
  async runScheduledGoal(goalId, userId, options = {}) {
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
  },


  /**
   * Record the plan of each task that has none yet, before this run can
   * re-plan it or prune the history the plan is read from. The plan is the
   * earliest definition on record: the first iteration snapshot (taken
   * before any re-plan), else the task as it stands. Never throws: without a
   * recorded plan, resetForNewRun keeps the task's current definition.
   */
  async _recordTaskPlans(goalId) {
    try {
      const recorded = await TaskModel.recordPlan(goalId, () => GoalIterationModel.earliestTaskSnapshot(goalId));
      if (recorded > 0) console.log(`[AGI Loop] Recorded the plan of ${recorded} task(s) of goal ${goalId}`);
    } catch (error) {
      console.error(`[AGI Loop] Could not record the task plans of goal ${goalId}:`, error);
    }
  },


  async executeGoalAutonomous(goalId, userId, { maxIterations = 50, provider = null, model = null, conversationId = null, freshRun = false } = {}) {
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
          detached('AGI Loop: insight/SkillForge analysis', () => this._triggerGoalCompletedInsight(goalId, userId, provider, model));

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
  },


  /**
   * Re-plan failed/low-scoring tasks using LLM analysis.
   * Resets failed tasks to pending with updated descriptions.
   */
  async _replanFailedTasks(goalId, evaluation, userId, provider = null, model = null, loopContext = {}) {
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
  },


  /**
   * Update world state with what's been accomplished so far.
   */
  async _updateWorldState(goalId, iteration, evaluation) {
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
  },


  /**
   * Record a graded, not-passed iteration: world state and task snapshot as
   * graded, before re-planning changes them. Returns the iteration row id, or
   * null when it could not be written. Recording never stops the loop, but a
   * failure is logged with its full error so it cannot go unnoticed again.
   */
  async _recordIteration(goalId, iteration, evaluation, durationMs) {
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
  },


  /**
   * Capture the full state of a goal's tasks for iteration records.
   * Stored per-iteration in goal_iterations.task_snapshot; this is what
   * revert-to-iteration and resume-best restore from.
   */
  async _captureTaskSnapshot(goalId) {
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
  },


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
  async _freshRunState(goalId) {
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
  },


  async _resolveResumeState(goalId, maxIterations) {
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
};
