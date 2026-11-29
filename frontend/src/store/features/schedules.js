import { runStoreAction, storeJson, upsertById } from '@/store/_utils/storeApi.js';

const api = (path, opts) => storeJson(path, { requireToken: true, ...opts });

export default {
  namespaced: true,
  state: { schedules: [], runHistory: {}, previewing: null, isLoading: false, error: null },
  mutations: {
    SET_SCHEDULES(state, schedules) { state.schedules = schedules || []; },
    UPSERT_SCHEDULE(state, schedule) { upsertById(state.schedules, schedule); },
    REMOVE_SCHEDULE(state, id) { state.schedules = state.schedules.filter((s) => s.id !== id); },
    SET_RUN_HISTORY(state, { scheduleId, runs }) {
      state.runHistory = { ...state.runHistory, [scheduleId]: runs || [] };
    },
    SET_PREVIEWING(state, preview) { state.previewing = preview; },
    SET_LOADING(state, val) { state.isLoading = val; },
    SET_ERROR(state, err) { state.error = err; },
  },
  actions: {
    fetchSchedules({ commit }) {
      return runStoreAction(commit, async () => {
        const data = await api('/schedules');
        commit('SET_SCHEDULES', data.schedules);
      }, { loading: 'SET_LOADING' });
    },
    fetchByTarget({ commit }, { targetType, targetId }) {
      return runStoreAction(commit, async () => {
        const data = await api(`/schedules/target/${targetType}/${targetId}`);
        return data.schedules || [];
      }, { fallback: [] });
    },
    previewCron({ commit }, { cron, timezone, count = 5 }) {
      return runStoreAction(commit, async () => {
        const data = await api('/schedules/preview', { method: 'POST', body: { cron, timezone, count } });
        commit('SET_PREVIEWING', { cron, previews: data.previews });
        return data.previews;
      }, { rethrow: true });
    },
    createSchedule({ commit }, payload) {
      return runStoreAction(commit, async () => {
        const data = await api('/schedules', { method: 'POST', body: payload });
        commit('UPSERT_SCHEDULE', data.schedule);
        return data.schedule;
      }, { rethrow: true });
    },
    updateSchedule({ commit }, { id, patch }) {
      return runStoreAction(commit, async () => {
        const data = await api(`/schedules/${id}`, { method: 'PATCH', body: patch });
        commit('UPSERT_SCHEDULE', data.schedule);
        return data.schedule;
      }, { rethrow: true });
    },
    fireNow({ commit, dispatch }, id) {
      return runStoreAction(commit, async () => {
        const data = await api(`/schedules/${id}/fire-now`, { method: 'POST' });
        dispatch('fetchSchedules');
        return data.result;
      }, { rethrow: true });
    },
    /** One run with what it produced (`output` is null when nothing was kept). */
    async fetchRun(_context, { scheduleId, runId }) {
      const data = await api(`/schedules/${encodeURIComponent(scheduleId)}/runs/${encodeURIComponent(runId)}`);
      return data.run;
    },
    fetchRunHistory({ commit }, { scheduleId, limit = 50 }) {
      return runStoreAction(commit, async () => {
        const data = await api(`/schedules/${scheduleId}/runs?limit=${limit}`);
        commit('SET_RUN_HISTORY', { scheduleId, runs: data.runs });
        return data.runs;
      }, { fallback: [] });
    },
    deleteSchedule({ commit }, id) {
      return runStoreAction(commit, async () => {
        await api(`/schedules/${id}`, { method: 'DELETE', parse: 'none' });
        commit('REMOVE_SCHEDULE', id);
      }, { rethrow: true });
    },
  },
  getters: {
    allSchedules: (state) => state.schedules,
    enabledSchedules: (state) => state.schedules.filter((s) => s.enabled),
    schedulesForGoal: (state) => (goalId) =>
      state.schedules.filter((s) => s.target_type === 'goal' && s.target_id === goalId),
    nextDueSchedule: (state) => {
      const enabled = state.schedules
        .filter((s) => s.enabled && s.next_run)
        .sort((a, b) => new Date(a.next_run) - new Date(b.next_run));
      return enabled[0] || null;
    },
    isLoading: (state) => state.isLoading,
    error: (state) => state.error,
  },
};
