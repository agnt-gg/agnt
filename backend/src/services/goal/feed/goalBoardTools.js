// The two tools a goal task has for its goal's board (GoalBoard.js):
// goal_board_post to tell the other tasks something, goal_board_read to look
// for what the feed did not bring (TaskFeed.js). TaskOrchestrator offers them
// to a task working on a goal and names the calling task on the tool context.

import { registerPort } from '../../../utils/runtimePorts.js';
import { goalBoard } from './GoalBoard.js';
import { feedTokens, createWeights, coverage, selectPassages } from './feedRanking.js';

const READ_DEFAULT = 5;
const READ_MAX = 10;
const EXCERPT_CHARS = 700;

export function getGoalBoardToolSchemas() {
  return [
    {
      type: 'function',
      function: {
        name: 'goal_board_post',
        description:
          'Tell the other tasks on this goal something they need: a decision you made, an interface or file you created, a dead end, a blocker. ' +
          'Post the fact as soon as you have it, in a sentence or two, with the names and paths that matter. ' +
          'Do not post progress updates or your final result (your result is shared automatically when you finish).',
        parameters: {
          type: 'object',
          properties: {
            text: { type: 'string', description: 'The fact, self-contained: another task reads it without your context.' },
            for_task: { type: 'string', description: 'Optional. Title of the one task that must see this now. Omit to let each task\'s feed decide.' },
          },
          required: ['text'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'goal_board_read',
        description:
          'Look at this goal\'s board: what the other tasks have posted and produced. ' +
          'Give `query` to search it, `post_id` (like "p4") to read one post in full, or neither to see the newest posts. ' +
          'Posts relevant to your task already arrive on their own; use this for anything they did not cover.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'What you are looking for, in a few words.' },
            post_id: { type: 'string', description: 'A post id from the board, e.g. "p4".' },
            limit: { type: 'integer', description: `How many posts to return (default ${READ_DEFAULT}, max ${READ_MAX}).` },
          },
          required: [],
        },
      },
    },
  ];
}

const GOAL_BOARD_TOOL_NAMES = new Set(getGoalBoardToolSchemas().map((schema) => schema.function.name));
export const isGoalBoardTool = (name) => GOAL_BOARD_TOOL_NAMES.has(name);

/** The other task a title or id names, when exactly one fits. */
function findTask(otherTasks, wanted) {
  const name = String(wanted || '').trim().toLowerCase();
  if (!name) return null;
  const byId = otherTasks.find((task) => task.id.toLowerCase() === name);
  if (byId) return byId;
  const exact = otherTasks.filter((task) => task.title.trim().toLowerCase() === name);
  if (exact.length === 1) return exact[0];
  const partial = otherTasks.filter((task) => task.title.toLowerCase().includes(name));
  return partial.length === 1 ? partial[0] : null;
}

const summaryOf = (post, text) => ({
  id: post.id,
  kind: post.kind,
  from: post.authorTitle,
  posted_at: post.createdAt,
  text,
  ...(post.files.length > 0 ? { files: [...post.files] } : {}),
});

function postFinding(board, userId, goalTask, args) {
  const otherTasks = Array.isArray(goalTask.otherTasks) ? goalTask.otherTasks : [];
  const target = args.for_task ? findTask(otherTasks, args.for_task) : null;
  const { post, duplicate } = board.addFinding({
    userId,
    goalId: goalTask.goalId,
    taskId: goalTask.taskId,
    taskTitle: goalTask.taskTitle,
    text: args.text,
    forTaskIds: target ? [target.id] : [],
  });
  return {
    success: true,
    post_id: post.id,
    ...(duplicate ? { note: 'You already posted this; the earlier post stands.' } : {}),
    ...(args.for_task && !target ? { note: `No single task here is titled "${args.for_task}", so this was posted for every task's feed to judge.` } : {}),
    ...(target && !duplicate ? { delivered_to: target.title } : {}),
  };
}

function readBoard(board, userId, goalTask, args) {
  const posts = board.posts(userId, goalTask.goalId);
  const reader = board.reader(userId, goalTask.goalId, goalTask.taskId);

  if (args.post_id) {
    const post = board.find(userId, goalTask.goalId, String(args.post_id).trim());
    if (!post) return { success: false, error: `No post "${args.post_id}" on this goal's board.` };
    reader.delivered.add(post.id);
    return { success: true, post: summaryOf(post, post.text) };
  }

  const wanted = Number.isInteger(args.limit) ? args.limit : READ_DEFAULT;
  const limit = Math.max(1, Math.min(READ_MAX, wanted));
  const weights = createWeights(posts.map((post) => post.tokens));
  const query = typeof args.query === 'string' ? args.query.trim() : '';

  if (!query) {
    const newest = posts.filter((post) => post.authorTaskId !== goalTask.taskId).slice(-limit).reverse();
    return { success: true, total_posts: posts.length, posts: newest.map((post) => summaryOf(post, selectPassages(post.text, new Set(), weights, EXCERPT_CHARS))) };
  }

  const queryTokens = feedTokens(query);
  const matches = posts
    .map((post) => ({ post, score: coverage(queryTokens, post.tokens, weights) }))
    .filter((match) => match.score > 0)
    // Equal matches: the post that is about less else comes first, then the newer one.
    .sort((a, b) => b.score - a.score || a.post.tokens.size - b.post.tokens.size || b.post.sequence - a.post.sequence)
    .slice(0, limit);
  for (const { post } of matches) if (post.text.length <= EXCERPT_CHARS) reader.delivered.add(post.id);
  return {
    success: true,
    total_posts: posts.length,
    posts: matches.map(({ post }) => summaryOf(post, selectPassages(post.text, queryTokens, weights, EXCERPT_CHARS))),
    ...(matches.length === 0 ? { note: 'Nothing on the board matches that. Try other words, or omit `query` to see the newest posts.' } : {}),
    ...(matches.some(({ post }) => post.text.length > EXCERPT_CHARS) ? { hint: 'Longer posts are excerpted; pass post_id to read one in full.' } : {}),
  };
}

export function executeGoalBoardTool(toolName, args, context = {}, { board = goalBoard } = {}) {
  if (!isGoalBoardTool(toolName)) return { success: false, error: `Unknown goal board tool: ${toolName}` };
  const goalTask = context?.goalTask;
  const userId = context?.userId;
  if (!userId || !goalTask?.goalId || !goalTask?.taskId) {
    return { success: false, error: 'The goal board is only available to a task that is working on a goal.' };
  }
  try {
    return toolName === 'goal_board_post'
      ? postFinding(board, userId, goalTask, args || {})
      : readBoard(board, userId, goalTask, args || {});
  } catch (error) {
    if (error?.code !== 'GOAL_BOARD_INVALID') throw error;
    return { success: false, error: error.message };
  }
}

// The tool dispatcher (orchestrator/tools.js) reaches these through the port.
registerPort('goal.boardTools', { handles: isGoalBoardTool, execute: executeGoalBoardTool });
