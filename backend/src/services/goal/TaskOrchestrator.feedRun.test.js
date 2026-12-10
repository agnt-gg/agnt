// Three tasks on one goal, run through the real executor with a scripted
// model: two side by side, then one that follows them. What is checked is what
// each model call was actually sent.
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../models/database/index.js', () => ({ default: {} }));
vi.mock('../../models/GoalModel.js', () => ({ default: { getWorldState: vi.fn(async () => ({})), findOne: vi.fn(async () => ({ id: 'g-run', success_criteria: {} })) } }));
vi.mock('../../models/TaskModel.js', () => ({ default: { updateStatus: vi.fn(), assignAgent: vi.fn(), releaseClaim: vi.fn(async () => 1), findByGoalId: vi.fn() } }));
vi.mock('../../models/UserModel.js', () => ({ default: { getUserSettings: vi.fn(async () => ({ maxToolRounds: 6 })) } }));
vi.mock('../../models/GoalIterationModel.js', () => ({ default: {} }));
vi.mock('./AgentTaskMatcher.js', () => ({ default: { selectAgentForTask: vi.fn(async () => ({ id: 'exec', isBuiltIn: true, name: 'Task Executor' })) } }));
vi.mock('./GoalEvaluator.js', () => ({ default: { evaluateTask: vi.fn(async () => ({ score: 95, criteriaMet: { done: true }, feedback: 'Good.' })) } }));
vi.mock('./GoalProcessor.js', () => ({ default: {} }));
vi.mock('./SkillForgeOrchestrator.js', () => ({ default: {} }));
vi.mock('../evolution/InsightTriggers.js', () => ({ default: {} }));
vi.mock('../orchestrator/agentRuntime.js', () => ({ buildAgentRuntime: vi.fn() }));
vi.mock('../AutonomousMessageService.js', () => ({ default: {} }));
vi.mock('../../utils/realtimeSync.js', () => ({ broadcastToUser: vi.fn(), RealtimeEvents: {} }));
vi.mock('../ai/LlmService.js', () => ({ createLlmClient: vi.fn(async () => ({})) }));
vi.mock('../ai/kernel/llmAdapters.js', () => ({ createLlmAdapter: vi.fn() }));
vi.mock('../ai/kernel/contextManager.js', () => ({
  manageContext: vi.fn((messages) => ({ messages, managedTokens: 1 })),
  estimateToolTokens: vi.fn(() => 1),
}));
vi.mock('../execution/LedgerRecorder.js', () => ({ recordLlmCall: vi.fn(async () => {}) }));

import TaskOrchestrator from './TaskOrchestrator.js';
import TaskModel from '../../models/TaskModel.js';
import llmExecution from '../ai/LlmExecutionService.js';
import { createLlmAdapter } from '../ai/kernel/llmAdapters.js';
import { buildAgentRuntime } from '../orchestrator/agentRuntime.js';
import { getPort, registerPort } from '../../utils/runtimePorts.js';
import { goalBoard } from './feed/GoalBoard.js';
import { BOARD_UPDATE_HEADER } from './feed/TaskFeed.js';

const USER = 'u';
const GOAL = 'g-run';
const SCOUT_NOTE = 'The invoice API base path is /v2/invoices; /v1 answers 410 Gone.';
const SCOUT_RESULT = 'Mapped the invoice API: base path /v2/invoices, bearer-token auth, cursor pagination.';
const BUILDER_RESULT = 'Built the invoice client against /v2/invoices in client/invoices.js.';

const schema = (name) => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } });
const call = (name, args = {}) => ({ id: `${name}-call`, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const useTools = (...toolCalls) => ({ responseMessage: { role: 'assistant', content: null, tool_calls: toolCalls }, toolCalls });
const answer = (content) => ({ responseMessage: { role: 'assistant', content }, toolCalls: [] });

const TITLES = { scout: 'Map the invoice API', builder: 'Build the invoice client', writer: 'Write the client docs' };
let tasks;
let requests;
let scripts;
let scoutPosted;

/** Which task a model call belongs to: only its own opening message says "Title: <its title>". */
function taskOf(messages) {
  const text = JSON.stringify(messages);
  return Object.keys(TITLES).find((name) => text.includes(`Title: ${TITLES[name]}`));
}
const textOf = (name, callIndex) => JSON.stringify(requests[name][callIndex].messages);
const runTask = (name, previousOutputs = null) => TaskOrchestrator.executeTask(tasks.find((task) => task.title === TITLES[name]), USER, previousOutputs, 'openai', 'm');

beforeEach(() => {
  vi.clearAllMocks();
  goalBoard.close(USER, GOAL);
  llmExecution.cacheEnabled = false;
  llmExecution.cache.clear();
  vi.spyOn(TaskOrchestrator, '_holdClaim').mockReturnValue(() => {});
  vi.spyOn(TaskOrchestrator, 'storeTaskResults').mockResolvedValue();
  vi.spyOn(TaskOrchestrator, '_providerChainFor').mockResolvedValue(null);

  tasks = [
    { id: 't-scout', goal_id: GOAL, title: TITLES.scout, description: 'Find the endpoints and how they authenticate.', order_index: 0, status: 'pending', dependencies: [] },
    { id: 't-builder', goal_id: GOAL, title: TITLES.builder, description: 'Write a client that lists and fetches invoices.', order_index: 0, status: 'pending', dependencies: [] },
    { id: 't-writer', goal_id: GOAL, title: TITLES.writer, description: 'Document the invoice client and the API it calls.', order_index: 1, status: 'pending', dependencies: [] },
  ];
  TaskModel.findByGoalId.mockImplementation(async () => tasks.map((task) => ({ ...task })));
  TaskModel.updateStatus.mockImplementation(async (id, status, _progress, _startedAt, _completedAt, _input, output) => {
    const task = tasks.find((candidate) => candidate.id === id);
    task.status = status;
    if (output) task.output = JSON.stringify(output);
    return 1;
  });
  buildAgentRuntime.mockResolvedValue({ systemPrompt: 'You are a task executor.', toolSchemas: [schema('wait_for_scout')], context: {} });

  let announceScoutPost;
  scoutPosted = new Promise((resolve) => { announceScoutPost = resolve; });
  registerPort('orchestrator.tools', {
    getAvailableToolSchemas: async () => [],
    executeTool: async (name, args, _authToken, context) => {
      if (name === 'wait_for_scout') { await scoutPosted; return JSON.stringify({ success: true }); }
      const result = getPort('goal.boardTools').execute(name, args, context);
      if (name === 'goal_board_post') announceScoutPost();
      return JSON.stringify(result);
    },
  });

  requests = { scout: [], builder: [], writer: [] };
  scripts = {
    scout: [useTools(call('goal_board_post', { text: SCOUT_NOTE, for_task: TITLES.builder })), answer(SCOUT_RESULT)],
    builder: [useTools(call('wait_for_scout')), answer(BUILDER_RESULT)],
    writer: [answer('Docs written in docs/invoices.md.')],
  };
  const run = vi.fn(async (messages, schemas) => {
    const name = taskOf(messages);
    requests[name].push({ messages: structuredClone(messages), tools: schemas.map((tool) => tool.function.name) });
    return scripts[name].shift();
  });
  createLlmAdapter.mockResolvedValue({ call: run, callStream: run, formatToolResults: (results) => results });
});

describe('tasks working side by side', () => {
  it('one learns what the other found while both are still working', async () => {
    await Promise.all([runTask('scout'), runTask('builder')]);

    expect(textOf('builder', 0)).toContain('GOAL BOARD:');
    expect(textOf('builder', 0)).not.toContain('/v2/invoices');
    expect(textOf('builder', 1)).toContain(BOARD_UPDATE_HEADER);
    expect(textOf('builder', 1)).toContain(SCOUT_NOTE);
    expect(textOf('builder', 1)).toContain('(addressed to you)');
    expect(requests.builder[1].messages.at(-1)).toMatchObject({ role: 'user' });
    expect(requests.builder).toHaveLength(2);
  });

  it('the one that posted is not sent its own post back', async () => {
    await Promise.all([runTask('scout'), runTask('builder')]);
    expect(textOf('scout', 1)).not.toContain(BOARD_UPDATE_HEADER);
    expect(JSON.parse(requests.scout[1].messages.at(-1).content)).toMatchObject({ success: true, post_id: 'p1', delivered_to: TITLES.builder });
  });

  it('both are offered the board tools next to their own', async () => {
    await Promise.all([runTask('scout'), runTask('builder')]);
    for (const name of ['scout', 'builder']) expect(requests[name][0].tools).toEqual(['wait_for_scout', 'goal_board_post', 'goal_board_read']);
  });

  it('both finish, and their results and the note are on the board', async () => {
    await Promise.all([runTask('scout'), runTask('builder')]);
    expect(tasks.filter((task) => task.status === 'completed').map((task) => task.title)).toEqual([TITLES.scout, TITLES.builder]);
    const posts = goalBoard.posts(USER, GOAL);
    expect(posts.map((post) => [post.kind, post.authorTitle])).toEqual(expect.arrayContaining([
      ['finding', TITLES.scout], ['result', TITLES.scout], ['result', TITLES.builder],
    ]));
    expect(posts).toHaveLength(3);
  });
});

describe('the task that follows them', () => {
  it('starts from both results, and not from a raw dump of the step before', async () => {
    await Promise.all([runTask('scout'), runTask('builder')]);
    const rawHandOff = { parallelResults: [{ taskTitle: TITLES.scout, content: SCOUT_RESULT, toolExecutions: [{ name: 'goal_board_post', response: 'RAW_TOOL_OUTPUT' }] }], summary: 'x' };
    await runTask('writer', rawHandOff);

    const opening = textOf('writer', 0);
    expect(opening).toContain(`Result of \\"${TITLES.scout}\\"`);
    expect(opening).toContain(`Result of \\"${TITLES.builder}\\"`);
    expect(opening).toContain(SCOUT_RESULT);
    expect(opening).toContain(BUILDER_RESULT);
    expect(opening).not.toContain('PREVIOUS TASK DATA');
    expect(opening).not.toContain('RAW_TOOL_OUTPUT');
    expect(tasks.every((task) => task.status === 'completed')).toBe(true);
  });

  it('starts from the same results after the board is lost, from the tasks\' stored outputs', async () => {
    await Promise.all([runTask('scout'), runTask('builder')]);
    goalBoard.close(USER, GOAL);
    await runTask('writer');
    expect(textOf('writer', 0)).toContain(SCOUT_RESULT);
    expect(textOf('writer', 0)).toContain(BUILDER_RESULT);
    expect(textOf('writer', 0)).not.toContain(SCOUT_NOTE);
  });
});
