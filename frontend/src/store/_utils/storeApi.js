import { API_CONFIG } from '@/tt.config.js';
import { apiFetch, getAuthToken } from '@/utils/apiFetch.js';

export function buildQuery(params = {}, keys) {
  const qs = new URLSearchParams();
  for (const key of keys) {
    if (params[key] !== undefined && params[key] !== null && params[key] !== '') {
      qs.append(key, params[key]);
    }
  }
  const str = qs.toString();
  return str ? `?${str}` : '';
}

export async function storeJson(path, {
  method,
  body,
  requireToken = false,
  parse = 'json',
  credentials = 'include',
} = {}) {
  if (requireToken && !getAuthToken()) {
    throw new Error('No authentication token found');
  }
  const init = {};
  if (method) init.method = method;
  if (credentials !== undefined) init.credentials = credentials;
  if (body !== undefined) {
    init.body = typeof body === 'string' || (typeof FormData !== 'undefined' && body instanceof FormData)
      ? body
      : JSON.stringify(body);
  }
  const res = await apiFetch(`${API_CONFIG.BASE_URL}${path}`, init);
  if (parse === 'text') {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  }
  if (parse === 'none') {
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return null;
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  return data;
}

export function upsertById(list, item, { prepend = true } = {}) {
  if (!item || !item.id) return;
  const idx = list.findIndex((x) => x.id === item.id);
  if (idx >= 0) list.splice(idx, 1, item);
  else if (prepend) list.unshift(item);
  else list.push(item);
}

export async function runStoreAction(commit, fn, {
  loading = null,
  error = 'SET_ERROR',
  clearError = false,
  rethrow = false,
  fallback,
  logLabel = null,
} = {}) {
  if (loading) commit(loading, true);
  if (clearError && error) commit(error, null);
  try {
    return await fn();
  } catch (err) {
    if (logLabel) console.error(logLabel, err);
    if (error) commit(error, err.message);
    if (rethrow) throw err;
    return fallback;
  } finally {
    if (loading) commit(loading, false);
  }
}
