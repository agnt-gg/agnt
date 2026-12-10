import { describe, expect, it } from 'vitest';
import { GoalBoard } from './GoalBoard.js';
import { getGoalBoardToolSchemas, isGoalBoardTool, executeGoalBoardTool } from './goalBoardTools.js';
import { getPort } from '../../../utils/runtimePorts.js';

const otherTasks = [{ id: 't2', title: 'Fix the date parser' }, { id: 't3', title: 'Fix the totals' }, { id: 't4', title: 'Write docs' }];
const context = { userId: 'ann', goalTask: { goalId: 'g1', taskId: 't1', taskTitle: 'Audit the parser', otherTasks } };
const as = (taskId, taskTitle) => ({ userId: 'ann', goalTask: { goalId: 'g1', taskId, taskTitle, otherTasks: [] } });

function setup() {
  const board = new GoalBoard();
  const run = (name, args, ctx = context) => executeGoalBoardTool(name, args, ctx, { board });
  return { board, run };
}

describe('the board tools', () => {
  it('are exactly goal_board_post and goal_board_read, with usable schemas', () => {
    const schemas = getGoalBoardToolSchemas();
    expect(schemas.map((schema) => schema.function.name)).toEqual(['goal_board_post', 'goal_board_read']);
    for (const schema of schemas) {
      expect(schema.type).toBe('function');
      expect(schema.function.parameters.type).toBe('object');
      expect(schema.function.description.length).toBeGreaterThan(40);
    }
    expect(schemas[0].function.parameters.required).toEqual(['text']);
    expect(isGoalBoardTool('goal_board_read')).toBe(true);
    expect(isGoalBoardTool('read_file')).toBe(false);
  });

  it('are reachable by the tool dispatcher through their port', () => {
    const port = getPort('goal.boardTools');
    expect(port.handles('goal_board_post')).toBe(true);
    expect(port.handles('web_search')).toBe(false);
    expect(port.execute('goal_board_read', {}, {})).toMatchObject({ success: false });
  });

  it('work only for a task that is working on a goal', () => {
    const { run, board } = setup();
    for (const ctx of [{}, { userId: 'ann' }, { goalTask: context.goalTask }, { userId: 'ann', goalTask: { goalId: 'g1' } }]) {
      expect(run('goal_board_post', { text: 'A fact.' }, ctx)).toMatchObject({ success: false });
      expect(run('goal_board_read', {}, ctx)).toMatchObject({ success: false });
    }
    expect(board.boards.size).toBe(0);
    expect(run('something_else', {})).toMatchObject({ success: false });
  });
});

describe('goal_board_post', () => {
  it('posts under the calling task', () => {
    const { run, board } = setup();
    const result = run('goal_board_post', { text: 'Dates are parsed in local time.', taskId: 't9', goalId: 'other', userId: 'bob' });
    expect(result).toEqual({ success: true, post_id: 'p1' });
    expect(board.posts('ann', 'g1')[0]).toMatchObject({ authorTaskId: 't1', authorTitle: 'Audit the parser', kind: 'finding' });
    expect(board.posts('bob', 'other')).toEqual([]);
  });

  it('addresses a post to the task a title names', () => {
    const { run, board } = setup();
    expect(run('goal_board_post', { text: 'Use UTC everywhere.', for_task: 'fix the date parser' })).toMatchObject({ success: true, delivered_to: 'Fix the date parser' });
    expect(run('goal_board_post', { text: 'Docs need the new flag.', for_task: 'docs' })).toMatchObject({ delivered_to: 'Write docs' });
    expect(run('goal_board_post', { text: 'By id this time, a different fact.', for_task: 't3' })).toMatchObject({ delivered_to: 'Fix the totals' });
    expect(board.posts('ann', 'g1').map((post) => post.forTaskIds)).toEqual([['t2'], ['t4'], ['t3']]);
  });

  it('posts for everyone, and says so, when the title fits no task or several', () => {
    const { run, board } = setup();
    const ambiguous = run('goal_board_post', { text: 'Both fixes touch parse.js.', for_task: 'Fix the' });
    expect(ambiguous.success).toBe(true);
    expect(ambiguous.note).toContain('No single task');
    expect(run('goal_board_post', { text: 'Another separate fact entirely.', for_task: 'Nonexistent' }).note).toContain('No single task');
    expect(board.posts('ann', 'g1').every((post) => post.forTaskIds.length === 0)).toBe(true);
  });

  it('tells a task when it already posted the same thing', () => {
    const { run } = setup();
    const first = run('goal_board_post', { text: 'Dates are parsed in local time.' });
    expect(run('goal_board_post', { text: 'Dates are parsed in local time.' })).toMatchObject({ success: true, post_id: first.post_id, note: expect.stringContaining('already posted') });
  });

  it('refuses a post with no text without throwing', () => {
    const { run } = setup();
    expect(run('goal_board_post', {})).toMatchObject({ success: false, error: expect.stringContaining('needs text') });
    expect(run('goal_board_post', { text: '   ' })).toMatchObject({ success: false });
    expect(run('goal_board_post', undefined)).toMatchObject({ success: false });
  });
});

describe('goal_board_read', () => {
  function filled() {
    const env = setup();
    env.run('goal_board_post', { text: 'Retry backoff lives in queue/backoff.js and doubles up to thirty seconds.' }, as('t2', 'Fix the date parser'));
    env.run('goal_board_post', { text: 'Invoice totals are rounded half up in billing/totals.js.' }, as('t3', 'Fix the totals'));
    env.board.setResult({ userId: 'ann', goalId: 'g1', taskId: 't4', taskTitle: 'Write docs', text: `Docs written.\n\n${'Paragraph about installation steps. '.repeat(60)}\n\nThe backoff section explains the retry ceiling.`, files: ['docs/retry.md'] });
    return env;
  }

  it('searches the board and returns the best match first', () => {
    const { run } = filled();
    const result = run('goal_board_read', { query: 'where is retry backoff' });
    expect(result.success).toBe(true);
    expect(result.total_posts).toBe(3);
    expect(result.posts[0]).toMatchObject({ id: 'p1', from: 'Fix the date parser', kind: 'finding' });
    expect(result.posts.map((post) => post.id)).not.toContain('p2');
  });

  it('matches on a single word', () => {
    const { run } = filled();
    expect(run('goal_board_read', { query: 'billing' }).posts.map((post) => post.id)).toEqual(['p2']);
  });

  it('excerpts a long post around the query and reads it in full by id', () => {
    const { run } = filled();
    const found = run('goal_board_read', { query: 'backoff retry ceiling' });
    const excerpt = found.posts.find((post) => post.id === 'p3');
    expect(excerpt.text.length).toBeLessThanOrEqual(700);
    expect(excerpt.text).toContain('retry ceiling');
    expect(excerpt.files).toEqual(['docs/retry.md']);
    expect(found.hint).toContain('post_id');
    const full = run('goal_board_read', { post_id: 'p3' });
    expect(full.post.text.length).toBeGreaterThan(1500);
    expect(full.post.text).toContain('installation steps');
  });

  it('shows the newest posts from other tasks when asked for nothing in particular', () => {
    const { run } = filled();
    run('goal_board_post', { text: 'My own note about the parser audit.' });
    const result = run('goal_board_read', { limit: 2 });
    expect(result.posts.map((post) => post.id)).toEqual(['p3', 'p2']);
  });

  it('says so when nothing matches or the post does not exist', () => {
    const { run } = filled();
    expect(run('goal_board_read', { query: 'kubernetes' })).toMatchObject({ success: true, posts: [], note: expect.stringContaining('Nothing on the board') });
    expect(run('goal_board_read', { post_id: 'p99' })).toMatchObject({ success: false });
  });

  it('keeps the number of posts returned within its bounds', () => {
    const { run, board } = setup();
    for (let n = 0; n < 15; n++) {
      board.addFinding({ userId: 'ann', goalId: 'g1', taskId: `s${n}`, taskTitle: `Sibling ${n}`, text: `Shared keyword parser, distinct detail number ${'x'.repeat(n + 1)}.` });
    }
    expect(run('goal_board_read', { query: 'parser', limit: 500 }).posts).toHaveLength(10);
    expect(run('goal_board_read', { query: 'parser', limit: -3 }).posts).toHaveLength(1);
    expect(run('goal_board_read', { query: 'parser' }).posts).toHaveLength(5);
  });

  it('reads the calling task\'s board', () => {
    const { run, board } = filled();
    board.addFinding({ userId: 'ann', goalId: 'g2', taskId: 'x', taskTitle: 'Elsewhere', text: 'Retry backoff on another goal entirely.' });
    board.addFinding({ userId: 'bob', goalId: 'g1', taskId: 'y', taskTitle: 'Someone else', text: 'Retry backoff for another person.' });
    const result = run('goal_board_read', { query: 'retry backoff', goalId: 'g2', userId: 'bob' });
    expect(result.posts.map((post) => post.from)).not.toContain('Elsewhere');
    expect(result.posts.map((post) => post.from)).not.toContain('Someone else');
    expect(run('goal_board_read', { post_id: 'p1', goalId: 'g2' }).post.from).toBe('Fix the date parser');
  });
});
