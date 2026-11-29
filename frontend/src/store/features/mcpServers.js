import { runStoreAction, storeJson } from '@/store/_utils/storeApi.js';

async function mcpResult(commit, fn, { loading = null, clearError = false, setError = false, logLabel } = {}) {
  if (loading) commit(loading, true);
  if (clearError) commit('SET_ERROR', null);
  try {
    return await fn();
  } catch (error) {
    if (logLabel) console.error(logLabel, error);
    if (setError) commit('SET_ERROR', error.message);
    return { success: false, error: error.message };
  } finally {
    if (loading) commit(loading, false);
  }
}

export default {
  namespaced: true,
  state: () => ({
    servers: [],
    loading: false,
    error: null,
    npmPackages: [],
    npmLoading: false,
    popularServers: [],
  }),
  getters: {
    allServers: (state) => state.servers,
    serversByType: (state) => (type) => state.servers.filter((s) => s.transport.type === type),
    serverCount: (state) => state.servers.length,
    httpServers: (state) => state.servers.filter((s) => s.transport.type === 'http'),
    stdioServers: (state) => state.servers.filter((s) => s.transport.type === 'stdio'),
  },
  mutations: {
    SET_SERVERS(state, servers) { state.servers = servers; },
    ADD_SERVER(state, server) { state.servers.push(server); },
    UPDATE_SERVER(state, updated) {
      const idx = state.servers.findIndex((s) => s.name === updated.name);
      if (idx !== -1) state.servers[idx] = updated;
    },
    DELETE_SERVER(state, name) { state.servers = state.servers.filter((s) => s.name !== name); },
    SET_LOADING(state, loading) { state.loading = loading; },
    SET_ERROR(state, error) { state.error = error; },
    SET_NPM_PACKAGES(state, packages) { state.npmPackages = packages; },
    SET_NPM_LOADING(state, loading) { state.npmLoading = loading; },
    SET_POPULAR_SERVERS(state, servers) { state.popularServers = servers; },
  },
  actions: {
    fetchServers({ commit }) {
      return runStoreAction(commit, async () => {
        const data = await storeJson('/mcp/servers', { credentials: undefined });
        if (!data.success) throw new Error(data.error || 'Failed to fetch servers');
        commit('SET_SERVERS', data.servers);
      }, { loading: 'SET_LOADING', clearError: true, logLabel: 'Error fetching MCP servers:' });
    },
    addServer({ commit }, server) {
      return mcpResult(commit, async () => {
        const data = await storeJson('/mcp/servers', { method: 'POST', body: server, credentials: undefined });
        if (!data.success) throw new Error(data.error || 'Failed to add server');
        commit('ADD_SERVER', data.server);
        return { success: true, message: data.message };
      }, { loading: 'SET_LOADING', clearError: true, setError: true, logLabel: 'Error adding MCP server:' });
    },
    updateServer({ commit }, { oldName, server }) {
      return mcpResult(commit, async () => {
        const data = await storeJson(`/mcp/servers/${encodeURIComponent(oldName)}`, {
          method: 'PUT',
          body: server,
          credentials: undefined,
        });
        if (!data.success) throw new Error(data.error || 'Failed to update server');
        commit('UPDATE_SERVER', data.server);
        return { success: true, message: data.message };
      }, { loading: 'SET_LOADING', clearError: true, setError: true, logLabel: 'Error updating MCP server:' });
    },
    deleteServer({ commit }, name) {
      return mcpResult(commit, async () => {
        const data = await storeJson(`/mcp/servers/${encodeURIComponent(name)}`, {
          method: 'DELETE',
          credentials: undefined,
        });
        if (!data.success) throw new Error(data.error || 'Failed to delete server');
        commit('DELETE_SERVER', name);
        return { success: true, message: data.message };
      }, { loading: 'SET_LOADING', clearError: true, setError: true, logLabel: 'Error deleting MCP server:' });
    },
    testConnection({ commit }, name) {
      return mcpResult(
        commit,
        () => storeJson(`/mcp/servers/${encodeURIComponent(name)}/test`, { method: 'POST', credentials: undefined }),
        { logLabel: 'Error testing MCP server connection:' },
      );
    },
    getServerCapabilities({ commit }, name) {
      return mcpResult(
        commit,
        () => storeJson(`/mcp/servers/${encodeURIComponent(name)}/capabilities`, { credentials: undefined }),
        { logLabel: 'Error fetching server capabilities:' },
      );
    },
    searchNPMPackages({ commit }, query = '') {
      return mcpResult(commit, async () => {
        const searchQuery = query || 'mcp-server';
        const data = await storeJson(`/npm/search?query=${encodeURIComponent(searchQuery)}&limit=50`, { credentials: undefined });
        if (!data.success) throw new Error(data.error || 'Failed to search NPM packages');
        commit('SET_NPM_PACKAGES', data.packages);
        return { success: true, packages: data.packages };
      }, { loading: 'SET_NPM_LOADING', logLabel: 'Error searching NPM packages:' });
    },
    fetchPopularServers({ commit }) {
      return mcpResult(commit, async () => {
        const data = await storeJson('/npm/popular', { credentials: undefined });
        if (!data.success) throw new Error(data.error || 'Failed to fetch popular servers');
        commit('SET_POPULAR_SERVERS', data.packages);
        return { success: true, packages: data.packages };
      }, { logLabel: 'Error fetching popular servers:' });
    },
  },
};
