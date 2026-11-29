import { buildQuery, runStoreAction, storeJson, upsertById } from '@/store/_utils/storeApi.js';

const api = (path, opts) => storeJson(path, { requireToken: true, ...opts });

export default {
  namespaced: true,
  state: { history: [], isLoading: false, error: null },
  mutations: {
    SET_HISTORY(state, history) { state.history = history || []; },
    UPSERT_MUTATION(state, mutation) { upsertById(state.history, mutation); },
    UPDATE_MUTATION_STATUS(state, { id, status, fitness_after, delta }) {
      const m = state.history.find((x) => x.id === id);
      if (!m) return;
      m.status = status;
      if (typeof fitness_after === 'number') m.fitness_after = fitness_after;
      if (typeof delta === 'number') m.delta = delta;
    },
    SET_LOADING(state, val) { state.isLoading = val; },
    SET_ERROR(state, err) { state.error = err; },
  },
  actions: {
    fetchHistory({ commit }, filters = {}) {
      return runStoreAction(commit, async () => {
        const data = await api(`/mutations${buildQuery(filters, ['status', 'targetType', 'limit'])}`);
        commit('SET_HISTORY', data.history);
      }, { loading: 'SET_LOADING' });
    },
    canaryCheck({ commit }, id) {
      return runStoreAction(commit, async () => {
        const data = await api(`/mutations/${id}/canary-check`, { method: 'POST' });
        if (data.verdict) {
          commit('UPDATE_MUTATION_STATUS', {
            id,
            status: data.verdict.regression ? 'regression_detected' : 'applied',
            fitness_after: data.verdict.fitnessAfter,
            delta: data.verdict.delta,
          });
        }
        return data.verdict;
      }, { rethrow: true });
    },
    revertMutation({ commit }, { id, reason }) {
      return runStoreAction(commit, async () => {
        await api(`/mutations/${id}/revert`, { method: 'POST', body: { reason }, parse: 'none' });
        commit('UPDATE_MUTATION_STATUS', { id, status: 'reverted' });
      }, { rethrow: true });
    },
  },
  getters: {
    allMutations: (state) => state.history,
    recentMutations: (state) => state.history.slice(0, 25),
    appliedCount: (state) => state.history.filter((m) => m.status === 'applied').length,
    revertedCount: (state) => state.history.filter((m) => m.status === 'reverted').length,
    failedCount: (state) => state.history.filter((m) => m.status === 'apply_failed').length,
    isLoading: (state) => state.isLoading,
    error: (state) => state.error,
  },
};
