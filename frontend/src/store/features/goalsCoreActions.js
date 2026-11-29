import { API_CONFIG } from '@/tt.config.js';
import { activeTimeouts } from './goalsHelpers.js';

export const goalsCoreActions = {
  async fetchGoals({ commit, state, dispatch }) {
    // Request deduplication - prevent duplicate concurrent calls
    if (state.isFetchingGoals) {
      return;
    }

    // Cache for 5 minutes (increased from no cache)
    const now = Date.now();
    if (state.lastFetchTime && now - state.lastFetchTime < 5 * 60 * 1000 && state.goals.length > 0) {
      return;
    }

    commit('SET_FETCHING_GOALS', true);
    commit('SET_LOADING', true);
    commit('SET_ERROR', null);

    try {
      const token = localStorage.getItem('token');
      if (!token) {
        throw new Error('No authentication token found');
      }

      const response = await fetch(`${API_CONFIG.BASE_URL}/goals`, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });

      if (!response.ok) throw new Error('Failed to fetch goals');

      const data = await response.json();

      // Backend returns goals data
      const goals = data.goals || [];

      commit('SET_GOALS', goals);

      // Start monitoring for executing/paused goals
      for (const goal of goals) {
        if (['executing', 'paused'].includes(goal.status)) {
          dispatch('monitorGoalProgress', goal.id);
        }
      }
    } catch (error) {
      console.error('Error fetching goals:', error);
      commit('SET_ERROR', error.message);
    } finally {
      commit('SET_LOADING', false);
      commit('SET_FETCHING_GOALS', false);
    }
  },

  // Skinny variant — hits /api/goals/summary (no world_state). Populates
  // its own state slot so it never clobbers state.goals (which the goals
  // screen expects to have world_state). Use this from boot prewarm and
  // from any widget that only needs name/status/progress.
  async fetchGoalsSummary({ commit, state }) {
    if (state.isFetchingGoalsSummary) return;

    const now = Date.now();
    if (
      state.goalsSummaryLastFetchTime &&
      now - state.goalsSummaryLastFetchTime < 5 * 60 * 1000 &&
      state.goalsSummary.length > 0
    ) {
      return;
    }

    commit('SET_FETCHING_GOALS_SUMMARY', true);
    try {
      const token = localStorage.getItem('token');
      if (!token) return;

      const response = await fetch(`${API_CONFIG.BASE_URL}/goals/summary`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!response.ok) throw new Error('Failed to fetch goals summary');

      const data = await response.json();
      commit('SET_GOALS_SUMMARY', data.goals || []);
    } catch (error) {
      console.error('Error fetching goals summary:', error);
    } finally {
      commit('SET_FETCHING_GOALS_SUMMARY', false);
    }
  },

  async createGoal(
    { commit, rootState },
    { text, priority = 'medium', maxIterations, title, description, successCriteria, provider: providerOverride, model: modelOverride },
  ) {
    commit('SET_CREATING_GOAL', true);
    commit('SET_ERROR', null);

    try {
      const token = localStorage.getItem('token');
      if (!token) {
        throw new Error('No authentication token found');
      }

      // Allow the caller to override provider/model; otherwise fall back to the user's selection.
      const provider = providerOverride ?? rootState.aiProvider?.selectedProvider ?? null;
      const model = modelOverride ?? rootState.aiProvider?.selectedModel ?? null;

      const response = await fetch(`${API_CONFIG.BASE_URL}/goals/create`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          text,
          priority,
          provider,
          model,
          ...(maxIterations ? { maxIterations } : {}),
          ...(title ? { title } : {}),
          ...(description ? { description } : {}),
          ...(successCriteria ? { success_criteria: successCriteria } : {}),
        }),
      });

      if (!response.ok) {
        // Keep the server's explanation (e.g. which model could not be reached)
        // instead of a generic failure; no goal was created.
        let body = null;
        try { body = await response.json(); } catch { /* not JSON */ }
        const failure = new Error(body?.error || `Failed to create goal (HTTP ${response.status})`);
        Object.assign(failure, {
          status: response.status,
          code: body?.code || null,
          provider: body?.provider || null,
          model: body?.model || null,
          retryable: body?.retryable === true,
        });
        throw failure;
      }

      const data = await response.json();

      // Add goal to local state
      const newGoal = {
        id: data.goal.goalId,
        title: data.goal.title,
        description: data.goal.description,
        status: 'planning',
        priority,
        max_iterations: maxIterations,
        created_at: new Date().toISOString(),
        tasks: data.goal.tasks || [],
        task_count: data.goal.tasks?.length || 0,
        completed_tasks: 0,
        provider: data.agent?.provider || provider,
        model: data.agent?.model || model,
      };

      commit('ADD_GOAL', newGoal);

      return newGoal;
    } catch (error) {
      console.error('Error creating goal:', error);
      commit('SET_ERROR', error.message);
      throw error;
    } finally {
      commit('SET_CREATING_GOAL', false);
    }
  },

  async executeGoal({ commit, dispatch, rootState }, goalId) {
    try {
      const token = localStorage.getItem('token');
      if (!token) {
        throw new Error('No authentication token found');
      }

      // Get user's configured provider and model from aiProvider store
      const provider = rootState.aiProvider?.selectedProvider || null;
      const model = rootState.aiProvider?.selectedModel || null;

      const response = await fetch(`${API_CONFIG.BASE_URL}/goals/${goalId}/execute`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          provider,
          model,
        }),
      });

      if (!response.ok) throw new Error('Failed to execute goal');

      const data = await response.json();

      // Update goal status with provider info
      commit('UPDATE_GOAL', {
        id: goalId,
        status: 'executing',
        provider: data.agent?.provider || provider,
        model: data.agent?.model || model,
      });

      // Start monitoring progress
      dispatch('monitorGoalProgress', goalId);
    } catch (error) {
      console.error('Error executing goal:', error);
      commit('SET_ERROR', error.message);
      throw error;
    }
  },

  async pauseGoal({ commit, dispatch }, goalId) {
    try {
      const token = localStorage.getItem('token');
      if (!token) {
        throw new Error('No authentication token found');
      }

      const response = await fetch(`${API_CONFIG.BASE_URL}/goals/${goalId}/pause`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });

      if (!response.ok) throw new Error('Failed to pause goal');

      commit('UPDATE_GOAL', { id: goalId, status: 'paused' });
      commit('REMOVE_GOAL_SUBSCRIPTION', goalId);
    } catch (error) {
      console.error('Error pausing goal:', error);
      commit('SET_ERROR', error.message);
      throw error;
    }
  },

  async resumeGoal({ commit, dispatch, rootState }, goalId) {
    try {
      const token = localStorage.getItem('token');
      if (!token) {
        throw new Error('No authentication token found');
      }

      const provider = rootState.aiProvider?.selectedProvider || null;
      const model = rootState.aiProvider?.selectedModel || null;

      const response = await fetch(`${API_CONFIG.BASE_URL}/goals/${goalId}/resume`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ provider, model }),
      });

      if (!response.ok) throw new Error('Failed to resume goal');

      commit('UPDATE_GOAL', { id: goalId, status: 'executing' });
      dispatch('monitorGoalProgress', goalId);
    } catch (error) {
      console.error('Error resuming goal:', error);
      commit('SET_ERROR', error.message);
      throw error;
    }
  },

  async deleteGoal({ commit }, goalId) {
    try {
      const token = localStorage.getItem('token');
      if (!token) {
        throw new Error('No authentication token found');
      }

      const response = await fetch(`${API_CONFIG.BASE_URL}/goals/${goalId}`, {
        method: 'DELETE',
        credentials: 'include',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });

      if (!response.ok) throw new Error('Failed to delete goal');

      commit('REMOVE_GOAL_SUBSCRIPTION', goalId);
      commit('REMOVE_GOAL', goalId);
    } catch (error) {
      console.error('Error deleting goal:', error);
      commit('SET_ERROR', error.message);
      throw error;
    }
  },

  async fetchGoalTasks({ commit }, goalId) {
    try {
      const token = localStorage.getItem('token');
      if (!token) throw new Error('No authentication token found');
      const response = await fetch(API_CONFIG.BASE_URL + '/goals/' + encodeURIComponent(goalId), {
        headers: { Authorization: 'Bearer ' + token },
      });
      if (!response.ok) throw new Error('Could not load goal (' + response.status + ')');
      const data = await response.json();
      const goal = data.goal || data;
      if (!goal || goal.id !== goalId || !Array.isArray(goal.tasks)) throw new Error('Invalid goal detail response');
      commit('UPDATE_GOAL', { ...goal, id: goalId });
      return goal;
    } catch (error) {
      console.error('Error fetching goal tasks:', error);
      throw error;
    }
  },

  monitorGoalProgress({ commit, getters, state }, goalId) {
    // Don't start monitoring if already monitoring
    if (getters.goalStatusSubscriptions?.has?.(goalId)) {
      return;
    }

    // Check if page is visible to avoid unnecessary polling
    const isPageVisible = () => !document.hidden;

    // Adaptive polling interval based on goal status
    const getPollingInterval = (status) => {
      if (['completed', 'failed', 'stopped'].includes(status)) return null;
      if (status === 'executing') return 5000; // 5 seconds for active goals
      return 10000; // 10 seconds for other statuses
    };

    let currentInterval = 5000; // Start with 5 seconds
    let pollTimeout;

    const pollGoalStatus = async () => {
      try {
        // Skip polling if page is not visible
        if (!isPageVisible()) {
          pollTimeout = setTimeout(pollGoalStatus, currentInterval * 2); // Double interval when hidden
          return;
        }

        const token = localStorage.getItem('token');
        if (!token) {
          commit('REMOVE_GOAL_SUBSCRIPTION', goalId);
          return;
        }

        // Check cache first to avoid duplicate requests
        const cacheKey = `goal_${goalId}_status`;
        const cachedData = state.requestCache.get(cacheKey);
        const now = Date.now();

        if (cachedData && now - cachedData.timestamp < 2000) {
          // 2 second cache
          // Use cached data and schedule next poll
          const nextInterval = getPollingInterval(cachedData.data.status);
          if (nextInterval) {
            pollTimeout = setTimeout(pollGoalStatus, nextInterval);
          }
          return;
        }

        // Fetch status data with timeout
        const controller = new AbortController();
        const timeoutId = setTimeout(() => {
          controller.abort();
          activeTimeouts.delete(timeoutId);
        }, 10000); // 10 second timeout
        activeTimeouts.add(timeoutId);

        const statusResponse = await fetch(`${API_CONFIG.BASE_URL}/goals/${goalId}/status`, {
          credentials: 'include',
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        });

        clearTimeout(timeoutId);
        activeTimeouts.delete(timeoutId);

        if (!statusResponse.ok) {
          console.error(`[Goals] Failed to fetch status for goal ${goalId}: ${statusResponse.status}`);
          commit('REMOVE_GOAL_SUBSCRIPTION', goalId);
          return;
        }

        const status = await statusResponse.json();

        // Cache the response
        state.requestCache.set(cacheKey, {
          data: status,
          timestamp: now,
        });

        // Update goal in state
        const updateData = {
          id: goalId,
          status: status.status,
          progress: status.progress,
          currentTasks: status.currentTasks,
        };

        // Update tasks if available
        if (status.tasks) {
          updateData.completed_tasks = status.tasks.completed;
          updateData.task_count = status.tasks.total;
        }

        // Update individual task details
        if (status.allTasks) {
          updateData.tasks = status.allTasks;

          // Also hydrate goalTaskProgress for the widget
          commit('INIT_GOAL_TASK_COUNT', { goalId, total: status.allTasks.length });
          for (const task of status.allTasks) {
            commit('SET_GOAL_TASK_PROGRESS', {
              goalId,
              taskId: task.id,
              title: task.title,
              status: task.status,
              agentName: task.agent_name || null,
            });
          }
        }

        commit('UPDATE_GOAL', updateData);

        // Determine next polling interval
        currentInterval = getPollingInterval(status.status);

        // Stop monitoring if goal is complete
        if (!currentInterval || ['completed', 'failed', 'stopped'].includes(status.status)) {
          // Fetch evaluation if goal completed or validated
          if (['completed', 'validated', 'needs_review'].includes(status.status)) {
            try {
              const evaluation = await fetch(`${API_CONFIG.BASE_URL}/goals/${goalId}/evaluation`, {
                credentials: 'include',
                headers: { Authorization: `Bearer ${token}` },
              });

              if (evaluation.ok) {
                const evalData = await evaluation.json();
                commit('UPDATE_GOAL', {
                  id: goalId,
                  evaluation: evalData,
                });
              }
            } catch (evalError) {
              console.log(`[Goals] No evaluation available yet for goal ${goalId}`);
            }
          }

          commit('REMOVE_GOAL_SUBSCRIPTION', goalId);
          return;
        }

        // Schedule next poll
        pollTimeout = setTimeout(pollGoalStatus, currentInterval);
      } catch (error) {
        if (error.name === 'AbortError') {
          console.warn(`[Goals] Request timeout for goal ${goalId}`);
        } else {
          console.error(`Error monitoring goal ${goalId} progress:`, error);
        }

        // Retry with exponential backoff on error
        const retryInterval = Math.min(currentInterval * 2, 30000); // Max 30 seconds
        pollTimeout = setTimeout(pollGoalStatus, retryInterval);
      }
    };

    // Start polling
    pollGoalStatus();

    // Store the cleanup function instead of interval ID
    const cleanup = () => {
      if (pollTimeout) {
        clearTimeout(pollTimeout);
        pollTimeout = null;
      }
    };

    commit('ADD_GOAL_SUBSCRIPTION', { goalId, subscription: cleanup });
  },

  getFilteredTasks({}, { tasks, filter }) {
    if (!tasks) return [];
    if (filter === 'all') return tasks;
    return tasks.filter((task) => task.status === filter);
  },

  clearAllSubscriptions({ commit }) {
    commit('CLEAR_ALL_SUBSCRIPTIONS');
  },

  async refreshGoalStatus({ commit, dispatch }, goalId) {
    try {
      const token = localStorage.getItem('token');
      if (!token) {
        throw new Error('No authentication token found');
      }

      const response = await fetch(`${API_CONFIG.BASE_URL}/goals/${goalId}/status`, {
        credentials: 'include',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });

      if (!response.ok) {
        console.error(`[Goals] Failed to refresh status for goal ${goalId}: ${response.status}`);
        return;
      }

      const status = await response.json();

      // Update goal in state
      const updateData = {
        id: goalId,
        status: status.status,
        progress: status.progress,
        currentTasks: status.currentTasks,
      };

      // Update tasks if available
      if (status.tasks) {
        updateData.completed_tasks = status.tasks.completed;
        updateData.task_count = status.tasks.total;
      }

      // Update individual task details
      if (status.allTasks) {
        updateData.tasks = status.allTasks;
      }

      commit('UPDATE_GOAL', updateData);

      // Start monitoring if goal is still executing
      if (status.status === 'executing') {
        dispatch('monitorGoalProgress', goalId);
      }

      return status;
    } catch (error) {
      console.error(`Error refreshing goal ${goalId} status:`, error);
      throw error;
    }
  },

  async updateTaskStatus({ commit, getters }, { goalId, taskId, status, progress, output, error }) {
    try {
      const goal = getters.getGoalById(goalId);
      if (!goal || !goal.tasks) return;

      // Find and update the specific task
      const updatedTasks = goal.tasks.map((task) => {
        if (task.id === taskId || task.task_id === taskId) {
          return {
            ...task,
            status,
            progress: progress !== undefined ? progress : task.progress,
            output: output !== undefined ? output : task.output,
            error: error !== undefined ? error : task.error,
            updated_at: new Date().toISOString(),
          };
        }
        return task;
      });

      // Calculate overall goal progress
      const completedTasks = updatedTasks.filter((task) => task.status === 'completed').length;
      const totalTasks = updatedTasks.length;
      const goalProgress = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;

      // Determine goal status based on task statuses
      let goalStatus = goal.status;
      if (completedTasks === totalTasks && totalTasks > 0) {
        goalStatus = 'completed';
      } else if (updatedTasks.some((task) => task.status === 'failed')) {
        goalStatus = 'failed';
      } else if (updatedTasks.some((task) => task.status === 'running')) {
        goalStatus = 'executing';
      }

      // Update the goal with new task data
      commit('UPDATE_GOAL', {
        id: goalId,
        tasks: updatedTasks,
        progress: goalProgress,
        completed_tasks: completedTasks,
        task_count: totalTasks,
        status: goalStatus,
      });
    } catch (error) {
      console.error('Error updating task status:', error);
    }
  },
};
