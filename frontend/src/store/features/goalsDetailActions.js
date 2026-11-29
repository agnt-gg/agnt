import { API_CONFIG } from '@/tt.config.js';

export const goalsDetailActions = {

  async fetchGoalArtifact({ commit }, { goalId, artifactKey }) {
    try {
      const token = localStorage.getItem('token');
      if (!token) {
        throw new Error('No authentication token found');
      }

      const response = await fetch(`${API_CONFIG.BASE_URL}/goals/${goalId}/artifacts/${artifactKey}`, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });

      if (!response.ok) {
        throw new Error(`Failed to fetch artifact: ${response.status}`);
      }

      const data = await response.json();
      return data.artifact;
    } catch (error) {
      console.error('Error fetching goal artifact:', error);
      throw error;
    }
  },

  async fetchGoalArtifactFiles({ commit }, goalId) {
    try {
      const token = localStorage.getItem('token');
      if (!token) {
        throw new Error('No authentication token found');
      }

      const response = await fetch(`${API_CONFIG.BASE_URL}/goals/${goalId}/artifact-files`, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });

      if (!response.ok) {
        throw new Error(`Failed to fetch artifact files: ${response.status}`);
      }

      const data = await response.json();
      return data;
    } catch (error) {
      console.error('Error fetching goal artifact files:', error);
      throw error;
    }
  },

  async fetchGoalArtifactFile({ commit }, { goalId, filename }) {
    try {
      const token = localStorage.getItem('token');
      if (!token) {
        throw new Error('No authentication token found');
      }

      const response = await fetch(`${API_CONFIG.BASE_URL}/goals/${goalId}/artifact-files/${filename}`, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });

      if (!response.ok) {
        throw new Error(`Failed to fetch artifact file: ${response.status}`);
      }

      const data = await response.json();
      return data;
    } catch (error) {
      console.error('Error fetching goal artifact file:', error);
      throw error;
    }
  },

  async fetchGoalArtifactFileContent({ commit }, { goalId, filename }) {
    try {
      const token = localStorage.getItem('token');
      if (!token) {
        throw new Error('No authentication token found');
      }

      const response = await fetch(`${API_CONFIG.BASE_URL}/goals/${goalId}/artifact-files/${filename}/content`, {
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
      });

      if (!response.ok) {
        // Try to get error details from response
        let errorMessage = `Failed to fetch artifact file content: ${response.status}`;
        try {
          const errorData = await response.json();
          errorMessage = errorData.error || errorMessage;
        } catch (parseError) {
          // If we can't parse the error response, check if it's HTML
          const responseText = await response.text();
          if (responseText.includes('<!DOCTYPE')) {
            errorMessage = 'Server returned HTML instead of JSON - possible authentication or routing issue';
          }
        }
        throw new Error(errorMessage);
      }

      const data = await response.json();
      return data;
    } catch (error) {
      console.error('Error fetching goal artifact file content:', error);
      throw error;
    }
  },

  async downloadGoalArtifactFile({ commit }, { goalId, filename }) {
    try {
      const token = localStorage.getItem('token');
      if (!token) {
        throw new Error('No authentication token found');
      }

      const response = await fetch(`${API_CONFIG.BASE_URL}/goals/${goalId}/artifact-files/${filename}/download`, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });

      if (!response.ok) {
        throw new Error(`Failed to download artifact file: ${response.status}`);
      }

      // Get the filename from the response headers or use the original filename
      const contentDisposition = response.headers.get('Content-Disposition');
      let downloadFilename = filename;

      if (contentDisposition) {
        const filenameMatch = contentDisposition.match(/filename="(.+)"/);
        if (filenameMatch) {
          downloadFilename = filenameMatch[1];
        }
      }

      // Create blob and download
      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = downloadFilename;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(a);

      return { success: true, filename: downloadFilename };
    } catch (error) {
      console.error('Error downloading goal artifact file:', error);
      throw error;
    }
  },

  async fetchGoalEvaluation({ commit }, goalId) {
    try {
      const token = localStorage.getItem('token');
      if (!token) {
        throw new Error('No authentication token found');
      }

      const response = await fetch(`${API_CONFIG.BASE_URL}/goals/${goalId}/evaluation`, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });

      if (!response.ok) {
        if (response.status === 404) {
          return null; // No evaluation exists yet
        }
        throw new Error(`Failed to fetch evaluation: ${response.status}`);
      }

      const evaluation = await response.json();

      // Update goal with evaluation data
      commit('UPDATE_GOAL', {
        id: goalId,
        evaluation,
      });

      return evaluation;
    } catch (error) {
      console.error('Error fetching goal evaluation:', error);
      throw error;
    }
  },

  async reviewGoal({ commit }, { goalId, action, feedback }) {
    try {
      const token = localStorage.getItem('token');
      if (!token) throw new Error('No authentication token found');

      const response = await fetch(`${API_CONFIG.BASE_URL}/goals/${goalId}/review`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ action, feedback }),
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.error || `Failed to review goal: ${response.status}`);
      }

      const result = await response.json();
      commit('UPDATE_GOAL', { id: goalId, status: result.status });
      return result;
    } catch (error) {
      console.error('Error reviewing goal:', error);
      throw error;
    }
  },

  async evaluateGoal({ commit, rootState }, { goalId, evaluationType = 'automatic' }) {
    try {
      const token = localStorage.getItem('token');
      if (!token) {
        throw new Error('No authentication token found');
      }

      // Get user's configured provider and model
      const provider = rootState.aiProvider?.selectedProvider || null;
      const model = rootState.aiProvider?.selectedModel || null;

      const response = await fetch(`${API_CONFIG.BASE_URL}/goals/${goalId}/evaluate`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          evaluation_type: evaluationType,
          provider,
          model,
        }),
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.error || `Failed to evaluate goal: ${response.status}`);
      }

      const evaluation = await response.json();

      // Update goal with evaluation data
      commit('UPDATE_GOAL', {
        id: goalId,
        evaluation,
        status: evaluation.status,
      });

      return evaluation;
    } catch (error) {
      console.error('Error evaluating goal:', error);
      throw error;
    }
  },

  async saveAsGoldenStandard({ commit }, { goalId, category }) {
    try {
      const token = localStorage.getItem('token');
      if (!token) {
        throw new Error('No authentication token found');
      }

      const response = await fetch(`${API_CONFIG.BASE_URL}/goals/${goalId}/golden-standard`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ category }),
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.error || `Failed to save as golden standard: ${response.status}`);
      }

      const result = await response.json();
      return result;
    } catch (error) {
      console.error('Error saving golden standard:', error);
      throw error;
    }
  },

  // ==================== AGI Loop Actions ====================

  async executeGoalAutonomous({ commit, dispatch, rootState }, { goalId, maxIterations = 50 }) {
    try {
      const token = localStorage.getItem('token');
      if (!token) throw new Error('No authentication token found');

      const provider = rootState.aiProvider?.selectedProvider || null;
      const model = rootState.aiProvider?.selectedModel || null;

      const response = await fetch(`${API_CONFIG.BASE_URL}/goals/${goalId}/execute-autonomous`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ maxIterations, provider, model }),
      });

      if (!response.ok) throw new Error('Failed to start autonomous execution');

      commit('UPDATE_GOAL', {
        id: goalId,
        status: 'executing',
        loop_status: 'starting',
        max_iterations: maxIterations,
      });

      // Start monitoring
      dispatch('monitorGoalProgress', goalId);

      return await response.json();
    } catch (error) {
      console.error('Error starting autonomous execution:', error);
      commit('SET_ERROR', error.message);
      throw error;
    }
  },

  async fetchIterations({ commit }, goalId) {
    try {
      const token = localStorage.getItem('token');
      if (!token) throw new Error('No authentication token found');

      const response = await fetch(`${API_CONFIG.BASE_URL}/goals/${goalId}/iterations`, {
        headers: { Authorization: `Bearer ${token}` },
      });

      if (!response.ok) throw new Error('Failed to fetch iterations');

      const data = await response.json();
      commit('SET_ITERATIONS', { goalId, iterations: data.iterations || [] });
      return data.iterations;
    } catch (error) {
      console.error('Error fetching iterations:', error);
      return [];
    }
  },

  async fetchWorldState({ commit }, goalId) {
    try {
      const token = localStorage.getItem('token');
      if (!token) throw new Error('No authentication token found');

      const response = await fetch(`${API_CONFIG.BASE_URL}/goals/${goalId}/world-state`, {
        headers: { Authorization: `Bearer ${token}` },
      });

      if (!response.ok) throw new Error('Failed to fetch world state');

      const data = await response.json();
      commit('UPDATE_GOAL', {
        id: goalId,
        world_state: data.worldState,
        current_iteration: data.currentIteration,
        max_iterations: data.maxIterations,
        loop_status: data.loopStatus,
      });
      return data;
    } catch (error) {
      console.error('Error fetching world state:', error);
      return null;
    }
  },

  async revertToIteration({ commit, dispatch }, { goalId, iteration }) {
    try {
      const token = localStorage.getItem('token');
      if (!token) throw new Error('No authentication token found');

      const response = await fetch(`${API_CONFIG.BASE_URL}/goals/${goalId}/revert/${iteration}`, {
        method: 'POST',
        credentials: 'include',
        headers: { Authorization: `Bearer ${token}` },
      });

      if (!response.ok) throw new Error('Failed to revert to iteration');

      const data = await response.json();
      commit('UPDATE_GOAL', {
        id: goalId,
        status: 'paused',
        loop_status: 'reverted',
        current_iteration: data.iteration,
        world_state: data.worldState,
      });

      // Refresh iterations list
      dispatch('fetchIterations', goalId);

      return data;
    } catch (error) {
      console.error('Error reverting iteration:', error);
      throw error;
    }
  },

  // Fetch current goal task status from API and hydrate goalTaskProgress
  // Called on widget mount so returning to a chat shows accurate state
  async fetchGoalTaskProgress({ commit }, goalId) {
    try {
      const token = localStorage.getItem('token');
      if (!token) return;

      const response = await fetch(`${API_CONFIG.BASE_URL}/goals/${goalId}/status`, {
        credentials: 'include',
        headers: { Authorization: `Bearer ${token}` },
      });

      if (!response.ok) return;

      const status = await response.json();
      if (status.status) commit('UPDATE_GOAL', { id: goalId, status: status.status,
        ...(status.loop_status !== undefined ? {loop_status:status.loop_status} : {}) });
      if (!status.allTasks || status.allTasks.length === 0) return;

      // Hydrate goalTaskProgress from the API response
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
    } catch (error) {
      console.error(`[Goals] Failed to fetch task progress for goal ${goalId}:`, error);
    }
  },

  // Handle real-time task progress from Socket.IO
  handleTaskUpdate({ commit }, data) {
    const { goalId, taskId, title, status, agentName, error } = data;
    commit('SET_GOAL_TASK_PROGRESS', { goalId, taskId, title, status, agentName, error });
  },

  // Handle real-time AGI loop events from Socket.IO
  handleIterationEvent({ commit }, { event, data }) {
    const { goalId } = data;

    switch (event) {
      case 'goal:iteration_start':
        commit('SET_LIVE_ITERATION', {
          goalId,
          data: {
            iteration: data.iteration,
            phase: 'executing',
            maxIterations: data.maxIterations,
            bestScore: data.bestScore,
            bestIteration: data.bestIteration,
          },
        });
        commit('UPDATE_GOAL', { id: goalId, current_iteration: data.iteration, loop_status: 'executing' });
        break;

      case 'goal:iteration_evaluate':
        commit('SET_LIVE_ITERATION', {
          goalId,
          data: { iteration: data.iteration, phase: 'evaluating' },
        });
        commit('UPDATE_GOAL', { id: goalId, loop_status: 'evaluating' });
        break;

      case 'goal:iteration_replan':
        commit('SET_LIVE_ITERATION', {
          goalId,
          data: {
            iteration: data.iteration,
            phase: 'replanning',
            score: data.score,
            bestScore: data.bestScore,
            bestIteration: data.bestIteration,
            isImprovement: data.isImprovement,
          },
        });
        commit('UPDATE_GOAL', { id: goalId, loop_status: 'replanning' });
        break;

      case 'goal:iteration_end':
        commit('SET_LIVE_ITERATION', {
          goalId,
          data: {
            iteration: data.iteration,
            phase: 'completed',
            score: data.score,
            bestScore: data.bestScore,
            bestIteration: data.bestIteration,
            isImprovement: data.isImprovement,
            replannedCount: data.replannedCount,
            duration: data.duration,
          },
        });
        break;

      case 'goal:loop_completed':
        commit('UPDATE_GOAL', { id: goalId, status: 'validated', loop_status: 'completed' });
        // Keep live iteration for the widget to show final state before clearing
        commit('SET_LIVE_ITERATION', {
          goalId,
          data: {
            iteration: data.iteration,
            phase: 'passed',
            score: data.score,
            bestScore: data.bestScore || data.score,
          },
        });
        break;

      case 'goal:loop_error':
        commit('UPDATE_GOAL', { id: goalId, loop_status: data.error?.includes('Max iterations') ? 'max_iterations' : 'error' });
        commit('CLEAR_LIVE_ITERATION', goalId);
        break;
    }
  },

  async fetchGoldenStandards({ commit }, category = null) {
    try {
      const token = localStorage.getItem('token');
      if (!token) {
        throw new Error('No authentication token found');
      }

      const url = category
        ? `${API_CONFIG.BASE_URL}/goals/golden-standards/list?category=${category}`
        : `${API_CONFIG.BASE_URL}/goals/golden-standards/list`;

      const response = await fetch(url, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });

      if (!response.ok) {
        throw new Error(`Failed to fetch golden standards: ${response.status}`);
      }

      const data = await response.json();
      return data.standards || [];
    } catch (error) {
      console.error('Error fetching golden standards:', error);
      throw error;
    }
  },
};
