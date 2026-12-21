import { describe, it, expect, beforeAll } from 'vitest';
import db, { dbReady, CONVERSATION_LOGS_USER_UPDATED_INDEX } from './database/index.js';

/**
 * MemorySearchService.recentConversations() orders conversation_logs by
 * updated_at DESC per user. Because updated_at sits physically after
 * full_history, missing this index forces SQLite to walk every row's overflow
 * chain and sort in a temp B-tree on every list_recent call.
 */
const all = (sql, params = []) =>
  new Promise((resolve, reject) => db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows))));

async function waitForIndex(name, ms = 5000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if ((await all(`SELECT 1 FROM sqlite_master WHERE type='index' AND name = ?`, [name])).length) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

beforeAll(async () => {
  await dbReady;
});

describe('conversation_logs recent-list index', () => {
  it('is built on a small table at boot', async () => {
    expect(await waitForIndex(CONVERSATION_LOGS_USER_UPDATED_INDEX.name)).toBe(true);
  });

  it('indexes (user_id, updated_at DESC)', async () => {
    const indexed = (await all(`PRAGMA index_info(${CONVERSATION_LOGS_USER_UPDATED_INDEX.name})`)).map((c) => c.name);
    expect(indexed).toEqual(['user_id', 'updated_at']);
  });

  it.each([
    [
      'latest conversations for user',
      `SELECT id AS row_id, conversation_id, initial_prompt, final_response, updated_at, created_at
       FROM conversation_logs WHERE user_id = ? ORDER BY updated_at DESC LIMIT ?`,
      ['u1', 20],
    ],
    [
      'date-bounded conversations for user',
      `SELECT id AS row_id, conversation_id, initial_prompt, final_response, updated_at, created_at
       FROM conversation_logs WHERE user_id = ? AND updated_at >= ? AND updated_at <= ? ORDER BY updated_at DESC LIMIT ?`,
      ['u1', '2026-01-01', '2026-12-31', 20],
    ],
  ])('answers %s via index seek with no temp sort', async (_label, sql, params) => {
    const plan = (await all(`EXPLAIN QUERY PLAN ${sql}`, params)).map((row) => row.detail).join(' | ');
    expect(plan).toContain(`SEARCH conversation_logs USING INDEX ${CONVERSATION_LOGS_USER_UPDATED_INDEX.name}`);
    expect(plan).not.toContain('SCAN conversation_logs');
    expect(plan).not.toContain('USE TEMP B-TREE FOR ORDER BY');
  });
});
