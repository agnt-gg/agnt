/**
 * THE GOAL BOARD.
 *
 * One board per goal, shared by that goal's tasks. A task posts what another
 * task would need (a finding, while it works) and the board records what each
 * task produced (a result, when it completes). Nothing here decides who reads
 * what: that is TaskFeed, which ranks these posts for one reader at a time.
 *
 * Held in memory, and bounded on every axis: text per post, posts per board,
 * boards per process. Findings live only as long as the board does. Results
 * do not depend on it: they are rebuilt from the tasks' stored outputs every
 * time a task starts (TaskFeed.open), so a goal resumed after a restart, or a
 * task completed by another node, is on the board again without anything
 * being replayed.
 */

import { contentTokens, isNearDuplicate } from '../../../utils/shared/memorySimilarity.js';
import { feedTokens } from './feedRanking.js';

export const BOARD_LIMITS = Object.freeze({
  findingChars: 1500,
  resultChars: 16000,
  filesPerPost: 20,
  postsPerBoard: 400,
  boards: 24,
});

const TRUNCATION_MARK = '\n[… cut here; the task\'s stored output has the rest]';

function fail(message) {
  throw Object.assign(new Error(message), { code: 'GOAL_BOARD_INVALID' });
}

function boundedText(value, limit, label) {
  if (typeof value !== 'string' || !value.trim()) fail(`A ${label} needs text.`);
  const text = value.trim();
  return text.length > limit ? `${text.slice(0, limit)}${TRUNCATION_MARK}` : text;
}

function required(value, label) {
  if (value === undefined || value === null || value === '') fail(`A board post needs ${label}.`);
  return String(value);
}

export class GoalBoard {
  constructor(limits = {}) {
    this.limits = { ...BOARD_LIMITS, ...limits };
    this.boards = new Map();
  }

  /** The board for one goal. Reading or writing a board marks it recently used. */
  _board(userId, goalId, { create = false } = {}) {
    const key = `${required(userId, 'an owner')}\u0000${required(goalId, 'a goal')}`;
    let board = this.boards.get(key);
    if (board) {
      this.boards.delete(key);
      this.boards.set(key, board);
      return board;
    }
    if (!create) return null;
    board = { posts: [], nextSequence: 1, readers: new Map() };
    this.boards.set(key, board);
    while (this.boards.size > this.limits.boards) this.boards.delete(this.boards.keys().next().value);
    return board;
  }

  _append(board, fields) {
    const sequence = board.nextSequence++;
    const post = Object.freeze({
      id: `p${sequence}`,
      sequence,
      createdAt: new Date().toISOString(),
      ...fields,
      tokens: feedTokens(`${fields.authorTitle}\n${fields.text}`),
    });
    board.posts.push(post);
    this._trim(board);
    return post;
  }

  /** Oldest findings go first; a result is dropped only when no finding is left to drop. */
  _trim(board) {
    while (board.posts.length > this.limits.postsPerBoard) {
      const oldestFinding = board.posts.findIndex((post) => post.kind === 'finding');
      const [dropped] = board.posts.splice(oldestFinding === -1 ? 0 : oldestFinding, 1);
      for (const reader of board.readers.values()) reader.delivered.delete(dropped.id);
    }
  }

  /**
   * A note from a working task. A task repeating what it already posted gets
   * its earlier post back instead of a second copy.
   * @returns {{post: object, duplicate: boolean}}
   */
  addFinding({ userId, goalId, taskId, taskTitle, text, forTaskIds = [] }) {
    const board = this._board(userId, goalId, { create: true });
    const authorTaskId = required(taskId, 'an author task');
    const body = boundedText(text, this.limits.findingChars, 'finding');
    const comparable = contentTokens(body);
    const earlier = board.posts.find((post) => post.kind === 'finding' && post.authorTaskId === authorTaskId
      && (post.text === body || isNearDuplicate(comparable, contentTokens(post.text))));
    if (earlier) return { post: earlier, duplicate: true };
    const post = this._append(board, {
      kind: 'finding',
      authorTaskId,
      authorTitle: String(taskTitle || 'Untitled task'),
      text: body,
      files: Object.freeze([]),
      forTaskIds: Object.freeze([...new Set(forTaskIds.map(String))].filter((id) => id !== authorTaskId)),
      revision: null,
    });
    return { post, duplicate: false };
  }

  /**
   * What a completed task produced. A task has one result: a later one (a
   * re-run) replaces it as a new post, and the same one given again changes
   * nothing. Returns null when there is no text to post.
   */
  setResult({ userId, goalId, taskId, taskTitle, text, files = [], revision = null }) {
    if (typeof text !== 'string' || !text.trim()) return null;
    const board = this._board(userId, goalId, { create: true });
    const authorTaskId = required(taskId, 'an author task');
    const body = boundedText(text, this.limits.resultChars, 'result');
    const stamp = revision === null || revision === undefined ? null : String(revision);
    const index = board.posts.findIndex((post) => post.kind === 'result' && post.authorTaskId === authorTaskId);
    if (index !== -1) {
      const current = board.posts[index];
      if (current.text === body && (stamp === null || current.revision === null || current.revision === stamp)) return current;
      board.posts.splice(index, 1);
      for (const reader of board.readers.values()) reader.delivered.delete(current.id);
    }
    return this._append(board, {
      kind: 'result',
      authorTaskId,
      authorTitle: String(taskTitle || 'Untitled task'),
      text: body,
      files: Object.freeze((Array.isArray(files) ? files : []).filter((file) => typeof file === 'string' && file).slice(0, this.limits.filesPerPost)),
      forTaskIds: Object.freeze([]),
      revision: stamp,
    });
  }

  /** Every post on a goal's board, oldest first. */
  posts(userId, goalId) {
    return [...(this._board(userId, goalId)?.posts || [])];
  }

  find(userId, goalId, postId) {
    return this._board(userId, goalId)?.posts.find((post) => post.id === String(postId)) || null;
  }

  /** What one task has already been shown, and when it was last interrupted. */
  reader(userId, goalId, taskId) {
    const board = this._board(userId, goalId, { create: true });
    const key = required(taskId, 'a reader task');
    if (!board.readers.has(key)) board.readers.set(key, { delivered: new Set(), lastDeliveryRound: 0, rounds: 0 });
    return board.readers.get(key);
  }

  close(userId, goalId) {
    return this.boards.delete(`${userId}\u0000${goalId}`);
  }
}

export const goalBoard = new GoalBoard();
