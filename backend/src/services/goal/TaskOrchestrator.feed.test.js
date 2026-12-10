// A goal task is briefed from the goal's board and keeps hearing from it while
// it works. The feed and the board are real here; the model call is not.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../models/database/index.js', () => ({ default: {} }));
vi.mock('../../models/GoalModel.js', () => ({ default: { getWorldState: vi.fn(), findOne: vi.fn() } }));
vi.mock('../../models/TaskModel.js', () => ({ default: { updateStatus: vi.fn(async () => 1), assignAgent: vi.fn(), releaseClaim: vi.fn(async () => 1), findByGoalId: vi.fn() } }));
vi.mock('../../models/UserModel.js', () => ({ default: { getUserSettings: vi.fn(async () => ({})) } }));
vi.mock('../../models/GoalIterationModel.js', () => ({ default: {} }));
vi.mock('./AgentTaskMatcher.js', () => ({ default: { selectAgentForTask: vi.fn() } }));
vi.mock('./GoalEvaluator.js', () => ({ default: { evaluateTask: vi.fn() } }));
vi.mock('./GoalProcessor.js', () => ({ default: {} }));
vi.mock('./SkillForgeOrchestrator.js', () => ({ default: {} }));
vi.mock('../evolution/InsightTriggers.js', () => ({ default: {} }));
vi.mock('../ai/LlmExecutionService.js', () => ({ default: { executeWithTools: vi.fn() } }));
vi.mock('../orchestrator/agentRuntime.js', () => ({ buildAgentRuntime: vi.fn() }));
vi.mock('../AutonomousMessageService.js', () => ({ default: {} }));
vi.mock('../../utils/realtimeSync.js', () => ({ broadcastToUser: vi.fn(), RealtimeEvents: {} }));

import TaskOrchestrator from './TaskOrchestrator.js';
import GoalModel from '../../models/GoalModel.js';
import TaskModel from '../../models/TaskModel.js';
import AgentTaskMatcher from './AgentTaskMatcher.js';
import GoalEvaluator from './GoalEvaluator.js';
import LlmExecutionService from '../ai/LlmExecutionService.js';
import { buildAgentRuntime } from '../orchestrator/agentRuntime.js';
import { goalBoard } from './feed/GoalBoard.js';
import { TaskFeed, BOARD_UPDATE_HEADER } from './feed/TaskFeed.js';

const USER = 'u';
const GOAL = 'g-feed';
const RESEARCH = 'Invoice PDF export: line items come from billing/totals.js and totals are rounded half up.';
const pass = { score: 92, criteriaMet: { done: true }, feedback: 'Good.' };
const fail = { score: 40, criteriaMet: { done: false }, feedback: 'Totals are missing.' };

const research = { id: 'r', goal_id: GOAL, title: 'Research invoice rendering', description: '', order_index: 0, status: 'completed', dependencies: [],
  output: JSON.stringify({ content: RESEARCH, files: ['notes/invoice.md'], toolExecutions: [{ name: 'web_search', response: 'RAW_TOOL_OUTPUT' }], timestamp: 't0' }) };
const build = { id: 'b', goal_id: GOAL, title: 'Build the invoice PDF export', description: 'Render each invoice as a PDF with line items and totals.', order_index: 1, status: 'pending', dependencies: [] };
const notes = { id: 'n', goal_id: GOAL, title: 'Write the release notes', description: 'Describe the release.', order_index: 1, status: 'pending', dependencies: [] };
const previousOutputs = { content: RESEARCH, toolExecutions: [{ name: 'web_search', response: 'RAW_TOOL_OUTPUT' }] };

const configOf = (callIndex = 0) => LlmExecutionService.executeWithTools.mock.calls[callIndex][0];
const openingMessage = (callIndex = 0) => configOf(callIndex).messages.at(-1).content;
const toolNames = (callIndex = 0) => configOf(callIndex).toolSchemas.map((schema) => schema.function.name);
const run = (task = build, outputs = previousOutputs) => TaskOrchestrator.executeTask(task, USER, outputs, 'openai', 'm');

beforeEach(() => {
  vi.clearAllMocks();
  goalBoard.close(USER, GOAL);
  vi.spyOn(TaskOrchestrator, '_holdClaim').mockReturnValue(() => {});
  vi.spyOn(TaskOrchestrator, 'storeTaskResults').mockResolvedValue();
  vi.spyOn(TaskOrchestrator, '_providerChainFor').mockResolvedValue(null);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  AgentTaskMatcher.selectAgentForTask.mockResolvedValue({ id: 'exec', isBuiltIn: true, name: 'Task Executor' });
  GoalModel.getWorldState.mockResolvedValue({});
  GoalModel.findOne.mockResolvedValue({ id: GOAL, success_criteria: {} });
  GoalEvaluator.evaluateTask.mockResolvedValue(pass);
  TaskModel.findByGoalId.mockResolvedValue([research, build, notes]);
  buildAgentRuntime.mockResolvedValue({ systemPrompt: 'Prompt', toolSchemas: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: {} } } }], context: {} });
  LlmExecutionService.executeWithTools.mockResolvedValue({ content: 'The export is built in export/pdf.js.', toolExecutions: [], messages: [{ role: 'assistant', content: 'The export is built in export/pdf.js.' }] });
});

afterEach(() => {
  delete process.env.AGNT_GOAL_FEED;
  vi.restoreAllMocks();
});

describe('a task on a goal with other tasks', () => {
  it('is briefed from the board instead of the previous step\'s raw output', async () => {
    await run();
    const message = openingMessage();
    expect(message).toContain('GOAL BOARD:');
    expect(message).toContain(RESEARCH);
    expect(message).toContain('Files: notes/invoice.md');
    expect(message).toContain('"Write the release notes" (pending)');
    expect(message).not.toContain('PREVIOUS TASK DATA');
    expect(message).not.toContain('RAW_TOOL_OUTPUT');
    expect(message.endsWith('Begin working on this task now.')).toBe(true);
  });

  it('gets the board tools on top of its own, and is named as their caller', async () => {
    await run();
    expect(toolNames()).toEqual(['read_file', 'goal_board_post', 'goal_board_read']);
    expect(configOf().context.goalTask).toMatchObject({ goalId: GOAL, taskId: 'b', taskTitle: 'Build the invoice PDF export' });
    expect(configOf().context.goalTask.otherTasks.map((task) => task.id)).toEqual(['r', 'n']);
    expect(configOf().context).toMatchObject({ userId: USER, agentId: 'exec' });
  });

  it('adds the board tools to a copy of the agent\'s tool ceiling', async () => {
    const ceiling = new Set(['read_file']);
    buildAgentRuntime.mockResolvedValue({ systemPrompt: 'Prompt', toolSchemas: [], context: { _toolCeiling: ceiling } });
    await run();
    expect([...configOf().context._toolCeiling]).toEqual(['read_file', 'goal_board_post', 'goal_board_read']);
    expect([...ceiling]).toEqual(['read_file']);
  });

  it('leaves an agent with no tool ceiling without one', async () => {
    buildAgentRuntime.mockResolvedValue({ systemPrompt: 'Prompt', toolSchemas: [], context: { _toolCeiling: null } });
    await run();
    expect(configOf().context._toolCeiling).toBeNull();
  });

  it('hears a post addressed to it between tool rounds, and nothing when the board is quiet', async () => {
    LlmExecutionService.executeWithTools.mockImplementation(async (config) => {
      expect(config.betweenRounds({ round: 1, toolCalls: [] })).toBeNull();
      goalBoard.addFinding({ userId: USER, goalId: GOAL, taskId: 'n', taskTitle: 'Write the release notes', text: 'The PDF must be A4, not Letter.', forTaskIds: ['b'] });
      const update = config.betweenRounds({ round: 2, toolCalls: [] });
      expect(update.startsWith(BOARD_UPDATE_HEADER)).toBe(true);
      expect(update).toContain('The PDF must be A4, not Letter.');
      return { content: 'Built for A4.', toolExecutions: [], messages: [] };
    });
    await run();
    expect(LlmExecutionService.executeWithTools).toHaveBeenCalledTimes(1);
  });

  it('puts its result on the board for the tasks that follow', async () => {
    await run();
    const result = goalBoard.posts(USER, GOAL).find((post) => post.authorTaskId === 'b');
    expect(result).toMatchObject({ kind: 'result', authorTitle: 'Build the invoice PDF export', text: 'The export is built in export/pdf.js.' });
  });

  it('keeps its feed when review sends it back to fix its work', async () => {
    GoalEvaluator.evaluateTask.mockResolvedValueOnce(fail).mockResolvedValueOnce(pass);
    await run();
    expect(LlmExecutionService.executeWithTools).toHaveBeenCalledTimes(2);
    expect(openingMessage(1)).toContain('Totals are missing.');
    expect(openingMessage(1)).not.toContain('GOAL BOARD:');
    expect(toolNames(1)).toContain('goal_board_post');
    // One feed serves both turns: what the second turn's hook delivers, the first turn's hook does not deliver again.
    goalBoard.addFinding({ userId: USER, goalId: GOAL, taskId: 'n', taskTitle: 'Write the release notes', text: 'Totals belong on the last page.', forTaskIds: ['b'] });
    expect(configOf(1).betweenRounds({ round: 1, toolCalls: [] })).toContain('Totals belong on the last page.');
    expect(configOf(0).betweenRounds({ round: 2, toolCalls: [] })).toBeNull();
  });

  it('leaves no result on the board when its work does not pass review', async () => {
    GoalEvaluator.evaluateTask.mockResolvedValue(fail);
    await expect(run()).rejects.toMatchObject({ code: 'TASK_REVIEW_FAILED' });
    expect(goalBoard.posts(USER, GOAL).some((post) => post.authorTaskId === 'b')).toBe(false);
  });

  it('carries on when a board update fails mid-task', async () => {
    vi.spyOn(TaskFeed.prototype, 'roundUpdate').mockImplementation(() => { throw new Error('board broke'); });
    LlmExecutionService.executeWithTools.mockImplementation(async (config) => {
      expect(config.betweenRounds({ round: 1, toolCalls: [] })).toBeNull();
      return { content: 'Built anyway.', toolExecutions: [], messages: [] };
    });
    await run();
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('Goal board update skipped for task b: board broke'));
    expect(TaskModel.updateStatus.mock.calls.map((call) => call[1])).toContain('completed');
  });
});

describe('when the board cannot cover the hand-off', () => {
  const expectPreviousStepHandOff = () => {
    expect(openingMessage()).toContain('PREVIOUS TASK DATA');
    expect(openingMessage()).toContain('RAW_TOOL_OUTPUT');
  };
  const expectNoBoard = () => {
    expect(openingMessage()).not.toContain('GOAL BOARD:');
    expect(toolNames()).toEqual(['read_file']);
    expect(configOf().betweenRounds).toBeUndefined();
    expect(configOf().context.goalTask).toBeUndefined();
  };

  it('uses the previous step\'s output when the feed is switched off', async () => {
    process.env.AGNT_GOAL_FEED = '0';
    await run();
    expectPreviousStepHandOff();
    expectNoBoard();
    expect(TaskModel.findByGoalId).not.toHaveBeenCalled();
    expect(goalBoard.posts(USER, GOAL)).toEqual([]);
  });

  it('changes nothing for a goal with a single task', async () => {
    TaskModel.findByGoalId.mockResolvedValue([build]);
    await run(build, null);
    expectNoBoard();
    expect(openingMessage()).not.toContain('PREVIOUS TASK DATA');
  });

  it('uses the previous step\'s output, and says why, when the goal\'s tasks cannot be read', async () => {
    TaskModel.findByGoalId.mockRejectedValue(new Error('database is locked'));
    await run();
    expectPreviousStepHandOff();
    expectNoBoard();
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('Goal board unavailable for task b'));
    expect(TaskModel.updateStatus.mock.calls.map((call) => call[1])).toContain('completed');
  });

  it('passes both when the step before left nothing on the board', async () => {
    TaskModel.findByGoalId.mockResolvedValue([{ ...research, output: JSON.stringify({ content: '', toolExecutions: [{ name: 'web_search', response: 'RAW_TOOL_OUTPUT' }] }) }, build, notes]);
    await run();
    expect(openingMessage()).toContain('GOAL BOARD:');
    expectPreviousStepHandOff();
    expect(toolNames()).toContain('goal_board_read');
  });
});

describe('callers that have no feed', () => {
  it('run a task exactly as before', async () => {
    await TaskOrchestrator.executeTaskViaAgentChat({ id: 'a', name: 'A' }, 'Do it', USER, 'openai', 'm');
    expect(toolNames()).toEqual(['read_file']);
    expect(configOf().betweenRounds).toBeUndefined();
    expect(configOf().context.goalTask).toBeUndefined();
    expect(TaskOrchestrator.prepareTaskMessage(build, { content: 'x' })).toContain('PREVIOUS TASK DATA');
    expect(TaskOrchestrator.prepareTaskMessage(build, null)).not.toContain('GOAL BOARD');
  });
});
