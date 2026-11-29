import { buildQuery, runStoreAction, storeJson, upsertById } from '@/store/_utils/storeApi.js';

const api = (path, opts) => storeJson(path, { requireToken: true, ...opts });

export default {
  namespaced: true,
  state: { wallets: [], rootWallet: null, ledger: {}, isLoading: false, error: null },
  mutations: {
    SET_WALLETS(state, wallets) { state.wallets = wallets || []; },
    SET_ROOT_WALLET(state, wallet) { state.rootWallet = wallet; },
    UPSERT_WALLET(state, wallet) {
      upsertById(state.wallets, wallet);
      if (wallet && state.rootWallet && state.rootWallet.id === wallet.id) state.rootWallet = wallet;
    },
    SET_LEDGER(state, { walletId, ledger }) {
      state.ledger = { ...state.ledger, [walletId]: ledger || [] };
    },
    SET_LOADING(state, val) { state.isLoading = val; },
    SET_ERROR(state, err) { state.error = err; },
  },
  actions: {
    fetchWallets({ commit }, filters = {}) {
      return runStoreAction(commit, async () => {
        const data = await api(`/wallets${buildQuery(filters, ['ownerType', 'status'])}`);
        commit('SET_WALLETS', data.wallets);
      }, { loading: 'SET_LOADING' });
    },
    fetchRoot({ commit }) {
      return runStoreAction(commit, async () => {
        const data = await api('/wallets/root');
        commit('SET_ROOT_WALLET', data.wallet);
        return data.wallet;
      }, { fallback: null });
    },
    topUpRoot({ commit, dispatch }, { amount, note }) {
      return runStoreAction(commit, async () => {
        const data = await api('/wallets/root/topup', { method: 'POST', body: { amount, note } });
        commit('SET_ROOT_WALLET', data.wallet);
        dispatch('fetchWallets');
        return data.wallet;
      }, { rethrow: true });
    },
    fetchLedger({ commit }, { walletId, limit = 200 }) {
      return runStoreAction(commit, async () => {
        const data = await api(`/wallets/${walletId}/ledger?limit=${limit}`);
        commit('SET_LEDGER', { walletId, ledger: data.ledger });
        return data.ledger;
      }, { fallback: [] });
    },
    releaseWallet({ commit }, id) {
      return runStoreAction(commit, async () => {
        const data = await api(`/wallets/${id}/release`, { method: 'POST' });
        commit('UPSERT_WALLET', data.wallet);
        return data.wallet;
      }, { rethrow: true });
    },
  },
  getters: {
    allWallets: (state) => state.wallets,
    rootWallet: (state) => state.rootWallet,
    rootBalance: (state) => state.rootWallet?.balance ?? 0,
    childWallets: (state) => state.wallets.filter((w) => w.parent_id),
    isLoading: (state) => state.isLoading,
    error: (state) => state.error,
  },
};
