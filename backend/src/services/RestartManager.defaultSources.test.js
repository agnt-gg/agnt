import { expect, it } from 'vitest';
import { dbReady } from '../models/database/index.js';
import { getPort } from '../utils/runtimePorts.js';
import RestartManager from './RestartManager.js';

// The other suites inject every busy source. This one runs the real ones.
it('answers "is anything running?" from the real goal, chat and tool sources', async () => {
  await dbReady;
  // Load the three modules first so the per-source timeout measures the answer, not a cold import.
  await Promise.all([import('../models/GoalModel.js'), import('./orchestrator/activeRuns.js'), import('./AsyncToolQueue.js')]);

  expect(await RestartManager.busyReport()).toEqual({ goals: 0, chats: 0, workflows: 0, tools: 0, unknown: ['workflows'] });
}, 60_000);

it('is reachable through the system.restartManager port', () => {
  expect(getPort('system.restartManager')).toBe(RestartManager);
});
