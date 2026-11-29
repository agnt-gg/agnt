import { runStoreAction, storeJson } from '@/store/_utils/storeApi.js';

export default {
  namespaced: true,
  state: { emailListeners: [], loading: false, error: null },
  getters: {
    allEmailListeners: (state) => state.emailListeners,
    isLoading: (state) => state.loading,
    getError: (state) => state.error,
  },
  mutations: {
    SET_EMAIL_LISTENERS(state, listeners) { state.emailListeners = listeners; },
    SET_LOADING(state, loading) { state.loading = loading; },
    SET_ERROR(state, error) { state.error = error; },
  },
  actions: {
    fetchEmailListeners({ commit }) {
      return runStoreAction(commit, async () => {
        const data = await storeJson('/email-listeners', { credentials: undefined });
        if (!data.success) throw new Error(data.error || 'Failed to fetch email listeners');
        commit('SET_EMAIL_LISTENERS', data.listeners);
      }, { loading: 'SET_LOADING', clearError: true, logLabel: 'Error fetching email listeners:' });
    },
  },
};
