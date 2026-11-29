import { runStoreAction, storeJson } from '@/store/_utils/storeApi.js';

const api = (path, opts) => storeJson(path, { requireToken: true, ...opts });

export default {
  namespaced: true,
  state: {
    stats: null,
    evaluations: [],
    leaderboard: [],
    settings: null,
    selectedSkillVersions: [],
    selectedSkillLineage: null,
    selectedSkillEvals: [],
    eligibleGoals: [],
    isLoading: false,
    isLoadingGoals: false,
    isAnalyzing: false,
    isEvolving: false,
    error: null,
    lastAnalysis: null,
    lastEvolution: null,
  },
  mutations: {
    SET_STATS(state, stats) { state.stats = stats; },
    SET_EVALUATIONS(state, evaluations) { state.evaluations = evaluations || []; },
    SET_LEADERBOARD(state, leaderboard) { state.leaderboard = leaderboard || []; },
    SET_SETTINGS(state, settings) { state.settings = settings; },
    SET_SKILL_VERSIONS(state, versions) { state.selectedSkillVersions = versions || []; },
    SET_SKILL_LINEAGE(state, data) { state.selectedSkillLineage = data; },
    SET_SKILL_EVALS(state, evals) { state.selectedSkillEvals = evals || []; },
    SET_ELIGIBLE_GOALS(state, goals) { state.eligibleGoals = goals || []; },
    SET_LOADING(state, val) { state.isLoading = val; },
    SET_LOADING_GOALS(state, val) { state.isLoadingGoals = val; },
    SET_ANALYZING(state, val) { state.isAnalyzing = val; },
    SET_EVOLVING(state, val) { state.isEvolving = val; },
    SET_ERROR(state, err) { state.error = err; },
    SET_LAST_ANALYSIS(state, analysis) { state.lastAnalysis = analysis; },
    SET_LAST_EVOLUTION(state, result) { state.lastEvolution = result; },
  },
  actions: {
    fetchStats({ commit }) {
      return runStoreAction(commit, async () => {
        const data = await api('/skillforge/stats');
        commit('SET_STATS', data.stats);
      }, { loading: 'SET_LOADING' });
    },
    fetchEvaluations({ commit }, limit = 50) {
      return runStoreAction(commit, async () => {
        const data = await api(`/skillforge/evaluations?limit=${limit}`);
        commit('SET_EVALUATIONS', data.evaluations);
      }, { loading: 'SET_LOADING' });
    },
    fetchLeaderboard({ commit }, limit = 20) {
      return runStoreAction(commit, async () => {
        const data = await api(`/skillforge/leaderboard?limit=${limit}`);
        commit('SET_LEADERBOARD', data.leaderboard);
      }, { loading: 'SET_LOADING' });
    },
    fetchSettings({ commit }) {
      return runStoreAction(commit, async () => {
        const data = await api('/skillforge/settings');
        commit('SET_SETTINGS', data.settings);
      });
    },
    updateSettings({ commit }, settings) {
      return runStoreAction(commit, async () => {
        const data = await api('/skillforge/settings', { method: 'POST', body: settings });
        commit('SET_SETTINGS', data.settings);
        return data.settings;
      }, { rethrow: true });
    },
    fetchEligibleGoals({ commit }) {
      return runStoreAction(commit, async () => {
        const data = await api('/skillforge/eligible-goals');
        commit('SET_ELIGIBLE_GOALS', data.goals);
      }, { loading: 'SET_LOADING_GOALS' });
    },
    analyzeGoal({ commit }, goalId) {
      commit('SET_LAST_ANALYSIS', null);
      return runStoreAction(commit, async () => {
        const data = await api(`/skillforge/analyze/${goalId}`, { method: 'POST' });
        commit('SET_LAST_ANALYSIS', data);
        return data;
      }, { loading: 'SET_ANALYZING', rethrow: true });
    },
    evolveFromGoal({ commit, dispatch }, goalId) {
      commit('SET_LAST_EVOLUTION', null);
      return runStoreAction(commit, async () => {
        const data = await api(`/skillforge/evolve/${goalId}`, { method: 'POST' });
        commit('SET_LAST_EVOLUTION', data.result);
        dispatch('fetchStats');
        dispatch('fetchLeaderboard');
        dispatch('fetchEligibleGoals');
        return data.result;
      }, { loading: 'SET_EVOLVING', rethrow: true });
    },
    fetchSkillVersions({ commit }, skillId) {
      return runStoreAction(commit, async () => {
        const data = await api(`/skillforge/skill/${skillId}/versions`);
        commit('SET_SKILL_VERSIONS', data.versions);
      });
    },
    fetchSkillLineage({ commit }, skillId) {
      return runStoreAction(commit, async () => {
        const data = await api(`/skillforge/skill/${skillId}/lineage`);
        commit('SET_SKILL_LINEAGE', { lineage: data.lineage, stats: data.stats });
      });
    },
    fetchSkillEvaluations({ commit }, skillId) {
      return runStoreAction(commit, async () => {
        const data = await api(`/skillforge/evaluations/${skillId}`);
        commit('SET_SKILL_EVALS', data.evaluations);
      });
    },
  },
  getters: {
    stats: (state) => state.stats,
    evaluations: (state) => state.evaluations,
    leaderboard: (state) => state.leaderboard,
    settings: (state) => state.settings,
    isLoading: (state) => state.isLoading,
    isLoadingGoals: (state) => state.isLoadingGoals,
    isAnalyzing: (state) => state.isAnalyzing,
    isEvolving: (state) => state.isEvolving,
    lastAnalysis: (state) => state.lastAnalysis,
    lastEvolution: (state) => state.lastEvolution,
    eligibleGoals: (state) => state.eligibleGoals,
    selectedSkillVersions: (state) => state.selectedSkillVersions,
    selectedSkillLineage: (state) => state.selectedSkillLineage,
    selectedSkillEvals: (state) => state.selectedSkillEvals,
  },
};
