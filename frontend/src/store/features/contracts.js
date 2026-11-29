import { buildQuery, runStoreAction, storeJson, upsertById } from '@/store/_utils/storeApi.js';

const api = (path, opts) => storeJson(path, { requireToken: true, ...opts });

export default {
  namespaced: true,
  state: { contracts: [], violations: {}, isLoading: false, error: null },
  mutations: {
    SET_CONTRACTS(state, contracts) { state.contracts = contracts || []; },
    UPSERT_CONTRACT(state, contract) { upsertById(state.contracts, contract); },
    REMOVE_CONTRACT(state, id) { state.contracts = state.contracts.filter((c) => c.id !== id); },
    SET_VIOLATIONS(state, { contractId, violations }) {
      state.violations = { ...state.violations, [contractId]: violations || [] };
    },
    SET_LOADING(state, val) { state.isLoading = val; },
    SET_ERROR(state, err) { state.error = err; },
  },
  actions: {
    fetchContracts({ commit }, filters = {}) {
      return runStoreAction(commit, async () => {
        const data = await api(`/contracts${buildQuery(filters, ['status', 'targetType'])}`);
        commit('SET_CONTRACTS', data.contracts);
      }, { loading: 'SET_LOADING' });
    },
    createContract({ commit }, payload) {
      return runStoreAction(commit, async () => {
        const data = await api('/contracts', { method: 'POST', body: payload });
        commit('UPSERT_CONTRACT', data.contract);
        return data.contract;
      }, { rethrow: true });
    },
    updateContractStatus({ commit }, { id, status }) {
      return runStoreAction(commit, async () => {
        const data = await api(`/contracts/${id}`, { method: 'PATCH', body: { status } });
        commit('UPSERT_CONTRACT', data.contract);
        return data.contract;
      }, { rethrow: true });
    },
    fetchViolations({ commit }, contractId) {
      return runStoreAction(commit, async () => {
        const data = await api(`/contracts/${contractId}/violations`);
        commit('SET_VIOLATIONS', { contractId, violations: data.violations });
        return data.violations;
      }, { fallback: [] });
    },
    deleteContract({ commit }, id) {
      return runStoreAction(commit, async () => {
        await api(`/contracts/${id}`, { method: 'DELETE', parse: 'none' });
        commit('REMOVE_CONTRACT', id);
      }, { rethrow: true });
    },
  },
  getters: {
    allContracts: (state) => state.contracts,
    activeContracts: (state) => state.contracts.filter((c) => c.status === 'active'),
    contractsByTarget: (state) => (targetType, targetId) =>
      state.contracts.filter((c) => c.target_type === targetType && c.target_id === targetId),
    totalViolations: (state) => state.contracts.reduce((sum, c) => sum + (c.violation_count || 0), 0),
    isLoading: (state) => state.isLoading,
    error: (state) => state.error,
  },
};
