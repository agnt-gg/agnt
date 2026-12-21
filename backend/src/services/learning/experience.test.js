import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import sqlite3 from 'sqlite3';
import { initializeLearningSchema } from '../../models/database/learningSchema.js';
import { LearningCoordinator } from './LearningCoordinator.js';
import { recordExperience, recordReview } from './experience.js';

let service, now;
const user = 'example';
const tools = [{ tool_name: 'read_file', status: 'completed' }, { tool_name: 'list_files', status: 'completed' }];
const events = (workId, type) => service.all(
  'SELECT type, capability, outcome, payload_json FROM learning_events WHERE work_id=? AND type=? ORDER BY capability', [workId, type]);

beforeEach(async () => {
  const db = new sqlite3.Database(':memory:');
  await initializeLearningSchema(db);
  now = 1900000000000;
  service = new LearningCoordinator(db, { clock: () => now });
  await service.run('CREATE TABLE agent_executions(id, user_id, agent_id, conversation_id, status, start_time, end_time)');
});
afterEach(async () => new Promise(resolve => service.db.close(resolve)));

async function chat(id, rows = tools, context = {}, state = 'completed') {
  await service.run('INSERT INTO agent_executions VALUES(?,?,?,?,?,?,?)', [id, user, 'agent', 'thread', state, now, now + 1]);
  const work = await service.work(user, 'agent', id, state);
  await recordExperience(service, user, work.id, 'agent', id, state, rows, context);
  now += 100;
  return work;
}

describe('recordExperience', () => {
  it('records one experience per finished run, however often it is delivered', async () => {
    const work = await chat('clean');
    await recordExperience(service, user, work.id, 'agent', 'clean', 'completed', tools, {});
    const rows = await events(work.id, 'experience');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ capability: 'agent', outcome: 'succeeded' });
    expect(JSON.parse(rows[0].payload_json)).toEqual({ attempts: 2, reason: 'procedure' });
  });

  it('records nothing for a run that has not finished', async () => {
    const work = await chat('running', tools, {}, 'running');
    expect(await events(work.id, 'experience')).toEqual([]);
  });

  it('marks a failed run failed and a run with a failed step unknown', async () => {
    const failed = await chat('failed', tools, {}, 'failed');
    const shaky = await chat('shaky', [{ tool_name: 'read_file', status: 'completed', output: '{"success":false}' }]);
    expect((await events(failed.id, 'experience'))[0].outcome).toBe('failed');
    expect((await events(shaky.id, 'experience'))[0].outcome).toBe('unknown');
  });

  it('records what the run was shown and what it reported using', async () => {
    const work = await chat('exposed', [
      { tool_name: 'record_memory_use', status: 'completed', input: '{"memory_id":"lesson-1"}', output: '{"success":true}' },
    ], { taskMemoryIds: ['lesson-1'], exposure: { memoryIds: ['m-2'], proposalIds: ['p-3'] } });
    expect((await events(work.id, 'exposure')).map(row => row.capability))
      .toEqual(['memory:lesson-1', 'memory:m-2', 'prompt:p-3', 'used:lesson-1']);
    expect(JSON.parse((await events(work.id, 'experience'))[0].payload_json).reason).toBe('lesson');
  });

  it('attaches a correction to the run it corrects, not to itself', async () => {
    const first = await chat('first');
    const second = await chat('second', [{ tool_name: 'save_agent_memory', status: 'completed',
      input: '{"memory_type":"correction"}', output: '{"success":true,"id":"m"}' }]);
    expect(await events(first.id, 'review')).toEqual([expect.objectContaining({ capability: 'correction', outcome: 'unknown' })]);
    expect(await events(second.id, 'review')).toEqual([]);
    expect((await events(second.id, 'experience'))[0].outcome).toBe('unknown');
  });
});

describe('recordReview', () => {
  it('records one decision per card revision', async () => {
    await recordReview(service, user, 'card', 1, false);
    await recordReview(service, user, 'card', 2, true);
    await recordReview(service, user, 'card', 2, true);
    const work = await service.work(user, 'task', 'card');
    const rows = await service.all(
      "SELECT outcome, payload_json FROM learning_events WHERE work_id=? AND type='review' ORDER BY occurred_at, outcome", [work.id]);
    expect(rows.map(row => [row.outcome, JSON.parse(row.payload_json).sourceRevision]).sort())
      .toEqual([['failed', 1], ['succeeded', 2]]);
  });
});
