import { describe, expect, it } from 'vitest';
import { GoalBoard } from './GoalBoard.js';

const finding = (text, overrides = {}) => ({ userId: 'ann', goalId: 'g1', taskId: 't1', taskTitle: 'Audit the parser', text, ...overrides });
const result = (text, overrides = {}) => ({ userId: 'ann', goalId: 'g1', taskId: 't1', taskTitle: 'Audit the parser', text, ...overrides });

describe('findings', () => {
  it('records a finding under its task, in order', () => {
    const board = new GoalBoard();
    const first = board.addFinding(finding('The parser drops trailing commas in arrays.'));
    const second = board.addFinding(finding('Dates are parsed in local time, not UTC.', { taskId: 't2', taskTitle: 'Fix dates' }));
    expect(first).toMatchObject({ duplicate: false, post: { id: 'p1', kind: 'finding', authorTaskId: 't1', authorTitle: 'Audit the parser' } });
    expect(board.posts('ann', 'g1').map((post) => post.id)).toEqual(['p1', second.post.id]);
  });

  it('returns the earlier post when a task repeats itself, word for word or reworded', () => {
    const board = new GoalBoard();
    const original = 'The invoice parser silently drops trailing commas inside nested arrays when the strict flag is off.';
    const first = board.addFinding(finding(original));
    expect(board.addFinding(finding(original))).toMatchObject({ duplicate: true, post: { id: first.post.id } });
    const reworded = 'When the strict flag is off, the invoice parser silently drops trailing commas inside nested arrays.';
    expect(board.addFinding(finding(reworded))).toMatchObject({ duplicate: true, post: { id: first.post.id } });
    expect(board.posts('ann', 'g1')).toHaveLength(1);
  });

  it('keeps the same words from a different task as its own post', () => {
    const board = new GoalBoard();
    const text = 'The invoice parser silently drops trailing commas inside nested arrays when the strict flag is off.';
    board.addFinding(finding(text));
    expect(board.addFinding(finding(text, { taskId: 't2' })).duplicate).toBe(false);
  });

  it('records who a finding is addressed to, never the author', () => {
    const board = new GoalBoard();
    const { post } = board.addFinding(finding('Use the v2 endpoint.', { forTaskIds: ['t2', 't2', 't1'] }));
    expect(post.forTaskIds).toEqual(['t2']);
  });

  it('cuts a finding that is too long and refuses one with no text', () => {
    const board = new GoalBoard({ findingChars: 50 });
    const { post } = board.addFinding(finding('a'.repeat(400)));
    expect(post.text.startsWith('a'.repeat(50))).toBe(true);
    expect(post.text).toContain('cut here');
    expect(() => board.addFinding(finding('   '))).toThrow(expect.objectContaining({ code: 'GOAL_BOARD_INVALID' }));
    expect(() => board.addFinding(finding(42))).toThrow(expect.objectContaining({ code: 'GOAL_BOARD_INVALID' }));
  });
});

describe('results', () => {
  it('keeps one result per task: a new one replaces it as a new post', () => {
    const board = new GoalBoard();
    const first = board.setResult(result('Draft one.', { revision: '2026-01-01T00:00:00Z' }));
    const second = board.setResult(result('Draft two.', { revision: '2026-01-02T00:00:00Z' }));
    expect(second.id).not.toBe(first.id);
    expect(board.posts('ann', 'g1').map((post) => post.text)).toEqual(['Draft two.']);
  });

  it('changes nothing when the same result is given again', () => {
    const board = new GoalBoard();
    const first = board.setResult(result('Final report.', { revision: 'r1', files: ['report.md'] }));
    expect(board.setResult(result('Final report.', { revision: 'r1', files: ['report.md'] }))).toBe(first);
    expect(board.setResult(result('Final report.'))).toBe(first);
    expect(first.files).toEqual(['report.md']);
  });

  it('forgets that a replaced result was shown, so its replacement is new to every reader', () => {
    const board = new GoalBoard();
    const first = board.setResult(result('Draft one.', { revision: 'r1' }));
    board.reader('ann', 'g1', 't2').delivered.add(first.id);
    board.setResult(result('Draft two.', { revision: 'r2' }));
    expect(board.reader('ann', 'g1', 't2').delivered.size).toBe(0);
  });

  it('posts nothing for a task that produced no text', () => {
    const board = new GoalBoard();
    expect(board.setResult(result(''))).toBeNull();
    expect(board.setResult(result(undefined))).toBeNull();
    expect(board.setResult(result([{ type: 'text', text: 'blocks' }]))).toBeNull();
    expect(board.posts('ann', 'g1')).toEqual([]);
  });
});

describe('bounds', () => {
  it('keys a board by owner and goal', () => {
    const board = new GoalBoard();
    board.addFinding(finding('Only on g1.'));
    board.addFinding(finding('Only on g2.', { goalId: 'g2' }));
    board.addFinding(finding('Only for bob.', { userId: 'bob' }));
    expect(board.posts('ann', 'g1').map((post) => post.text)).toEqual(['Only on g1.']);
    expect(board.posts('ann', 'g2').map((post) => post.text)).toEqual(['Only on g2.']);
    expect(board.posts('bob', 'g1').map((post) => post.text)).toEqual(['Only for bob.']);
    expect(board.find('bob', 'g1', 'p1').text).toBe('Only for bob.');
    expect(board.find('ann', 'g2', 'p9')).toBeNull();
  });

  it('drops the oldest findings first when a board is full, and results last', () => {
    const board = new GoalBoard({ postsPerBoard: 3 });
    board.setResult(result('The result.', { taskId: 'r' }));
    for (const n of [1, 2, 3, 4]) board.addFinding(finding(`Finding number ${n} about a distinct subject ${'word'.repeat(n)}.`, { taskId: `f${n}` }));
    const texts = board.posts('ann', 'g1').map((post) => post.text);
    expect(texts).toHaveLength(3);
    expect(texts[0]).toBe('The result.');
    expect(texts.some((text) => text.startsWith('Finding number 1 '))).toBe(false);
    expect(texts.some((text) => text.startsWith('Finding number 4 '))).toBe(true);
  });

  it('drops the board used longest ago when there are too many', () => {
    const board = new GoalBoard({ boards: 2 });
    board.addFinding(finding('On g1.', { goalId: 'g1' }));
    board.addFinding(finding('On g2.', { goalId: 'g2' }));
    board.posts('ann', 'g1');
    board.addFinding(finding('On g3.', { goalId: 'g3' }));
    expect(board.posts('ann', 'g1')).toHaveLength(1);
    expect(board.posts('ann', 'g2')).toHaveLength(0);
    expect(board.posts('ann', 'g3')).toHaveLength(1);
  });

  it('reading a goal that has no board creates none', () => {
    const board = new GoalBoard();
    expect(board.posts('ann', 'nothing')).toEqual([]);
    expect(board.boards.size).toBe(0);
    expect(board.close('ann', 'nothing')).toBe(false);
  });
});
