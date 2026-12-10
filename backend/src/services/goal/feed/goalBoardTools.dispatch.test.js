// The board tools through the real tool dispatcher, the way a model's call reaches them.
import { beforeEach, describe, expect, it } from 'vitest';
import { executeTool } from '../../orchestrator/tools.js';
import { goalBoard } from './GoalBoard.js';
import './goalBoardTools.js';

const USER = 'dispatch-user';
const GOAL = 'dispatch-goal';
const context = {
  userId: USER,
  role: 'agent',
  goalTask: { goalId: GOAL, taskId: 't1', taskTitle: 'Audit the parser', otherTasks: [{ id: 't2', title: 'Fix the date parser' }] },
};
const dispatch = async (name, args, ctx = context) => JSON.parse(await executeTool(name, args, null, ctx));

beforeEach(() => { goalBoard.close(USER, GOAL); });

describe('the tool dispatcher', () => {
  it('runs goal_board_post for a goal task and returns its result as JSON', async () => {
    const result = await dispatch('goal_board_post', { text: 'Dates are parsed in local time, not UTC.', for_task: 'Fix the date parser' });
    expect(result).toMatchObject({ success: true, post_id: 'p1', delivered_to: 'Fix the date parser' });
    expect(goalBoard.posts(USER, GOAL)).toHaveLength(1);
  });

  it('runs goal_board_read against the same board', async () => {
    await dispatch('goal_board_post', { text: 'Dates are parsed in local time, not UTC.' });
    const result = await dispatch('goal_board_read', { query: 'dates UTC' });
    expect(result).toMatchObject({ success: true, total_posts: 1 });
    expect(result.posts[0].text).toContain('local time');
  });

  it('returns the tool\'s own refusal to a caller that is not a goal task', async () => {
    const result = await dispatch('goal_board_post', { text: 'A fact.' }, { userId: USER, role: 'agent' });
    expect(result).toMatchObject({ success: false });
    expect(result.error).toContain('working on a goal');
    expect(goalBoard.posts(USER, GOAL)).toEqual([]);
  });
});
