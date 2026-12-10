import { afterEach, describe, expect, it } from 'vitest';
import { GoalBoard } from './GoalBoard.js';
import { TaskFeed, BOARD_UPDATE_HEADER, goalFeedEnabled } from './TaskFeed.js';

const done = (id, title, order, content, extra = {}) => ({
  id, goal_id: 'g1', title, description: '', order_index: order, status: 'completed', dependencies: [],
  output: JSON.stringify({ content, files: [], timestamp: `2026-01-01T00:00:0${order}Z` }), ...extra,
});
const waiting = (id, title, order, description = '', extra = {}) => ({
  id, goal_id: 'g1', title, description, order_index: order, status: 'pending', dependencies: [], ...extra,
});

const INVOICE_RESULT = 'Invoice PDF export: line items come from billing/totals.js and totals are rounded half up before rendering.';
const LOGIN_RESULT = 'The login screen remembers the last workspace a person opened and restores it after sign-in.';
const SEATING_RESULT = 'Reviewed the office seating plan and moved the support desk next to the kitchen.';

/** a, b at step 0; c at step 1; d and e side by side at step 2. */
function goal() {
  return [
    done('a', 'Research invoice rendering', 0, INVOICE_RESULT),
    done('b', 'Design the login screen', 0, LOGIN_RESULT),
    done('c', 'Review office seating', 1, SEATING_RESULT),
    waiting('d', 'Build the invoice PDF export', 2, 'Render each invoice as a PDF with line items and totals.'),
    waiting('e', 'Write the release notes', 2, 'Describe what changed in this release.'),
  ];
}

function open(taskId, { board = new GoalBoard(), goalTasks = goal(), limits } = {}) {
  const task = goalTasks.find((candidate) => candidate.id === taskId);
  return { board, feed: TaskFeed.open({ board, userId: 'ann', task, goalTasks, limits }) };
}

const note = (board, taskId, taskTitle, text, forTaskIds = []) =>
  board.addFinding({ userId: 'ann', goalId: 'g1', taskId, taskTitle, text, forTaskIds }).post;

afterEach(() => { delete process.env.AGNT_GOAL_FEED; });

describe('opening a feed', () => {
  it('is off only when AGNT_GOAL_FEED is 0', () => {
    expect(goalFeedEnabled()).toBe(true);
    process.env.AGNT_GOAL_FEED = '0';
    expect(goalFeedEnabled()).toBe(false);
  });

  it('gives no feed to a goal with a single task, or without what it needs', () => {
    const only = waiting('d', 'Build it', 0);
    expect(TaskFeed.open({ board: new GoalBoard(), userId: 'ann', task: only, goalTasks: [only] })).toBeNull();
    expect(TaskFeed.open({ board: new GoalBoard(), userId: 'ann', task: only, goalTasks: undefined })).toBeNull();
    expect(TaskFeed.open({ board: new GoalBoard(), userId: null, task: only, goalTasks: goal() })).toBeNull();
  });

  it('puts every completed task\'s stored result on the board, once', () => {
    const { board } = open('d');
    expect(board.posts('ann', 'g1').map((post) => post.authorTaskId)).toEqual(['a', 'b', 'c']);
    open('e', { board });
    expect(board.posts('ann', 'g1')).toHaveLength(3);
  });

  it('skips stored outputs it cannot read', () => {
    const goalTasks = [done('a', 'Broken', 0, 'x', { output: '{not json' }), done('b', 'Empty', 0, 'x', { output: null }), waiting('d', 'Next', 1)];
    const { board } = open('d', { goalTasks });
    expect(board.posts('ann', 'g1')).toEqual([]);
  });

  it('names the task and the other tasks for the board tools', () => {
    const { feed } = open('d');
    expect(feed.identity).toMatchObject({ goalId: 'g1', taskId: 'd', taskTitle: 'Build the invoice PDF export' });
    expect(feed.identity.otherTasks.map((task) => task.id)).toEqual(['a', 'b', 'c', 'e']);
  });
});

describe('the briefing', () => {
  it('always carries the step before, even when it shares no words with the task', () => {
    const { feed } = open('d');
    expect(feed.briefing()).toContain(SEATING_RESULT);
    expect(feed.hasUpstreamResults()).toBe(true);
  });

  it('brings back an older result that is about the task, and leaves out one that is not', () => {
    const briefing = open('d').feed.briefing();
    expect(briefing).toContain(INVOICE_RESULT);
    expect(briefing).not.toContain(LOGIN_RESULT);
    expect(briefing).toContain('goal_board_read');
  });

  it('lists what it left out by title, so the task can ask for it', () => {
    const briefing = open('d').feed.briefing();
    const also = briefing.slice(briefing.indexOf('ALSO ON THE BOARD'));
    expect(also).toContain('[p2] Result of "Design the login screen"');
    expect(also).not.toContain('Research invoice rendering');
    expect(also).not.toContain('Review office seating');
  });

  it('lists only so many left-out posts and counts the rest', () => {
    const goalTasks = [
      ...Array.from({ length: 9 }, (_, n) => done(`x${n}`, `Unrelated chore ${n}`, 0, `Watered the plants in room ${'z'.repeat(n + 1)}.`)),
      done('c', 'Review office seating', 1, SEATING_RESULT),
      waiting('d', 'Build the invoice PDF export', 2, 'Render each invoice as a PDF with line items and totals.'),
    ];
    const briefing = open('d', { goalTasks, limits: { listedLeftOut: 4 } }).feed.briefing();
    expect(briefing.match(/Result of "Unrelated chore/g)).toHaveLength(4);
    expect(briefing).toContain('and 5 more, which goal_board_read can search.');
  });

  it('has no left-out list when everything on the board is shown', () => {
    const goalTasks = [done('a', 'Research invoice rendering', 0, INVOICE_RESULT), waiting('d', 'Build the invoice PDF export', 1, 'Render invoices.')];
    expect(open('d', { goalTasks }).feed.briefing()).not.toContain('ALSO ON THE BOARD');
  });

  it('keeps everything it shows from the board inside the budget, headings and file lists included', () => {
    const files = Array.from({ length: 20 }, (_, n) => `reports/2026/quarter-${n}/a-rather-long-file-name-${n}.md`);
    const goalTasks = [
      ...Array.from({ length: 6 }, (_, n) => ({ ...done(`u${n}`, `Upstream task number ${n}`, 0, `Finding ${n}. ${'Detail about invoices and totals. '.repeat(200)}`), output: JSON.stringify({ content: `Finding ${n}. ${'Detail about invoices and totals. '.repeat(200)}`, files, timestamp: 't' }) })),
      waiting('d', 'Build the invoice PDF export', 1, 'Render invoices.'),
    ];
    const budget = 4000;
    const briefing = open('d', { goalTasks, limits: { briefingChars: budget } }).feed.briefing();
    const sectionStart = briefing.indexOf('\n', briefing.indexOf('FROM THE BOARD')) + 1;
    const shown = briefing.slice(sectionStart, briefing.indexOf('\n\nBuild on these results'));
    expect(shown.length).toBeLessThanOrEqual(budget);
    expect(shown.match(/\] Result of/g)).toHaveLength(6);
    expect(shown).toContain('and 14 more');
  });

  it.each([
    ['its title, as plans write it', ['Design the login screen']],
    ['its title in another case, with spaces', ['  design the LOGIN screen ']],
    ['its id', ['b']],
    ['a JSON string of titles', JSON.stringify(['Design the login screen'])],
  ])('always carries a dependency declared by %s, whatever step it ran in', (_how, dependencies) => {
    const goalTasks = goal();
    goalTasks.find((task) => task.id === 'e').dependencies = dependencies;
    expect(open('e', { goalTasks }).feed.briefing()).toContain(LOGIN_RESULT);
  });

  it('ignores a dependency that names no task on the goal', () => {
    const goalTasks = goal();
    goalTasks.find((task) => task.id === 'e').dependencies = ['A task that was re-planned away', '', null];
    const { feed } = open('e', { goalTasks });
    expect(feed.briefing()).not.toContain(LOGIN_RESULT);
    expect([...feed.upstream]).toEqual(['c']);
  });

  it('reads a stored result that was saved as content blocks', () => {
    const blocks = [{ type: 'thinking', thinking: 'PRIVATE_REASONING' }, { type: 'text', text: 'Seating reviewed: support sits by the kitchen.' }, { type: 'tool_use', id: 'x', name: 'read_file', input: {} }];
    const goalTasks = goal();
    goalTasks.find((task) => task.id === 'c').output = JSON.stringify({ content: blocks, timestamp: 't' });
    const briefing = open('d', { goalTasks }).feed.briefing();
    expect(briefing).toContain('Seating reviewed: support sits by the kitchen.');
    expect(briefing).not.toContain('PRIVATE_REASONING');
    expect(briefing).not.toContain('tool_use');
  });

  it('has nothing from a step whose stored result holds no text', () => {
    const goalTasks = goal();
    goalTasks.find((task) => task.id === 'c').output = JSON.stringify({ content: [{ type: 'tool_use', id: 'x', name: 'read_file', input: {} }] });
    expect(open('d', { goalTasks }).feed.hasUpstreamResults()).toBe(false);
  });

  it('lists the other tasks and how to use the board', () => {
    const briefing = open('d').feed.briefing();
    expect(briefing).toContain('"Write the release notes" (pending)');
    expect(briefing).toContain('"Research invoice rendering" (completed)');
    expect(briefing).toContain('goal_board_post');
  });

  it('says nothing came from the board when nothing has been produced yet', () => {
    const goalTasks = [waiting('d', 'First', 0), waiting('e', 'Second', 0)];
    const { feed } = open('d', { goalTasks });
    expect(feed.briefing()).not.toContain('FROM THE BOARD');
    expect(feed.hasUpstreamResults()).toBe(true);
  });

  it('reports a step before that left nothing on the board', () => {
    const goalTasks = [waiting('a', 'Failed first step', 0, '', { status: 'failed' }), waiting('d', 'Second', 1)];
    expect(open('d', { goalTasks }).feed.hasUpstreamResults()).toBe(false);
  });

  it('stays within its size budget by cutting long results to their relevant passages', () => {
    const relevant = 'Invoice totals: line items are read from billing/totals.js and each PDF page repeats the header.';
    const filler = Array.from({ length: 40 }, (_, n) => `Section ${n}: ${'meeting notes about parking and catering arrangements. '.repeat(6)}`);
    const long = ['Summary of the research.', ...filler.slice(0, 20), relevant, ...filler.slice(20)].join('\n\n');
    const goalTasks = [done('a', 'Research', 0, long), waiting('d', 'Build the invoice PDF export', 1, 'Render invoice PDF with line items and totals.')];
    const briefing = open('d', { goalTasks, limits: { briefingChars: 1500 } }).feed.briefing();
    expect(long.length).toBeGreaterThan(10000);
    expect(briefing.length).toBeLessThan(1500 + 900);
    expect(briefing).toContain('Summary of the research.');
    expect(briefing).toContain(relevant);
  });

  it('shares the budget so a short result is whole and a long one takes the rest', () => {
    const goalTasks = [
      done('a', 'Short', 0, 'Short and complete result.'),
      done('b', 'Long', 0, `Opening line.\n\n${'A long paragraph of unrelated detail goes here. '.repeat(120)}`),
      waiting('d', 'Next', 1),
    ];
    const briefing = open('d', { goalTasks, limits: { briefingChars: 1400 } }).feed.briefing();
    expect(briefing).toContain('Short and complete result.');
    expect(briefing).toContain('Opening line.');
    expect(briefing).toContain('[…]');
  });

  it('never shows a task its own posts', () => {
    const { board, feed } = open('d');
    note(board, 'd', 'Build the invoice PDF export', 'Invoice PDF totals are rendered with line items by my own code.');
    expect(feed.briefing()).not.toContain('my own code');
  });
});

describe('updates between tool rounds', () => {
  const RELEVANT = 'Invoice PDF rendering must embed fonts: line items and totals show blank glyphs otherwise.';

  it('delivers a post addressed to the task at the very next round', () => {
    const { board, feed } = open('d');
    feed.briefing();
    note(board, 'e', 'Write the release notes', 'Ship date moved to Friday.', ['d']);
    const update = feed.roundUpdate({ toolCalls: [] });
    expect(update.startsWith(BOARD_UPDATE_HEADER)).toBe(true);
    expect(update).toContain('Ship date moved to Friday.');
    expect(update).toContain('(addressed to you)');
  });

  it('holds a relevant post that is not addressed to the task until the third round', () => {
    const { board, feed } = open('d');
    feed.briefing();
    note(board, 'e', 'Write the release notes', RELEVANT);
    expect(feed.roundUpdate()).toBeNull();
    expect(feed.roundUpdate()).toBeNull();
    expect(feed.roundUpdate()).toContain(RELEVANT);
  });

  it('never delivers a post that has nothing to do with the task', () => {
    const { board, feed } = open('d');
    feed.briefing();
    note(board, 'e', 'Write the release notes', 'The changelog template uses level-two headings for each version.');
    for (let round = 0; round < 8; round++) expect(feed.roundUpdate()).toBeNull();
  });

  it('delivers each post once', () => {
    const { board, feed } = open('d');
    feed.briefing();
    note(board, 'e', 'Write the release notes', RELEVANT, ['d']);
    expect(feed.roundUpdate()).toContain(RELEVANT);
    for (let round = 0; round < 6; round++) expect(feed.roundUpdate()).toBeNull();
  });

  it('spaces routine updates out, and lets an addressed post through in between', () => {
    const { board, feed } = open('d');
    feed.briefing();
    note(board, 'e', 'Write the release notes', RELEVANT);
    feed.roundUpdate(); feed.roundUpdate();
    expect(feed.roundUpdate()).toContain(RELEVANT);
    const second = note(board, 'e', 'Write the release notes', 'Invoice PDF totals need a currency symbol on every line items row.');
    expect(feed.roundUpdate()).toBeNull();
    note(board, 'e', 'Write the release notes', 'Stop: the export format changed.', ['d']);
    const update = feed.roundUpdate();
    expect(update).toContain('Stop: the export format changed.');
    expect(update).toContain(second.text);
  });

  it('picks up a post once the task\'s own tool calls show it is working on the same thing', () => {
    const goalTasks = [waiting('d', 'Tidy the worker', 0, 'Clean up the worker module.'), waiting('e', 'Other', 0)];
    const { board, feed } = open('d', { goalTasks });
    feed.briefing();
    note(board, 'e', 'Other', 'Retry backoff lives in queue/backoff.js and doubles up to thirty seconds.');
    for (let round = 0; round < 4; round++) expect(feed.roundUpdate()).toBeNull();
    const toolCalls = [{ function: { name: 'grep_files', arguments: JSON.stringify({ pattern: 'retry backoff', path: 'queue/' }) } }];
    expect(feed.roundUpdate({ toolCalls })).toContain('queue/backoff.js');
  });

  it('delivers a result a sibling finishes while this task is still working', () => {
    const { board, feed } = open('d');
    feed.briefing();
    const sibling = open('e', { board }).feed;
    sibling.publishResult({ content: 'Release notes: the invoice PDF export renders line items and totals per page.', files: ['NOTES.md'], timestamp: 't' });
    feed.roundUpdate(); feed.roundUpdate();
    const update = feed.roundUpdate();
    expect(update).toContain('Result of "Write the release notes"');
    expect(update).toContain('Files: NOTES.md');
  });

  it('keeps an update within its budget and says how many posts are waiting', () => {
    const { board, feed } = open('d', { limits: { updateChars: 700, minShareChars: 600 } });
    feed.briefing();
    for (const n of [1, 2, 3]) {
      note(board, `s${n}`, `Sibling ${n}`, `Invoice PDF line items and totals, detail ${n}: ${`fact${n} `.repeat(60)}`, ['d']);
    }
    const update = feed.roundUpdate();
    expect(update.length).toBeLessThan(700 + 400);
    expect(update).toContain('2 more relevant posts did not fit here');
    expect(feed.roundUpdate()).toContain('1 more relevant post did not fit here');
  });

  it('starts over when the task starts again', () => {
    const { board, feed } = open('d');
    expect(feed.briefing()).toContain(SEATING_RESULT);
    expect(open('d', { board }).feed.briefing()).toContain(SEATING_RESULT);
  });
});
