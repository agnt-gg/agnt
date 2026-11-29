import { clearAllTimeouts } from './goalsHelpers.js';
import { goalsCoreActions } from './goalsCoreActions.js';
import { goalsDetailActions } from './goalsDetailActions.js';


const state = {
  goals: [],
  isLoading: false,
  isCreatingGoal: false,
  error: null,
  goalStatusSubscriptions: new Map(), // Track monitoring intervals
  lastFetchTime: null, // Add caching timestamp
  requestCache: new Map(), // Cache for API responses
  isFetchingGoals: false, // Request deduplication flag
  // AGI Loop state
  iterations: {}, // goalId -> iteration[]
  liveIteration: {}, // goalId -> { iteration, phase, score }
  // Task-level progress
  goalTaskProgress: {}, // goalId -> { total, completed, running, failed, tasks: { taskId -> { title, status, agentName } } }
  // Skinny summary cache — populated by fetchGoalsSummary (which hits
  // /api/goals/summary, no world_state). Kept in a separate slot so it
  // doesn't clobber state.goals (which the goals screen expects to have
  // world_state on each row).
  goalsSummary: [],
  goalsSummaryLastFetchTime: null,
  isFetchingGoalsSummary: false,
};

const getters = {
  allGoals: (state) => state.goals,

  activeGoals: (state) => {
    return state.goals.filter((goal) => ['planning', 'executing', 'paused'].includes(goal.status));
  },

  completedGoals: (state) => {
    return state.goals.filter((goal) => goal.status === 'completed');
  },

  recentGoals: (state) => {
    return state.goals.filter((goal) => ['completed', 'failed', 'stopped'].includes(goal.status)).slice(0, 12); // Show last 12
  },

  goalsWithTasks: (state) => {
    return state.goals.filter((goal) => goal.tasks && goal.tasks.length > 0);
  },

  getGoalById: (state) => (id) => {
    return state.goals.find((goal) => goal.id === id);
  },

  isLoading: (state) => state.isLoading,
  isCreatingGoal: (state) => state.isCreatingGoal,
  error: (state) => state.error,

  getGoalProgress: (state) => (goal) => {
    if (goal.progress !== undefined) return goal.progress;
    if (!goal.task_count) return 0;
    return Math.round((goal.completed_tasks / goal.task_count) * 100);
  },

  getGoalTasksProgress: (state) => (goal) => {
    // First try to use the task_count and completed_tasks from the database
    if (goal.task_count !== undefined && goal.completed_tasks !== undefined) {
      return `${goal.completed_tasks}/${goal.task_count} tasks`;
    }

    // Fallback to calculating from tasks array if available
    if (goal.tasks && goal.tasks.length > 0) {
      const completed = goal.tasks.filter((t) => t.status === 'completed').length;
      return `${completed}/${goal.tasks.length} tasks`;
    }

    // Last resort - show 0/0 only if we truly have no task information
    return '0/0 tasks';
  },

  goalStatusSubscriptions: (state) => state.goalStatusSubscriptions,

  // AGI Loop getters
  getIterations: (state) => (goalId) => state.iterations[goalId] || [],
  getLiveIteration: (state) => (goalId) => state.liveIteration[goalId] || null,

  // Task progress getter
  getGoalTaskProgress: (state) => (goalId) => state.goalTaskProgress[goalId] || null,
};

function clearInactiveProgress(state, goal) {
  if (['needs_review','validated','completed','failed','error','stopped','paused','planning','pending'].includes(goal.status)) {
    const { [goal.id]: obsolete, ...rest } = state.liveIteration;
    state.liveIteration = rest;
  }
}

const mutations = {
  SET_LOADING(state, loading) {
    state.isLoading = loading;
  },

  SET_CREATING_GOAL(state, creating) {
    state.isCreatingGoal = creating;
  },

  SET_ERROR(state, error) {
    state.error = error;
  },

  SET_GOALS(state, goals) {
    state.goals = goals;
    goals.forEach(goal => clearInactiveProgress(state, goal));
  },

  SET_GOALS_SUMMARY(state, goals) {
    state.goalsSummary = goals;
    state.goalsSummaryLastFetchTime = Date.now();
  },

  SET_FETCHING_GOALS_SUMMARY(state, isFetching) {
    state.isFetchingGoalsSummary = isFetching;
  },

  ADD_GOAL(state, goal) {
    state.goals.unshift(goal);
  },

  UPDATE_GOAL(state, updatedGoal) {
    const index = state.goals.findIndex((goal) => goal.id === updatedGoal.id);
    if (index !== -1) {
      state.goals.splice(index, 1, { ...state.goals[index], ...updatedGoal });
    } else if (updatedGoal.status) {
      state.goals.push(updatedGoal);
    }
    clearInactiveProgress(state, updatedGoal);
  },

  REMOVE_GOAL(state, goalId) {
    const index = state.goals.findIndex((goal) => goal.id === goalId);
    if (index !== -1) {
      state.goals.splice(index, 1);
    }
  },

  ADD_GOAL_SUBSCRIPTION(state, { goalId, subscription }) {
    state.goalStatusSubscriptions.set(goalId, subscription);
  },

  REMOVE_GOAL_SUBSCRIPTION(state, goalId) {
    const subscription = state.goalStatusSubscriptions.get(goalId);
    if (subscription) {
      // Call the cleanup function instead of clearInterval
      if (typeof subscription === 'function') {
        subscription();
      } else {
        clearInterval(subscription);
      }
      state.goalStatusSubscriptions.delete(goalId);
    }
  },

  CLEAR_ALL_SUBSCRIPTIONS(state) {
    state.goalStatusSubscriptions.forEach((subscription) => {
      // Call the cleanup function instead of clearInterval
      if (typeof subscription === 'function') {
        subscription();
      } else {
        clearInterval(subscription);
      }
    });
    state.goalStatusSubscriptions.clear();
  },

  CLEAR_GOALS(state) {
    // Clear all subscriptions first
    state.goalStatusSubscriptions.forEach((subscription) => {
      if (typeof subscription === 'function') {
        subscription();
      } else {
        clearInterval(subscription);
      }
    });
    state.goalStatusSubscriptions.clear();

    // Clear all state
    state.goals = [];
    state.isLoading = false;
    state.isCreatingGoal = false;
    state.error = null;
    state.lastFetchTime = null;
    state.requestCache.clear();
    state.isFetchingGoals = false;
  },
  SET_FETCHING_GOALS(state, isFetching) {
    state.isFetchingGoals = isFetching;
  },

  // AGI Loop mutations
  SET_ITERATIONS(state, { goalId, iterations }) {
    state.iterations = { ...state.iterations, [goalId]: iterations };
  },

  SET_LIVE_ITERATION(state, { goalId, data }) {
    state.liveIteration = { ...state.liveIteration, [goalId]: data };
  },

  CLEAR_LIVE_ITERATION(state, goalId) {
    const { [goalId]: _, ...rest } = state.liveIteration;
    state.liveIteration = rest;
  },

  SET_GOAL_TASK_PROGRESS(state, { goalId, taskId, title, status, agentName, error }) {
    const existing = state.goalTaskProgress[goalId] || { total: 0, completed: 0, running: 0, failed: 0, tasks: {} };
    const tasks = { ...existing.tasks };

    // Track previous status to adjust counters
    const prev = tasks[taskId]?.status;

    tasks[taskId] = { title, status, agentName: agentName || tasks[taskId]?.agentName, error };

    // Recount from task statuses (most reliable)
    const taskList = Object.values(tasks);
    const progress = {
      total: taskList.length,
      completed: taskList.filter(t => t.status === 'completed').length,
      running: taskList.filter(t => t.status === 'running').length,
      failed: taskList.filter(t => t.status === 'failed').length,
      tasks,
    };

    state.goalTaskProgress = { ...state.goalTaskProgress, [goalId]: progress };
  },

  INIT_GOAL_TASK_COUNT(state, { goalId, total }) {
    if (!state.goalTaskProgress[goalId]) {
      state.goalTaskProgress = { ...state.goalTaskProgress, [goalId]: { total, completed: 0, running: 0, failed: 0, tasks: {} } };
    } else {
      const existing = state.goalTaskProgress[goalId];
      state.goalTaskProgress = { ...state.goalTaskProgress, [goalId]: { ...existing, total } };
    }
  },
};

const actions = {
  ...goalsCoreActions,
  ...goalsDetailActions,
};


export default {
  namespaced: true,
  state,
  getters,
  mutations,
  actions,
  // Add cleanup method
  cleanup() {
    clearAllTimeouts();
  },
};

