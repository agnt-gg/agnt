import { runStoreAction, storeJson } from '@/store/_utils/storeApi.js';

export default {
  namespaced: true,
  state: { webhooks: [], loading: false, error: null },
  getters: {
    allWebhooks: (state) => state.webhooks,
    isLoading: (state) => state.loading,
    getError: (state) => state.error,
  },
  mutations: {
    SET_WEBHOOKS(state, webhooks) { state.webhooks = webhooks; },
    SET_LOADING(state, loading) { state.loading = loading; },
    SET_ERROR(state, error) { state.error = error; },
    ADD_WEBHOOK(state, webhook) { state.webhooks.push(webhook); },
    REMOVE_WEBHOOK(state, workflowId) {
      state.webhooks = state.webhooks.filter((w) => w.workflow_id !== workflowId);
    },
  },
  actions: {
    fetchWebhooks({ commit }) {
      return runStoreAction(commit, async () => {
        const data = await storeJson('/webhooks', { credentials: undefined });
        if (!data.success) throw new Error(data.error || 'Failed to fetch webhooks');
        commit('SET_WEBHOOKS', data.webhooks);
      }, { loading: 'SET_LOADING', clearError: true, logLabel: 'Error fetching webhooks:' });
    },
    async deleteWebhook({ commit }, workflowId) {
      try {
        const data = await storeJson(`/webhooks/workflow/${workflowId}`, {
          method: 'DELETE',
          credentials: undefined,
        });
        if (!data.success) throw new Error(data.error || 'Failed to delete webhook');
        commit('REMOVE_WEBHOOK', workflowId);
        return { success: true };
      } catch (error) {
        console.error('Error deleting webhook:', error);
        return { success: false, error: error.message };
      }
    },
  },
};
