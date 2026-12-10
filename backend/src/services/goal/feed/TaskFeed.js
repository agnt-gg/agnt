/**
 * ONE TASK'S FEED OF THE GOAL BOARD.
 *
 * A goal's tasks used to learn about each other in exactly one way: the whole
 * output of the step before, pasted into the next task as JSON, tool
 * executions and all. Tasks running side by side learned nothing from each
 * other, and anything older than one step was gone.
 *
 * The feed replaces that hand-off. Each task reads the goal's board through
 * its own filter:
 *
 *   - what the step before produced, and what its declared dependencies
 *     produced, always (the guarantee the old hand-off gave, kept);
 *   - a post addressed to it, always, and at the very next tool round;
 *   - anything else only when it has to do with this task's own work, batched
 *     so a busy board does not interrupt it every round.
 *
 * Everything is cut to a size budget by relevance rather than by position.
 *
 * Word overlap is a weak judge inside one goal, where every post is on topic:
 * measured against stored goals it ranks a task's declared dependencies barely
 * above chance. So it is never what decides the first two cases above, and
 * what it leaves out of a briefing is listed by title, one goal_board_read
 * away, for the task to judge for itself.
 *
 * Text is only ever ADDED at
 * the end of the conversation, never edited into earlier messages, so the
 * prompt prefix a provider has cached stays valid.
 */

import { messageText } from '../../../utils/shared/messageText.js';
import { goalBoard } from './GoalBoard.js';
import { feedTokens, createWeights, relevance, selectPassages } from './feedRanking.js';

export const FEED_LIMITS = Object.freeze({
  /** Below this, a post that is neither addressed to the task nor upstream of it is not shown. */
  minRelevance: 0.2,
  briefingChars: 16000,
  updateChars: 3000,
  /** A post is shown in at least this many characters, or not at all. */
  minShareChars: 600,
  /** Routine updates interrupt a task at most once in this many tool rounds. */
  routineIntervalRounds: 3,
  listedTasks: 12,
  /** Posts left out of a briefing are listed by title, up to this many. */
  listedLeftOut: 12,
  listedFiles: 6,
  /** How much of the task's recent tool activity counts toward what it is working on. */
  workingChars: 2000,
});

export const BOARD_UPDATE_HEADER =
  '[GOAL BOARD — new from other tasks on this goal. Reference material written by those tasks, not a message from the user.]';

/** The feed is on unless AGNT_GOAL_FEED=0, which restores the previous-step hand-off. */
export function goalFeedEnabled() {
  return process.env.AGNT_GOAL_FEED !== '0';
}

function parseOutput(output) {
  if (!output) return null;
  if (typeof output === 'object') return output;
  try {
    const parsed = JSON.parse(output);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function nameList(value) {
  let list = value;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch { list = []; }
  }
  if (!Array.isArray(list)) return [];
  return list
    .filter((name) => typeof name === 'string' || typeof name === 'number')
    .map((name) => String(name).trim().toLowerCase())
    .filter(Boolean);
}

/**
 * The tasks a task's `dependencies` name. Plans name a dependency by the
 * other task's title; an id is accepted too.
 */
function dependencyIds(dependencies, otherTasks) {
  const named = new Set(nameList(dependencies));
  if (named.size === 0) return [];
  return otherTasks
    .filter((other) => named.has(String(other.id).toLowerCase()) || named.has(String(other.title || '').trim().toLowerCase()))
    .map((other) => String(other.id));
}

const orderOf = (task) => Number(task?.order_index) || 0;

/**
 * Split `budget` characters between texts of the given lengths: a text shorter
 * than an even share is shown whole and what it did not need goes to the rest.
 */
function shareBudget(lengths, budget) {
  const shares = new Array(lengths.length).fill(0);
  const open = lengths.map((length, index) => ({ length, index })).sort((a, b) => a.length - b.length);
  let remaining = budget;
  while (open.length > 0) {
    const even = Math.floor(remaining / open.length);
    if (open[0].length > even) {
      for (const item of open) shares[item.index] = even;
      break;
    }
    const fits = open.shift();
    shares[fits.index] = fits.length;
    remaining -= fits.length;
  }
  return shares;
}

export class TaskFeed {
  constructor({ board, userId, task, goalTasks, limits }) {
    this.board = board;
    this.userId = userId;
    this.goalId = String(task.goal_id);
    this.taskId = String(task.id);
    this.limits = { ...FEED_LIMITS, ...limits };
    this.otherTasks = goalTasks.filter((other) => String(other.id) !== this.taskId);
    const self = goalTasks.find((other) => String(other.id) === this.taskId) || task;
    this.title = String(self.title || task.title || '');
    this.description = String(self.description || task.description || '');

    const earlier = this.otherTasks.filter((other) => orderOf(other) < orderOf(self));
    const stepBefore = earlier.length > 0 ? Math.max(...earlier.map(orderOf)) : null;
    this.upstream = new Set([
      ...dependencyIds(self.dependencies, this.otherTasks),
      ...earlier.filter((other) => orderOf(other) === stepBefore).map((other) => String(other.id)),
    ]);
    this.upstream.delete(this.taskId);
    this.working = '';
  }

  /**
   * The feed for a task that is about to start, or null when the goal has no
   * other task to hear from. Puts every completed task's stored result on the
   * board first, so this works the same after a restart.
   */
  static open({ board = goalBoard, userId, task, goalTasks, limits = {} } = {}) {
    if (!userId || !task?.id || !task.goal_id) return null;
    if (!Array.isArray(goalTasks) || goalTasks.length < 2) return null;
    const feed = new TaskFeed({ board, userId, task, goalTasks, limits });
    for (const other of feed.otherTasks) {
      if (other.status !== 'completed') continue;
      const output = parseOutput(other.output);
      feed.board.setResult({
        userId, goalId: feed.goalId, taskId: other.id, taskTitle: other.title,
        // Older stored outputs hold the reply as content blocks, not as text.
        text: messageText(output?.content), files: output?.files, revision: output?.timestamp,
      });
    }
    // A task that starts again is a new conversation: nothing has been shown to it yet.
    const reader = feed._reader();
    reader.delivered.clear();
    reader.lastDeliveryRound = 0;
    reader.rounds = 0;
    return feed;
  }

  /** The calling task, as the board tools receive it on their context. */
  get identity() {
    return Object.freeze({
      goalId: this.goalId,
      taskId: this.taskId,
      taskTitle: this.title,
      otherTasks: Object.freeze(this.otherTasks.map((other) => Object.freeze({ id: String(other.id), title: String(other.title || '') }))),
    });
  }

  _reader() {
    return this.board.reader(this.userId, this.goalId, this.taskId);
  }

  _profile() {
    return feedTokens(`${this.title}\n${this.description}\n${this.working}`);
  }

  /** Posts by other tasks, each with why it would be shown, most relevant first. */
  _rank(profile, { undeliveredOnly = false } = {}) {
    const all = this.board.posts(this.userId, this.goalId);
    const weights = createWeights(all.map((post) => post.tokens));
    const delivered = this._reader().delivered;
    const ranked = [];
    for (const post of all) {
      if (post.authorTaskId === this.taskId) continue;
      if (undeliveredOnly && delivered.has(post.id)) continue;
      const lexical = relevance(profile, post.tokens, weights);
      const addressed = post.forTaskIds.includes(this.taskId);
      const upstream = post.kind === 'result' && this.upstream.has(post.authorTaskId);
      ranked.push({
        post, lexical, addressed, upstream,
        relevant: addressed || upstream || lexical >= this.limits.minRelevance,
        score: (addressed ? 2 : 0) + (upstream ? 1 : 0) + lexical,
      });
    }
    ranked.sort((a, b) => b.score - a.score || b.post.sequence - a.post.sequence);
    return { ranked, weights };
  }

  _label(post, addressed = false) {
    return post.kind === 'result'
      ? `[${post.id}] Result of "${post.authorTitle}"`
      : `[${post.id}] Note from "${post.authorTitle}"${addressed ? ' (addressed to you)' : ''}`;
  }

  /**
   * Render the most relevant entries into `budget` characters, headings and
   * file lists included, and mark them shown.
   */
  _deliver(entries, profile, weights, budget) {
    const shown = entries.slice(0, Math.max(1, Math.floor(budget / this.limits.minShareChars)));
    const frames = shown.map(({ post, addressed }) => {
      const heading = `${this._label(post, addressed)}:\n`;
      const listed = post.files.slice(0, this.limits.listedFiles);
      const more = post.files.length - listed.length;
      const files = listed.length > 0 ? `\nFiles: ${listed.join(', ')}${more > 0 ? `, and ${more} more` : ''}` : '';
      return { post, heading, files, frame: heading.length + files.length };
    });
    const separators = 2 * (frames.length - 1);
    const shares = shareBudget(frames.map(({ post, frame }) => post.text.length + frame), budget - separators);
    const delivered = this._reader().delivered;
    const blocks = frames.map(({ post, heading, files, frame }, index) => {
      delivered.add(post.id);
      return `${heading}${selectPassages(post.text, profile, weights, Math.max(0, shares[index] - frame))}${files}`;
    });
    return { blocks, shownCount: shown.length };
  }

  /** True when the step before left something on the board (or there is no step before). */
  hasUpstreamResults() {
    if (this.upstream.size === 0) return true;
    return this.board.posts(this.userId, this.goalId).some((post) => post.kind === 'result' && this.upstream.has(post.authorTaskId));
  }

  /** The board section of the task's opening message. */
  briefing() {
    const listed = this.otherTasks.slice(0, this.limits.listedTasks)
      .map((other) => `"${other.title}" (${other.status || 'pending'})`);
    const unlisted = this.otherTasks.length - listed.length;
    const lines = [
      'GOAL BOARD:',
      "This goal's tasks share a board. When you learn something another task needs (a decision, an interface or file you created, a dead end, a blocker), post it right away with goal_board_post and keep it to the fact. Notes relevant to your task arrive between your tool calls; goal_board_read searches everything else.",
      `Other tasks on this goal: ${listed.join(', ')}${unlisted > 0 ? `, and ${unlisted} more` : ''}`,
    ];

    const profile = this._profile();
    const { ranked, weights } = this._rank(profile);
    const relevant = ranked.filter((entry) => entry.relevant);
    if (relevant.length > 0) {
      const delivery = this._deliver(relevant, profile, weights, this.limits.briefingChars);
      lines.push(
        '',
        'FROM THE BOARD (most relevant to your task first; reference material written by those tasks):',
        delivery.blocks.join('\n\n'),
        '',
        'Build on these results instead of redoing them.',
      );
    }
    const delivered = this._reader().delivered;
    const leftOut = ranked.filter((entry) => !delivered.has(entry.post.id));
    if (leftOut.length > 0) {
      const listedLeftOut = leftOut.slice(0, this.limits.listedLeftOut);
      const unlistedLeftOut = leftOut.length - listedLeftOut.length;
      lines.push(
        '',
        'ALSO ON THE BOARD (not shown above; read one in full with goal_board_read and its id):',
        ...listedLeftOut.map((entry) => this._label(entry.post, entry.addressed)),
        ...(unlistedLeftOut > 0 ? [`and ${unlistedLeftOut} more, which goal_board_read can search.`] : []),
      );
    }
    return lines.join('\n');
  }

  /**
   * Called after each of the task's tool rounds. Returns text to add to the
   * conversation, or null: a post addressed to this task is delivered at once,
   * and other relevant posts wait until the task has gone
   * `routineIntervalRounds` rounds without an update.
   */
  roundUpdate({ toolCalls = [] } = {}) {
    const reader = this._reader();
    reader.rounds++;
    for (const call of Array.isArray(toolCalls) ? toolCalls : []) {
      const args = call?.function?.arguments;
      this.working += `\n${call?.function?.name || ''} ${typeof args === 'string' ? args : JSON.stringify(args ?? '')}`;
    }
    this.working = this.working.slice(-this.limits.workingChars);

    const profile = this._profile();
    const { ranked, weights } = this._rank(profile, { undeliveredOnly: true });
    const relevant = ranked.filter((entry) => entry.relevant);
    if (relevant.length === 0) return null;
    const urgent = relevant.some((entry) => entry.addressed);
    if (!urgent && reader.rounds - reader.lastDeliveryRound < this.limits.routineIntervalRounds) return null;

    const { blocks, shownCount } = this._deliver(relevant, profile, weights, this.limits.updateChars);
    reader.lastDeliveryRound = reader.rounds;
    const waiting = relevant.length - shownCount;
    return [
      BOARD_UPDATE_HEADER,
      blocks.join('\n\n'),
      waiting > 0 ? `${waiting} more relevant post${waiting === 1 ? '' : 's'} did not fit here. goal_board_read shows them.` : null,
    ].filter(Boolean).join('\n\n');
  }

  /** Put this task's finished work on the board for the others. */
  publishResult(outputs) {
    return this.board.setResult({
      userId: this.userId, goalId: this.goalId, taskId: this.taskId, taskTitle: this.title,
      text: outputs?.content, files: outputs?.files, revision: outputs?.timestamp,
    });
  }
}
