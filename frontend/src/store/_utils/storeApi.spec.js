import { describe, it, expect, vi, beforeEach } from 'vitest';
import { buildQuery, storeJson, upsertById, runStoreAction } from './storeApi.js';

describe('storeApi helpers', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    const map = new Map();
    Object.defineProperty(globalThis, 'localStorage', {
      value: {
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => map.set(String(k), String(v)),
        removeItem: (k) => map.delete(k),
      },
      configurable: true,
    });
  });

  it('buildQuery omits empty keys and formats non-empty ones', () => {
    expect(buildQuery({ status: 'active', limit: 10, empty: '' }, ['status', 'limit', 'empty', 'missing']))
      .toBe('?status=active&limit=10');
    expect(buildQuery({}, ['status'])).toBe('');
  });

  it('upsertById replaces existing items and prepends/appends new ones', () => {
    const list = [{ id: '1', name: 'a' }];
    upsertById(list, { id: '2', name: 'b' });
    expect(list.map((x) => x.id)).toEqual(['2', '1']);
    upsertById(list, { id: '1', name: 'updated' });
    expect(list[1].name).toBe('updated');
    upsertById(list, { id: '3', name: 'c' }, { prepend: false });
    expect(list[2].id).toBe('3');
  });

  it('storeJson enforces requireToken and surfaces server errors', async () => {
    await expect(storeJson('/test', { requireToken: true })).rejects.toThrow('No authentication token found');
    localStorage.setItem('token', 'tok');
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ error: 'bad input' }),
    });
    await expect(storeJson('/test', { requireToken: true })).rejects.toThrow('bad input');
  });

  it('runStoreAction toggles loading and records errors', async () => {
    const commits = [];
    const commit = (type, payload) => commits.push([type, payload]);
    const res = await runStoreAction(commit, async () => { throw new Error('boom'); }, {
      loading: 'SET_LOADING',
      clearError: true,
      fallback: [],
    });
    expect(res).toEqual([]);
    expect(commits).toEqual([
      ['SET_LOADING', true],
      ['SET_ERROR', null],
      ['SET_ERROR', 'boom'],
      ['SET_LOADING', false],
    ]);
  });
});
