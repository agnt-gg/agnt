import { buildQuery, runStoreAction, storeJson } from '@/store/_utils/storeApi.js';
import { createMemoryActions } from './memory.js';

const api = (path, opts) => storeJson(path, { requireToken: true, ...opts });
const selectedAi = (rootState) => ({
  provider: rootState.aiProvider?.selectedProvider || null,
  model: rootState.aiProvider?.selectedModel || null,
});

export default {
  namespaced: true,
  state: {
    insights: [],
    escalated: [],
    stats: null,
    targetInsights: [],
    sourceInsights: [],
    agentMemories: [],
    evolutionSettings: null,
    isLoading: false,
    error: null,
  },
  mutations: {
    SET_INSIGHTS(state, insights) { state.insights = insights || []; },
    SET_STATS(state, stats) { state.stats = stats; },
    SET_TARGET_INSIGHTS(state, insights) { state.targetInsights = insights || []; },
    SET_SOURCE_INSIGHTS(state, insights) { state.sourceInsights = insights || []; },
    SET_AGENT_MEMORIES(state, memories) { state.agentMemories = memories || []; },
    SET_EVOLUTION_SETTINGS(state, settings) { state.evolutionSettings = settings; },
    SET_LOADING(state, val) { state.isLoading = val; },
    SET_ERROR(state, err) { state.error = err; },
    REMOVE_INSIGHT(state, id) {
      state.insights = state.insights.filter((i) => i.id !== id);
      state.escalated = state.escalated.filter((i) => i.id !== id);
    },
    SET_ESCALATED(state, insights) { state.escalated = insights || []; },
    DEQUEUE_ESCALATED(state, ids) {
      const gone = new Set(ids);
      state.escalated = state.escalated.filter((i) => !gone.has(i.id));
    },
    UPDATE_INSIGHT_STATUS(state, { id, status }) {
      const insight = state.insights.find((i) => i.id === id);
      if (insight) insight.status = status;
      if (status !== 'pending') state.escalated = state.escalated.filter((i) => i.id !== id);
    },
  },
  actions: {
    fetchInsights({ commit }, filters = {}) {
      return runStoreAction(commit, async () => {
        const qs = buildQuery(filters, ['targetType', 'targetId', 'status', 'category', 'limit']);
        const data = await api(`/insights${qs}`);
        commit('SET_INSIGHTS', data.insights);
      }, { loading: 'SET_LOADING' });
    },
    async fetchEscalated({ commit }) {
      const data = await api('/insights?status=pending&autonomyDecision=escalate&limit=5000');
      commit('SET_ESCALATED', data.insights);
      return data.insights;
    },
    async acceptEscalated({ commit, rootState }, ids) {
      const data = await api('/insights/escalated/apply', {
        method: 'POST',
        body: { ids, ...selectedAi(rootState) },
      });
      commit('DEQUEUE_ESCALATED', [...data.applied, ...data.skipped]);
      return data;
    },
    async rejectEscalated({ commit, state, dispatch }, ids = null) {
      const data = await api('/insights/escalated/reject', {
        method: 'POST',
        body: ids ? { ids } : {},
      });
      commit('DEQUEUE_ESCALATED', ids || state.escalated.map((i) => i.id));
      dispatch('fetchStats');
      return data.rejected;
    },
    fetchStats({ commit }) {
      return runStoreAction(commit, async () => {
        const data = await api('/insights/stats');
        commit('SET_STATS', { statusCounts: data.statusCounts, targetCounts: data.targetCounts });
      });
    },
    fetchTargetInsights({ commit }, { targetType, targetId, status }) {
      return runStoreAction(commit, async () => {
        const data = await api(`/insights/target/${targetType}/${targetId}${status ? `?status=${status}` : ''}`);
        commit('SET_TARGET_INSIGHTS', data.insights);
        return data.insights;
      }, { fallback: [] });
    },
    fetchSourceInsights({ commit }, { sourceType, sourceId }) {
      return runStoreAction(commit, async () => {
        const data = await api(`/insights/source/${sourceType}/${sourceId}`);
        commit('SET_SOURCE_INSIGHTS', data.insights);
        return data.insights;
      }, { fallback: [] });
    },
    applyInsight({ commit, dispatch, rootState }, insightId) {
      return runStoreAction(commit, async () => {
        const data = await api(`/insights/${insightId}/apply`, { method: 'POST', body: selectedAi(rootState) });
        commit('UPDATE_INSIGHT_STATUS', { id: insightId, status: 'applied' });
        dispatch('fetchStats');
        return data.result;
      }, { rethrow: true });
    },
    rejectInsight({ commit, dispatch }, insightId) {
      return runStoreAction(commit, async () => {
        await api(`/insights/${insightId}/reject`, { method: 'POST', parse: 'none' });
        commit('UPDATE_INSIGHT_STATUS', { id: insightId, status: 'rejected' });
        dispatch('fetchStats');
      }, { rethrow: true });
    },
    deleteInsight({ commit }, insightId) {
      return runStoreAction(commit, async () => {
        await api(`/insights/${insightId}`, { method: 'DELETE', parse: 'none' });
        commit('REMOVE_INSIGHT', insightId);
      }, { rethrow: true });
    },
    routeInsight({ commit, dispatch, rootState }, insightId) {
      return runStoreAction(commit, async () => {
        const data = await api(`/insights/${insightId}/route`, { method: 'POST', body: selectedAi(rootState) });
        dispatch('fetchInsights');
        dispatch('fetchStats');
        return data.result;
      }, { rethrow: true });
    },
    routeAllPending({ commit, dispatch, rootState }) {
      return runStoreAction(commit, async () => {
        const data = await api('/insights/route', { method: 'POST', body: selectedAi(rootState) });
        dispatch('fetchInsights');
        dispatch('fetchStats');
        return data.summary;
      }, { rethrow: true });
    },
    triggerRollup({ commit, dispatch }) {
      return runStoreAction(commit, async () => {
        const data = await api('/insights/rollup', { method: 'POST' });
        dispatch('fetchStats');
        dispatch('fetchInsights');
        return data;
      }, { rethrow: true });
    },
    fetchEvolutionSettings({ commit }) {
      return runStoreAction(commit, async () => {
        const data = await api('/insights/settings');
        commit('SET_EVOLUTION_SETTINGS', data.settings);
        return data.settings;
      }, { fallback: null });
    },
    updateEvolutionSettings({ commit }, settings) {
      return runStoreAction(commit, async () => {
        const data = await api('/insights/settings', { method: 'POST', body: settings });
        commit('SET_EVOLUTION_SETTINGS', data.settings);
        return data.settings;
      }, { rethrow: true });
    },
    ...createMemoryActions(),
  },
  getters: {
    allInsights: (state) => state.insights,
    stats: (state) => state.stats,
    targetInsights: (state) => state.targetInsights,
    sourceInsights: (state) => state.sourceInsights,
    agentMemories: (state) => state.agentMemories,
    isLoading: (state) => state.isLoading,
    error: (state) => state.error,
    evolutionSettings: (state) => state.evolutionSettings,
    pendingInsights: (state) => state.insights.filter((i) => i.status === 'pending'),
    pendingCount: (state) => state.stats?.statusCounts?.pending || 0,
    insightsByTarget: (state) => (targetType) => state.insights.filter((i) => i.target_type === targetType),
    escalatedInsights: (state) => state.escalated,
    autonomySettings: (state) => state.evolutionSettings?.autonomy || null,
  },
};
