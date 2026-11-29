import { runStoreAction, storeJson } from '@/store/_utils/storeApi.js';

const CACHE_TTL_MS = 5 * 60 * 1000;

function mergeById(list, updated) {
  const index = list.findIndex((item) => item.id === updated.id);
  if (index !== -1) list.splice(index, 1, { ...list[index], ...updated });
}

export default {
  namespaced: true,
  state: {
    experiments: [],
    evalDatasets: [],
    selectedExperimentId: null,
    selectedDatasetId: null,
    isLoading: false,
    isLoadingDatasets: false,
    error: null,
    isFetchingExperiments: false,
    isFetchingDatasets: false,
    lastFetched: null,
    lastFetchedDatasets: null,
  },
  mutations: {
    SET_EXPERIMENTS(state, experiments) { state.experiments = experiments || []; state.lastFetched = Date.now(); },
    ADD_EXPERIMENT(state, experiment) { state.experiments.unshift(experiment); },
    UPDATE_EXPERIMENT(state, updated) { mergeById(state.experiments, updated); },
    DELETE_EXPERIMENT(state, id) { state.experiments = state.experiments.filter((e) => e.id !== id); },
    SET_EVAL_DATASETS(state, datasets) { state.evalDatasets = datasets || []; state.lastFetchedDatasets = Date.now(); },
    ADD_EVAL_DATASET(state, dataset) { state.evalDatasets.unshift(dataset); },
    UPDATE_EVAL_DATASET(state, updated) { mergeById(state.evalDatasets, updated); },
    DELETE_EVAL_DATASET(state, id) { state.evalDatasets = state.evalDatasets.filter((d) => d.id !== id); },
    SET_SELECTED_EXPERIMENT(state, id) { state.selectedExperimentId = id; },
    SET_SELECTED_DATASET(state, id) { state.selectedDatasetId = id; },
    SET_LOADING(state, val) { state.isLoading = val; },
    SET_LOADING_DATASETS(state, val) { state.isLoadingDatasets = val; },
    SET_ERROR(state, err) { state.error = err; },
    SET_FETCHING_EXPERIMENTS(state, val) { state.isFetchingExperiments = val; },
    SET_FETCHING_DATASETS(state, val) { state.isFetchingDatasets = val; },
    UPDATE_EXPERIMENT_RUN(state, { experimentId, runId, variant, metrics }) {
      const experiment = state.experiments.find((e) => e.id === experimentId);
      if (!experiment) return;
      if (!experiment.runs) experiment.runs = [];
      const runIndex = experiment.runs.findIndex((r) => r.id === runId);
      if (runIndex !== -1) experiment.runs.splice(runIndex, 1, { ...experiment.runs[runIndex], metrics, variant });
      else experiment.runs.push({ id: runId, variant, metrics });
    },
    UPDATE_EXPERIMENT_PROGRESS(state, { experimentId, progress }) {
      const experiment = state.experiments.find((e) => e.id === experimentId);
      if (experiment) experiment.progress = progress;
    },
    UPDATE_EXPERIMENT_RESULT(state, { experimentId, result }) {
      const experiment = state.experiments.find((e) => e.id === experimentId);
      if (experiment) experiment.result = result;
    },
  },
  actions: {
    async fetchExperiments({ commit, state }, { force = false } = {}) {
      if (state.isFetchingExperiments) return;
      if (!force && state.experiments.length > 0 && state.lastFetched && Date.now() - state.lastFetched < CACHE_TTL_MS) return;
      commit('SET_FETCHING_EXPERIMENTS', true);
      try {
        await runStoreAction(commit, async () => {
          const data = await storeJson('/experiments/');
          commit('SET_EXPERIMENTS', data.experiments || []);
        }, { loading: 'SET_LOADING' });
      } finally {
        commit('SET_FETCHING_EXPERIMENTS', false);
      }
    },
    fetchExperiment({ commit }, experimentId) {
      return runStoreAction(commit, async () => {
        const data = await storeJson(`/experiments/${experimentId}`);
        if (data.experiment) commit('UPDATE_EXPERIMENT', data.experiment);
        return data.experiment;
      }, { loading: 'SET_LOADING', rethrow: true });
    },
    createExperiment({ commit }, experimentData) {
      return runStoreAction(commit, async () => {
        const data = await storeJson('/experiments/', { method: 'POST', body: experimentData });
        if (data.experiment) commit('ADD_EXPERIMENT', data.experiment);
        return data;
      }, { loading: 'SET_LOADING', rethrow: true });
    },
    runExperiment({ commit, rootState }, experimentId) {
      return runStoreAction(commit, async () => {
        const data = await storeJson(`/experiments/${experimentId}/run`, {
          method: 'POST',
          body: {
            provider: rootState.aiProvider?.selectedProvider,
            model: rootState.aiProvider?.selectedModel,
          },
        });
        commit('UPDATE_EXPERIMENT', { id: experimentId, status: 'running' });
        return data;
      }, { rethrow: true });
    },
    deleteExperiment({ commit }, experimentId) {
      commit('DELETE_EXPERIMENT', experimentId);
      return runStoreAction(commit, () => storeJson(`/experiments/${experimentId}`, { method: 'DELETE', parse: 'none' }), { rethrow: true });
    },
    async fetchEvalDatasets({ commit, state }, { force = false } = {}) {
      if (state.isFetchingDatasets) return;
      if (!force && state.evalDatasets.length > 0 && state.lastFetchedDatasets && Date.now() - state.lastFetchedDatasets < CACHE_TTL_MS) return;
      commit('SET_FETCHING_DATASETS', true);
      try {
        await runStoreAction(commit, async () => {
          const data = await storeJson('/experiments/datasets');
          commit('SET_EVAL_DATASETS', data.datasets || []);
        }, { loading: 'SET_LOADING_DATASETS' });
      } finally {
        commit('SET_FETCHING_DATASETS', false);
      }
    },
    generateEvalDataset({ commit, dispatch, rootState }, { skillId, source, category }) {
      return runStoreAction(commit, async () => {
        const data = await storeJson('/experiments/datasets/generate', {
          method: 'POST',
          body: {
            skillId,
            source,
            category,
            provider: rootState.aiProvider?.selectedProvider,
            model: rootState.aiProvider?.selectedModel,
          },
        });
        await dispatch('fetchEvalDatasets', { force: true });
        return data;
      }, { loading: 'SET_LOADING_DATASETS', rethrow: true });
    },
    deleteEvalDataset({ commit }, datasetId) {
      commit('DELETE_EVAL_DATASET', datasetId);
      return runStoreAction(commit, () => storeJson(`/experiments/datasets/${datasetId}`, { method: 'DELETE', parse: 'none' }), { rethrow: true });
    },
  },
  getters: {
    allExperiments: (state) => state.experiments,
    experimentsByStatus: (state) => (status) => state.experiments.filter((e) => e.status === status),
    getExperimentById: (state) => (id) => state.experiments.find((e) => e.id === id),
    runningExperiments: (state) => state.experiments.filter((e) => e.status === 'running'),
    completedExperiments: (state) => state.experiments.filter((e) => e.status === 'completed'),
    selectedExperiment: (state) => state.experiments.find((e) => e.id === state.selectedExperimentId),
    allEvalDatasets: (state) => state.evalDatasets,
    getDatasetById: (state) => (id) => state.evalDatasets.find((d) => d.id === id),
    datasetsBySource: (state) => (source) => state.evalDatasets.filter((d) => d.source === source),
    datasetsBySkill: (state) => (skillId) => state.evalDatasets.filter((d) => d.skill_id === skillId),
    selectedDataset: (state) => state.evalDatasets.find((d) => d.id === state.selectedDatasetId),
    isLoading: (state) => state.isLoading,
    isLoadingDatasets: (state) => state.isLoadingDatasets,
    error: (state) => state.error,
    experimentStats: (state) => {
      const total = state.experiments.length;
      const running = state.experiments.filter((e) => e.status === 'running').length;
      const completed = state.experiments.filter((e) => e.status === 'completed').length;
      const kept = state.experiments.filter((e) => e.result?.decision === 'keep').length;
      const withDelta = state.experiments.filter((e) => e.result?.delta != null);
      const avgDelta = completed > 0
        ? withDelta.reduce((sum, e) => sum + (e.result?.delta || 0), 0) / Math.max(1, withDelta.length)
        : 0;
      const successRate = completed > 0 ? Math.round((kept / completed) * 100) : 0;
      return { total, running, completed, kept, avgDelta: Math.round(avgDelta * 100) / 100, successRate };
    },
  },
};
