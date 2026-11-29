import { authSubject } from './licenseIdentity.js';

import { appAuthActions } from './appAuthActions.js';
export { CLI_PROVIDER_IDS, mergePluginProviders } from './appAuthActions.js';

const state = {
  connectedApps: [],
  // True once the account's connections have been answered authoritatively
  // (both lanes). "Not connected" before that only means "not loaded yet", so
  // nothing may act on it, e.g. moving the chat to AGNT Flash. Reset with the
  // rest of this module when the session ends.
  connectedAppsSettled: false,
  allProviders: [],
  connectionHealth: null,
  lastHealthCheck: null,
  isHealthCheckLoading: false,
  pollingIntervalId: null,
  // Unified CLI provider statuses keyed by provider ID
  cliProviderStatuses: {},
  codexDeviceSession: null,
  claudeCodeSetupSession: null,
};

const mutations = {
  SET_CONNECTED_APPS(state, apps) {
    state.connectedApps = apps;
  },
  SET_CONNECTED_APPS_SETTLED(state, settled) {
    state.connectedAppsSettled = !!settled;
  },
  SET_ALL_PROVIDERS(state, providers) {
    state.allProviders = providers;
  },
  PATCH_PROVIDER(state, { id, patch }) {
    const idx = state.allProviders.findIndex((p) => p.id === id);
    if (idx === -1) return;
    // Merge: spread existing first, then apply patch fields on top so the
    // edited values win without dropping fields the patch didn't include.
    // Replace the array reference so reactive consumers re-evaluate.
    const merged = { ...state.allProviders[idx], ...patch };
    state.allProviders = [
      ...state.allProviders.slice(0, idx),
      merged,
      ...state.allProviders.slice(idx + 1),
    ];
  },
  REMOVE_PROVIDER(state, id) {
    state.allProviders = state.allProviders.filter((p) => p.id !== id);
  },
  SET_CONNECTION_HEALTH(state, health) {
    state.connectionHealth = health;
    state.lastHealthCheck = new Date().toISOString();
  },
  SET_HEALTH_CHECK_LOADING(state, isLoading) {
    state.isHealthCheckLoading = isLoading;
  },
  SET_POLLING_INTERVAL_ID(state, intervalId) {
    state.pollingIntervalId = intervalId;
  },
  SET_CLI_PROVIDER_STATUS(state, { providerId, status }) {
    state.cliProviderStatuses = {
      ...state.cliProviderStatuses,
      [providerId]: {
        available: status?.available === true,
        apiUsable: status?.apiUsable === true,
        apiStatus: typeof status?.apiStatus === 'number' ? status.apiStatus : null,
        source: status?.source || null,
        // Provenance. `source` alone was a constant per provider and could not
        // distinguish "the user connected this in AGNT" from "we discovered the
        // CLI's own session" — which is exactly what Disconnect depends on, and
        // what makes a found session explainable rather than mysterious.
        sourceLabel: status?.sourceLabel || null,
        ownedByAgnt: status?.ownedByAgnt === true,
        keychainSupported: status?.keychainSupported === true,
        hint: status?.hint || null,
        checkedAt: status?.checkedAt || new Date().toISOString(),
        // Codex-specific extras
        ...(status?.codexWorkdir !== undefined ? { codexWorkdir: status.codexWorkdir } : {}),
        ...(status?.toolRunner !== undefined ? { toolRunner: status.toolRunner } : {}),
      },
    };
  },
  SET_CODEX_DEVICE_SESSION(state, session) {
    state.codexDeviceSession = session || null;
  },
  CLEAR_CODEX_DEVICE_SESSION(state) {
    state.codexDeviceSession = null;
  },
  SET_CLAUDE_CODE_SETUP_SESSION(state, session) {
    state.claudeCodeSetupSession = session || null;
  },
  CLEAR_CLAUDE_CODE_SETUP_SESSION(state) {
    state.claudeCodeSetupSession = null;
  },
};


const HEALTH_CHECK_INTERVAL = 5 * 60 * 1000; // 5 minutes in milliseconds

const getters = {
  connectedApps: (state, getters, rootState, rootGetters) => {
    const external = state.connectedApps.filter(id => String(id).toLowerCase() !== 'agnt');
    return rootGetters['userAuth/isAuthenticated'] ? [...external, 'agnt'] : external;
  },
  // Backward-compatible getters for existing component reads
  codexStatus: (state) => state.cliProviderStatuses['openai-codex'] || { available: false, apiUsable: false },
  codexDeviceSession: (state) => state.codexDeviceSession,
  claudeCodeStatus: (state) => state.cliProviderStatuses['claude-code'] || { available: false, apiUsable: false },
  claudeCodeSetupSession: (state) => state.claudeCodeSetupSession,
  antigravityStatus: (state) => state.cliProviderStatuses['antigravity'] || { available: false, apiUsable: false },
  claudeCodeNeedsReauth: (state) => {
    const s = state.cliProviderStatuses['claude-code'];
    return s?.available === false && s?.hint && s.hint.includes('expired');
  },
  connectionHealthStatus: (state) => {
    if (!state.connectionHealth) return 'unknown';
    return state.connectionHealth.overall;
  },
  healthyConnectionsCount: (state) => {
    if (!state.connectionHealth) return 0;
    return state.connectionHealth.healthyConnections;
  },
  totalConnectionsCount: (state) => {
    if (!state.connectionHealth) return 0;
    return state.connectionHealth.totalConnections;
  },
  providerHealthDetails: (state) => {
    if (!state.connectionHealth) return [];
    return state.connectionHealth.providers;
  },
  isHealthCheckLoading: (state) => state.isHealthCheckLoading,
  needsHealthCheck: (state) => {
    if (!state.lastHealthCheck) return true;

    const now = new Date().getTime();
    const lastCheck = new Date(state.lastHealthCheck).getTime();
    return now - lastCheck > HEALTH_CHECK_INTERVAL;
  },
};

export default {
  namespaced: true,
  state,
  mutations,
  actions: appAuthActions,
  getters,
};

/** The subject of the current session token — the scope every app cache is filed under. */
export function currentAuthSubject() {
  return authSubject(localStorage.getItem('token'));
}
