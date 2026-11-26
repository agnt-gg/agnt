import { it, expect, vi, beforeEach } from 'vitest';
vi.mock('../../models/GoalModel.js', () => ({ default: { create: vi.fn(async () => 'goal-1'), findOne: vi.fn() } }));
vi.mock('../../models/TaskModel.js', () => ({ default: { create: vi.fn(async () => 'task-1'), findByGoalId: vi.fn(async () => []) } }));
vi.mock('../ai/ModelRouter.js', () => ({ complete: vi.fn() }));
vi.mock('../../plugins/PluginManager.js', () => ({ default: { getAllPluginSchemas: vi.fn() } }));
vi.mock('../../plugins/PluginAccountStore.js', () => ({ default: { filter: vi.fn(async (rows) => rows) } }));
import Processor from './GoalProcessor.js';
import PluginManager from '../../plugins/PluginManager.js';
import PluginAccounts from '../../plugins/PluginAccountStore.js';
import { complete } from '../ai/ModelRouter.js';

// The planner only knew the static workflow library, so a plan could never name
// an installed plugin's tool and the task was matched to an agent without it.
const served = (text) => ({ text, provider: 'openai', model: 'gpt-fixture', attempts: [] });
const plan = (requiredTools) => JSON.stringify({ title: 'Bookmarks', taskBreakdown: [{ title: 'Fetch', description: 'd', requiredTools }] });
beforeEach(() => {
  vi.clearAllMocks();
  PluginManager.getAllPluginSchemas.mockReturnValue([{ type: 'twitter-api', _plugin: 'twitter-plugin' }, { type: 'gmail-api', _plugin: 'gmail-plugin' }]);
  PluginAccounts.filter.mockImplementation(async (rows) => rows);
});

it('Given an installed plugin Then the planner is offered its tool and a plan naming it keeps it', async () => {
  complete.mockResolvedValue(served(plan(['twitter_api', 'send_email', 'no-such-tool'])));
  const result = await Processor.processGoal('Brief my X bookmarks', 'user-a', 'openai', 'gpt-fixture');
  const prompt = complete.mock.calls[0][0].messages.find((m) => m.role === 'user').content;
  expect(prompt).toMatch(/AVAILABLE TOOL TYPES: .*\btwitter_api\b/);
  expect(prompt).toMatch(/\bgmail_api\b/);
  expect(result.tasks[0].required_tools).toEqual(['twitter_api', 'send_email']);
});

it('Given plugins this user may not use Then they are not offered', async () => {
  PluginAccounts.filter.mockImplementation(async (rows) => rows.filter((row) => row._plugin !== 'gmail-plugin'));
  complete.mockResolvedValue(served(plan(['gmail_api', 'twitter_api'])));
  const result = await Processor.processGoal('Mail and post', 'user-a', 'openai', 'gpt-fixture');
  expect(PluginAccounts.filter).toHaveBeenCalledWith(expect.any(Array), 'user-a', expect.any(Function));
  expect(result.tasks[0].required_tools).toEqual(['twitter_api']);
});

it('Given the plugin registry fails Then planning still works from the static library', async () => {
  PluginManager.getAllPluginSchemas.mockImplementation(() => { throw new Error('registry down'); });
  complete.mockResolvedValue(served(plan(['send_email', 'twitter_api'])));
  const result = await Processor.processGoal('Send the mail', 'user-a', 'openai', 'gpt-fixture');
  expect(result.tasks[0].required_tools).toEqual(['send_email']);
});
