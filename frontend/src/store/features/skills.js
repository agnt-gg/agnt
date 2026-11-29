import { runStoreAction, storeJson } from '@/store/_utils/storeApi.js';

const api = (path, opts) => storeJson(path, { requireToken: true, ...opts });

export default {
  namespaced: true,
  state: {
    skills: [],
    discoveredSkills: [],
    discoveryLastScan: null,
    discoveryScanLocations: [],
    isLoading: false,
    isDiscoveryLoading: false,
    error: null,
    categories: ['general', 'support', 'development', 'marketing', 'productivity', 'communication', 'analytics', 'finance', 'design', 'sales'],
  },
  mutations: {
    SET_SKILLS(state, skills) { state.skills = skills || []; },
    ADD_SKILL(state, skill) { state.skills.push(skill); },
    UPDATE_SKILL(state, updated) {
      const index = state.skills.findIndex((s) => s.id === updated.id);
      if (index !== -1) state.skills.splice(index, 1, updated);
    },
    DELETE_SKILL(state, id) { state.skills = state.skills.filter((s) => s.id !== id); },
    SET_DISCOVERED_SKILLS(state, { skills, lastScan, scanLocations }) {
      state.discoveredSkills = skills || [];
      state.discoveryLastScan = lastScan || null;
      state.discoveryScanLocations = scanLocations || [];
    },
    SET_LOADING(state, val) { state.isLoading = val; },
    SET_DISCOVERY_LOADING(state, val) { state.isDiscoveryLoading = val; },
    SET_ERROR(state, err) { state.error = err; },
  },
  actions: {
    fetchSkills({ commit }) {
      return runStoreAction(commit, async () => {
        const data = await api('/skills/');
        commit('SET_SKILLS', data.skills || []);
      }, { loading: 'SET_LOADING' });
    },
    createSkill({ commit }, skillData) {
      return runStoreAction(commit, async () => {
        const data = await api('/skills/', { method: 'POST', body: { skill: skillData } });
        if (data.skill) commit('ADD_SKILL', data.skill);
        return data;
      }, { loading: 'SET_LOADING', rethrow: true });
    },
    updateSkill({ commit }, { id, skill }) {
      return runStoreAction(commit, async () => {
        const data = await api(`/skills/${id}`, { method: 'PUT', body: { skill } });
        if (data.skill) commit('UPDATE_SKILL', data.skill);
        return data;
      }, { loading: 'SET_LOADING', rethrow: true });
    },
    deleteSkill({ commit }, id) {
      return runStoreAction(commit, async () => {
        await api(`/skills/${id}`, { method: 'DELETE', parse: 'none' });
        commit('DELETE_SKILL', id);
      }, { loading: 'SET_LOADING', rethrow: true });
    },
    importSkillMd({ commit }, content) {
      return runStoreAction(commit, async () => {
        const data = await api('/skills/import', { method: 'POST', body: { content } });
        if (data.skill) commit('ADD_SKILL', data.skill);
        return data;
      }, { loading: 'SET_LOADING', rethrow: true });
    },
    exportSkillMd(_, skillId) {
      return api(`/skills/${skillId}/export`, { parse: 'text' });
    },
    fetchDiscoveredSkills({ commit }) {
      return runStoreAction(commit, async () => {
        const data = await api('/skills/discovered/');
        commit('SET_DISCOVERED_SKILLS', {
          skills: data.skills || [],
          lastScan: data.lastScan,
          scanLocations: data.scanLocations,
        });
        return data;
      }, { loading: 'SET_DISCOVERY_LOADING' });
    },
    rescanSkills({ commit }) {
      return runStoreAction(commit, async () => {
        const data = await api('/skills/discovered/rescan', { method: 'POST' });
        commit('SET_DISCOVERED_SKILLS', {
          skills: data.skills || [],
          lastScan: data.lastScan,
          scanLocations: [],
        });
        return data;
      }, { loading: 'SET_DISCOVERY_LOADING', rethrow: true });
    },
    importDiscoveredSkill({ commit }, skillName) {
      return runStoreAction(commit, async () => {
        const data = await api(`/skills/discovered/${skillName}/import`, { method: 'POST' });
        if (data.skill) commit('ADD_SKILL', data.skill);
        return data;
      }, { loading: 'SET_LOADING', rethrow: true });
    },
  },
  getters: {
    allSkills: (state) => state.skills,
    getSkillById: (state) => (id) => state.skills.find((s) => s.id === id),
    isLoading: (state) => state.isLoading,
    skillCategories: (state) => {
      const skillCats = state.skills.map((s) => s.category || 'general').filter(Boolean);
      return [...new Set([...state.categories, ...skillCats])].sort();
    },
    discoveredSkills: (state) => state.discoveredSkills,
    discoveryLastScan: (state) => state.discoveryLastScan,
    discoveryScanLocations: (state) => state.discoveryScanLocations,
    isDiscoveryLoading: (state) => state.isDiscoveryLoading,
  },
};
