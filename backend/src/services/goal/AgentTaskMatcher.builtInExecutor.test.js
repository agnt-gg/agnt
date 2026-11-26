/**
 * The built-in task executor runs a goal task the way the chat runs a turn:
 * open tool access (discover_tools reaches every installed tool) with its kit
 * and the tools its task names always present. It used to carry a fixed list
 * of fourteen tools, so a task planned around a plugin (X, Gmail, ...) ran on
 * an agent that could not call it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../models/AgentModel.js', () => ({ default: { findAllByUserId: vi.fn() } }));
vi.mock('../../models/UserModel.js', () => ({ default: { getUserSettings: vi.fn(async () => ({ selectedProvider: 'openai', selectedModel: 'fixture-model' })) } }));
vi.mock('../orchestrator/tools.js', () => ({ getAvailableToolSchemas: vi.fn() }));

import AgentTaskMatcher, { BUILT_IN_EXECUTOR_KIT } from './AgentTaskMatcher.js';
import AgentModel from '../../models/AgentModel.js';
import { getAvailableToolSchemas } from '../orchestrator/tools.js';

const schema = (name) => ({ type: 'function', function: { name } });
const task = (required) => ({ id: 't1', title: 'Fetch bookmarks', description: '', required_tools: required });

beforeEach(() => {
  vi.clearAllMocks();
  AgentModel.findAllByUserId.mockResolvedValue([]);
  getAvailableToolSchemas.mockResolvedValue([...BUILT_IN_EXECUTOR_KIT, 'discover_tools', 'twitter_api', 'gmail_api'].map(schema));
});

describe('built-in task executor', () => {
  it('runs in open mode with its full kit', async () => {
    const executor = await AgentTaskMatcher.getBuiltInTaskExecutor('u1');
    expect(executor).toMatchObject({ id: 'built-in-task-executor', isBuiltIn: true, toolAccessMode: 'open', provider: 'openai', model: 'fixture-model' });
    expect(executor.assignedTools).toEqual([...BUILT_IN_EXECUTOR_KIT]);
  });

  it('carries the registered tools its task names, in planner or runtime spelling', async () => {
    const executor = await AgentTaskMatcher.getBuiltInTaskExecutor('u1', task(['twitter-api', 'gmail_api', 'web_search']));
    expect(executor.assignedTools).toEqual([...BUILT_IN_EXECUTOR_KIT, 'twitter_api', 'gmail_api']);
  });

  it('drops planned names the registry does not know, so the task still starts', async () => {
    const executor = await AgentTaskMatcher.getBuiltInTaskExecutor('u1', task(['execute_javascript', 'no-such-tool', 'twitter_api']));
    expect(executor.assignedTools).toEqual([...BUILT_IN_EXECUTOR_KIT, 'twitter_api']);
  });

  it('reads required_tools stored as JSON text, and ignores unreadable text', async () => {
    expect((await AgentTaskMatcher.getBuiltInTaskExecutor('u1', task('["twitter-api"]'))).assignedTools).toContain('twitter_api');
    expect((await AgentTaskMatcher.getBuiltInTaskExecutor('u1', task('not json'))).assignedTools).toEqual([...BUILT_IN_EXECUTOR_KIT]);
  });

  it('keeps its kit when the registry cannot be read', async () => {
    getAvailableToolSchemas.mockRejectedValue(new Error('registry down'));
    const executor = await AgentTaskMatcher.getBuiltInTaskExecutor('u1', task(['twitter_api']));
    expect(executor.assignedTools).toEqual([...BUILT_IN_EXECUTOR_KIT]);
  });

  it('is what a task gets when no saved agent carries its tools', async () => {
    AgentModel.findAllByUserId.mockResolvedValue([{ id: 'a1', name: 'Writer', assignedTools: ['web_search'] }]);
    const selected = await AgentTaskMatcher.selectAgentForTask(task(['twitter-api']), 'u1');
    expect(selected).toMatchObject({ id: 'built-in-task-executor', toolAccessMode: 'open' });
    expect(selected.assignedTools).toContain('twitter_api');
  });

  it('still prefers a saved agent that carries every planned tool', async () => {
    const social = { id: 'a2', name: 'Social', assignedTools: ['twitter_api', 'web_search'], status: 'active' };
    AgentModel.findAllByUserId.mockResolvedValue([social]);
    expect(await AgentTaskMatcher.selectAgentForTask(task(['twitter-api']), 'u1')).toBe(social);
  });
});
