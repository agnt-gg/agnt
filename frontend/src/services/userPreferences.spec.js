/**
 * Cross-device preference sync — client contract.
 *
 * Each of these is a bug a user would actually report, in their words:
 *   "my theme didn't follow me to the laptop"
 *   "my laptop panels got resized to my desktop's widths"
 *   "I changed the theme while it was loading and it flipped back"
 *   "dragging a panel hammers the server"
 *   "it kept flickering between two themes forever"       (the echo loop)
 *   "an old tab I left open reset my theme overnight"
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createStore } from 'vuex';

vi.mock('@/tt.config.js', () => ({
  API_CONFIG: { BASE_URL: 'http://localhost:3333/api' },
}));

const {
  getDeviceId,
  getDeviceLabel,
  hydrateFromServer,
  startPreferenceSync,
  stopPreferenceSync,
  watchPreferenceChanges,
  readRecord,
  _resetForTests,
  _internal,
} = await import('./userPreferences.js');

/** A token naming an account, as the session token does. */
const jwtFor = (id) => `h.${Buffer.from(JSON.stringify({ id })).toString('base64url')}.s`;

const { default: themeModule } = await import('@/store/app/theme.js');

// theme.js exports `state` as a plain object, so every createStore() would
// otherwise share one mutable instance and a commit in one test would leak
// into the next.
const BASE_STATE = structuredClone(themeModule.state);

/**
 * @param sessionValid mirrors userAuth's sessionState tristate resolved to a
 *   boolean. Sync gates on the BACKEND-CONFIRMED session, not on a token
 *   string, so the stub has to model the getter rather than localStorage.
 */
const makeStore = (sessionValid = true) =>
  createStore({
    modules: {
      theme: { ...themeModule, namespaced: true, state: structuredClone(BASE_STATE) },
      userAuth: {
        namespaced: true,
        state: () => ({}),
        getters: { isAuthenticated: () => sessionValid },
      },
    },
  });

let fetchMock;

/** Last PUT body sent, parsed. */
const putBodies = () =>
  fetchMock.mock.calls
    .filter(([, opts]) => opts?.method === 'PUT')
    .map(([, opts]) => JSON.parse(opts.body));

const okJson = (body) => ({ ok: true, status: 200, json: async () => body });

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('token', 'test-jwt');
  _resetForTests();
  vi.useFakeTimers();
  fetchMock = vi.fn().mockResolvedValue(okJson({ success: true, preferences: null }));
  globalThis.fetch = fetchMock;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ───────────────────────────────────────────────────────────────────────────
describe('device identity', () => {
  it('mints an id that satisfies the server validator', () => {
    const id = getDeviceId();
    expect(id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
  });

  it('is stable across calls — a new id every boot would leak device buckets', () => {
    expect(getDeviceId()).toBe(getDeviceId());
  });

  it('persists so a reload keeps the same geometry bucket', () => {
    const first = getDeviceId();
    expect(localStorage.getItem('agnt:deviceId')).toBe(first);
  });

  it('rejects a corrupted stored id rather than sending it and 400ing forever', () => {
    localStorage.setItem('agnt:deviceId', 'not a valid id!!');
    expect(getDeviceId()).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(getDeviceId()).not.toBe('not a valid id!!');
  });

  it('produces a human-recognisable label, not a fingerprint', () => {
    expect(typeof getDeviceLabel()).toBe('string');
    expect(getDeviceLabel().length).toBeGreaterThan(0);
    expect(getDeviceLabel().length).toBeLessThanOrEqual(64);
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('routing: taste syncs globally, pixels stay per-device', () => {
  it('sends theme in the global scope', async () => {
    const store = makeStore();
    startPreferenceSync(store);
    store.commit('theme/SET_THEME', 'cyberpunk');
    await vi.advanceTimersByTimeAsync(500);

    const [body] = putBodies();
    expect(body.global).toEqual({ currentTheme: 'cyberpunk' });
    expect(body.device).toBeUndefined();
  });

  it('sends panel geometry in the device scope, with a deviceId', async () => {
    const store = makeStore();
    startPreferenceSync(store);
    store.commit('theme/SET_PANEL_WIDTHS', { leftWidth: 520, rightWidth: 300 });
    await vi.advanceTimersByTimeAsync(500);

    const [body] = putBodies();
    expect(body.device).toEqual({ leftPanelWidth: 520, rightPanelWidth: 300 });
    expect(body.global).toBeUndefined();
    expect(body.deviceId).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
  });

  it('expands a multi-key mutation into every key it wrote', async () => {
    const store = makeStore();
    startPreferenceSync(store);
    store.commit('theme/SET_THREE_PANEL_WIDTHS', { actualLeftWidth: 300, mainWidth: 800, rightWidth: 400 });
    await vi.advanceTimersByTimeAsync(500);

    expect(putBodies()[0].device).toEqual({
      actualLeftPanelWidth: 300,
      mainContentWidth: 800,
      rightPanelWidth: 400,
    });
  });

  it('sends the Focused/Studio mode in the global scope — it follows the account', async () => {
    const store = makeStore();
    startPreferenceSync(store);
    store.commit('theme/SET_UI_MODE', 'focused'); // the default is studio: this is a change
    await vi.advanceTimersByTimeAsync(500);

    const [body] = putBodies();
    expect(body.global).toEqual({ uiMode: 'focused' });
    expect(body.device).toBeUndefined();
  });

  it('an invalid mode never reaches state, so it is never pushed', async () => {
    const store = makeStore();
    const before = store.state.theme.uiMode;
    startPreferenceSync(store);
    store.commit('theme/SET_UI_MODE', 'classic');
    expect(store.state.theme.uiMode).toBe(before);
    await vi.advanceTimersByTimeAsync(500);
    // The subscriber sees the mutation; it must push nothing, because nothing
    // was applied. (The server allowlist rejects it too — backend test.)
    expect(putBodies()).toHaveLength(0);
  });

  it('ignores mutations that are not synced settings', async () => {
    const store = makeStore();
    startPreferenceSync(store);
    store.commit('theme/SET_PROMO_BANNER_CLOSED', true);
    store.commit('theme/SET_RATE_LIMIT_BANNER_CLOSED', true);
    await vi.advanceTimersByTimeAsync(500);

    expect(putBodies()).toHaveLength(0);
  });

  it('never syncs the background-exists flag — the media itself is not synced', () => {
    expect(_internal.MUTATION_MAP['theme/SET_HAS_CUSTOM_BACKGROUND']).toBeUndefined();
    expect(_internal.MUTATION_MAP['theme/SET_BACKGROUND_FILE_NAME']).toBeUndefined();
  });

  it('every appliable key knows how to read its own current value', () => {
    // A key in APPLY_MAP but not READ_MAP reads as `undefined`, compares
    // unequal to everything, and silently reinstates "re-dispatch and repaint
    // on every boot" for that setting. Adding a preference must not half-land.
    const missing = Object.keys(_internal.APPLY_MAP).filter((k) => !_internal.READ_MAP[k]);
    expect(missing, `APPLY_MAP keys with no READ_MAP entry: ${missing.join(', ')}`).toEqual([]);
  });

  it('reads back exactly what each mutation writes', () => {
    // Guards the three keys whose store field is NOT the preference name
    // (isGreyscaleMode, isAssetPanelFullWidth, and the combined panel widths).
    const store = makeStore();
    const cases = {
      currentTheme: 'nord',
      fontFamily: 'mono',
      greyscaleMode: true,
      panelPosition: 'left',
      assetPanelFullWidth: true,
      uiMode: 'focused',
      bgOpacity: 75,
      bgBlur: 6,
      uiScale: 125,
      leftPanelWidth: 321,
      rightPanelWidth: 654,
      showLeftPanel: false,
      leftPanelCollapsed: true,
    };

    for (const [key, value] of Object.entries(cases)) {
      _internal.APPLY_MAP[key](store, value, store.state.theme);
      expect(_internal.READ_MAP[key](store.state.theme), `round-trip failed for ${key}`).toBe(value);
    }
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('debounce — a drag must not hammer the server', () => {
  it('coalesces a burst into ONE request', async () => {
    const store = makeStore();
    startPreferenceSync(store);
    for (let w = 300; w <= 320; w++) {
      store.commit('theme/SET_PANEL_WIDTHS', { leftWidth: w, rightWidth: 384 });
    }
    await vi.advanceTimersByTimeAsync(500);

    const bodies = putBodies();
    expect(bodies).toHaveLength(1);
    expect(bodies[0].device.leftPanelWidth).toBe(320); // the final value wins
  });

  it('merges both scopes from one burst into a single request', async () => {
    const store = makeStore();
    startPreferenceSync(store);
    store.commit('theme/SET_THEME', 'nord');
    store.commit('theme/SET_UI_SCALE', 110);
    await vi.advanceTimersByTimeAsync(500);

    const bodies = putBodies();
    expect(bodies).toHaveLength(1);
    expect(bodies[0].global).toEqual({ currentTheme: 'nord' });
    expect(bodies[0].device).toEqual({ uiScale: 110 });
  });

  it('stamps updatedAt when the user ACTED, not when the debounce flushed', async () => {
    const store = makeStore();
    startPreferenceSync(store);

    const actedAt = Date.now();
    store.commit('theme/SET_THEME', 'ember');
    await vi.advanceTimersByTimeAsync(500);

    const { updatedAt } = putBodies()[0];
    // Backdating to flush time would let a slow client lose to a stale one.
    expect(updatedAt).toBeGreaterThanOrEqual(actedAt);
    expect(updatedAt).toBeLessThan(actedAt + _internal.PUSH_DEBOUNCE_MS);
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('hydration', () => {
  it('applies a theme set on another device', async () => {
    const store = makeStore();
    fetchMock.mockResolvedValue(
      okJson({ success: true, preferences: { global: { currentTheme: 'cyberpunk' }, device: {} } }),
    );

    await hydrateFromServer(store);
    expect(store.state.theme.currentTheme).toBe('cyberpunk');
  });

  it('applies this device geometry without touching global taste', async () => {
    const store = makeStore();
    fetchMock.mockResolvedValue(
      okJson({ success: true, preferences: { global: {}, device: { leftPanelWidth: 275 } } }),
    );

    await hydrateFromServer(store);
    expect(store.state.theme.leftPanelWidth).toBe(275);
  });

  it('asks for THIS device bucket by id', async () => {
    const store = makeStore();
    await hydrateFromServer(store);
    const [url] = fetchMock.mock.calls[0];
    expect(url).toContain(`deviceId=${getDeviceId()}`);
  });

  it('★ does NOT echo hydrated values back to the server', async () => {
    const store = makeStore();
    fetchMock.mockResolvedValue(
      okJson({ success: true, preferences: { global: { currentTheme: 'midnight' }, device: {} } }),
    );

    startPreferenceSync(store);
    await vi.advanceTimersByTimeAsync(1000);

    // An echo would push the value straight back, bump updatedAt, and let a
    // stale device win the next comparison — forever.
    expect(putBodies()).toHaveLength(0);
  });

  it('★ does NOT undo a change the user made while hydration was in flight', async () => {
    const store = makeStore();
    let resolveFetch;
    fetchMock.mockReturnValue(new Promise((r) => { resolveFetch = r; }));

    startPreferenceSync(store);

    // The user picks a theme before the server responds.
    store.commit('theme/SET_THEME', 'hacker');

    // ...and only now does the (older) server state arrive.
    resolveFetch(okJson({ success: true, preferences: { global: { currentTheme: 'light' }, device: {} } }));
    await vi.advanceTimersByTimeAsync(1000);

    expect(store.state.theme.currentTheme).toBe('hacker');
  });

  it('still applies untouched keys when one key was edited in flight', async () => {
    const store = makeStore();
    let resolveFetch;
    fetchMock.mockReturnValue(new Promise((r) => { resolveFetch = r; }));

    startPreferenceSync(store);
    store.commit('theme/SET_THEME', 'hacker');

    resolveFetch(okJson({
      success: true,
      preferences: { global: { currentTheme: 'light', fontFamily: 'mono' }, device: {} },
    }));
    await vi.advanceTimersByTimeAsync(1000);

    expect(store.state.theme.currentTheme).toBe('hacker'); // user's edit kept
    expect(store.state.theme.fontFamily).toBe('mono');     // other device's setting still lands
  });

  it('ignores unknown keys from a newer server without throwing', async () => {
    const store = makeStore();
    fetchMock.mockResolvedValue(
      okJson({ success: true, preferences: { global: { futureKey: 'x', currentTheme: 'nord' }, device: {} } }),
    );

    await expect(hydrateFromServer(store)).resolves.toBeTruthy();
    expect(store.state.theme.currentTheme).toBe('nord');
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('degrades quietly', () => {
  it('does not sync for a session the backend has not confirmed', async () => {
    // A token string in localStorage is NOT a session. Gating on one is how
    // the app came to render a full UI for an unverified user; preferences
    // must not reintroduce that by making requests boot deliberately defers.
    localStorage.setItem('token', 'stale-jwt');
    const store = makeStore(false);
    startPreferenceSync(store);
    store.commit('theme/SET_THEME', 'rose');
    await vi.advanceTimersByTimeAsync(500);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(store.state.theme.currentTheme).toBe('rose'); // still works locally
    expect(localStorage.getItem('currentTheme')).toBe('rose');
  });

  it('reports an unverified session distinctly when hydrating', async () => {
    const store = makeStore(false);
    await expect(hydrateFromServer(store)).resolves.toEqual({ skipped: 'unverified-session' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('survives an offline hydrate and leaves local state alone', async () => {
    const store = makeStore();
    const before = store.state.theme.currentTheme;
    fetchMock.mockRejectedValue(new Error('network down'));

    await expect(hydrateFromServer(store)).resolves.toEqual({ skipped: 'offline' });
    expect(store.state.theme.currentTheme).toBe(before);
  });

  it('survives a failed push without losing the local change', async () => {
    const store = makeStore();
    startPreferenceSync(store);
    fetchMock.mockRejectedValue(new Error('500'));

    store.commit('theme/SET_THEME', 'ember');
    await vi.advanceTimersByTimeAsync(500);

    expect(store.state.theme.currentTheme).toBe('ember');
    expect(localStorage.getItem('currentTheme')).toBe('ember');
  });

  /**
   * Fail the first N PUTs and let everything else through.
   *
   * Method-aware on purpose: startPreferenceSync issues a GET before any PUT,
   * so a bare mockRejectedValueOnce is swallowed by the hydrate and the push
   * under test quietly succeeds — the test then passes for the wrong reason.
   */
  const failPuts = (n) => {
    let failures = 0;
    fetchMock.mockImplementation((_url, opts = {}) => {
      if (opts.method === 'PUT' && failures < n) {
        failures += 1;
        return Promise.reject(new Error('network down'));
      }
      return Promise.resolve(okJson({ success: true, preferences: null }));
    });
  };

  it('★ re-sends a change whose push failed, instead of dropping it silently', async () => {
    const store = makeStore();
    startPreferenceSync(store);

    // The local write already succeeded, so a dropped push is invisible: the
    // theme is applied HERE and nowhere else, forever, with no error anywhere.
    failPuts(1);
    store.commit('theme/SET_THEME', 'ember');
    await vi.advanceTimersByTimeAsync(500);
    expect(putBodies()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(3000); // past the 2s retry backoff

    const bodies = putBodies();
    expect(bodies).toHaveLength(2);
    expect(bodies[1].global).toEqual({ currentTheme: 'ember' });
  });

  it('lets a newer change win when merging a failed batch back in', async () => {
    const store = makeStore();
    startPreferenceSync(store);

    failPuts(1);
    store.commit('theme/SET_THEME', 'ember');
    await vi.advanceTimersByTimeAsync(500);

    // Changed again while the retry was pending: the newer value is the user's
    // real intent and must not be reverted by the replayed batch.
    store.commit('theme/SET_THEME', 'nord');
    await vi.advanceTimersByTimeAsync(3000);

    const last = putBodies().at(-1);
    expect(last.global.currentTheme).toBe('nord');
  });

  it('backs off rather than hammering a server that is down', async () => {
    const store = makeStore();
    startPreferenceSync(store);
    fetchMock.mockRejectedValue(new Error('503'));

    store.commit('theme/SET_THEME', 'ember');
    await vi.advanceTimersByTimeAsync(500);
    const afterFirst = putBodies().length;

    // 10s of downtime: with a 2s base doubling to 4s and 8s this is ~3 more
    // attempts, not the ~25 a fixed debounce-interval retry would produce.
    await vi.advanceTimersByTimeAsync(10000);
    const attempts = putBodies().length - afterFirst;
    expect(attempts).toBeGreaterThan(0);
    expect(attempts).toBeLessThan(6);
  });

  it('tolerates a server returning no preferences block', async () => {
    const store = makeStore();
    fetchMock.mockResolvedValue(okJson({ success: true }));
    await expect(hydrateFromServer(store)).resolves.toEqual({ skipped: 'empty' });
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('hydration repaint window', () => {
  const hydrating = () => document.documentElement.classList.contains('prefs-hydrating');

  it('★ keeps the class on long enough for the transition to actually run', async () => {
    const store = makeStore();
    fetchMock.mockResolvedValue(
      okJson({ success: true, preferences: { global: { currentTheme: 'cyberpunk' }, device: {} } }),
    );

    await hydrateFromServer(store);
    // The apply loop is synchronous. Removing the class at the end of it would
    // take it off in the same frame it went on, and the browser would never
    // run the transition at all — the easing would silently never happen.
    expect(hydrating()).toBe(true);

    await vi.advanceTimersByTimeAsync(500);
    expect(hydrating()).toBe(false);
  });

  it('does not open the window when the server agrees with local state', async () => {
    const store = makeStore();
    fetchMock.mockResolvedValue(okJson({ success: true, preferences: { global: {}, device: {} } }));

    await hydrateFromServer(store);
    // The common case. Transitioning every element for a repaint that never
    // happens is pure cost.
    expect(hydrating()).toBe(false);
  });

  it('★ does not open the window when the server ECHOES what is already applied', async () => {
    // The realistic common boot, and the one an empty payload does NOT cover:
    // the server returns real values that happen to match what localStorage
    // already painted. Verified in a real browser first — this case opened the
    // window on every boot until the READ_MAP comparison existed.
    const store = makeStore();
    const s = store.state.theme;
    fetchMock.mockResolvedValue(
      okJson({
        success: true,
        preferences: {
          global: { currentTheme: s.currentTheme, fontFamily: s.fontFamily, bgOpacity: s.bgOpacity },
          device: { uiScale: s.uiScale, leftPanelWidth: s.leftPanelWidth },
        },
      }),
    );

    const result = await hydrateFromServer(store);

    expect(hydrating()).toBe(false);
    expect(result.applied).toEqual([]);
    expect(result.unchanged).toEqual(
      expect.arrayContaining(['currentTheme', 'fontFamily', 'bgOpacity', 'uiScale', 'leftPanelWidth']),
    );
  });

  it('still applies the keys that DO differ when others agree', async () => {
    const store = makeStore();
    const s = store.state.theme;
    fetchMock.mockResolvedValue(
      okJson({
        success: true,
        preferences: {
          global: { currentTheme: s.currentTheme, fontFamily: 'mono' },
          device: {},
        },
      }),
    );

    const result = await hydrateFromServer(store);

    expect(result.unchanged).toContain('currentTheme');
    expect(result.applied).toEqual(['fontFamily']);
    expect(hydrating()).toBe(true); // one real change still earns the window
  });

  it('does not leave the app stuck transitioning when an apply throws', async () => {
    const store = makeStore();
    vi.spyOn(store, 'dispatch').mockImplementation(() => {
      throw new Error('boom');
    });
    fetchMock.mockResolvedValue(
      okJson({ success: true, preferences: { global: { currentTheme: 'nord' }, device: {} } }),
    );

    await hydrateFromServer(store);
    await vi.advanceTimersByTimeAsync(500);
    expect(hydrating()).toBe(false);
  });
});

describe('session teardown — sign-out no longer reloads the page', () => {
  it('★ never sends one user\u2019s queued preferences under the next user\u2019s token', async () => {
    const store = makeStore();
    startPreferenceSync(store);

    store.commit('theme/SET_THEME', 'ember'); // queued, not yet flushed
    stopPreferenceSync();                     // endSession fires here
    await vi.advanceTimersByTimeAsync(2000);

    expect(putBodies()).toHaveLength(0);
  });

  it('stops watching the store, so a later change is not attributed to the old session', async () => {
    const store = makeStore();
    startPreferenceSync(store);
    stopPreferenceSync();

    store.commit('theme/SET_THEME', 'nord');
    await vi.advanceTimersByTimeAsync(2000);

    expect(putBodies()).toHaveLength(0);
  });

  it('one account\u2019s choice neither suppresses nor reaches the next account', async () => {
    localStorage.setItem('token', jwtFor('alice'));
    const store = makeStore();
    startPreferenceSync(store);
    fetchMock.mockRejectedValue(new Error('offline')); // alice's change never reaches the server
    store.commit('theme/SET_THEME', 'ember');
    stopPreferenceSync();
    _resetForTests();

    localStorage.setItem('token', jwtFor('bob'));
    const next = makeStore();
    fetchMock.mockReset();
    fetchMock.mockImplementation((url, opts = {}) =>
      Promise.resolve(okJson(opts.method === 'PUT' ? { success: true } : { success: true, preferences: { global: { currentTheme: 'rose' }, device: {} } })),
    );
    const result = await hydrateFromServer(next);
    await vi.advanceTimersByTimeAsync(500);

    expect(result.applied).toContain('currentTheme');
    expect(next.state.theme.currentTheme).toBe('rose');
    expect(putBodies()).toHaveLength(0); // nothing of alice's goes up under bob
    expect(readRecord('alice').currentTheme).toMatchObject({ value: 'ember', synced: false }); // kept for alice
  });

  it('drops a retry that was pending when the session ended', async () => {
    const store = makeStore();
    startPreferenceSync(store);
    fetchMock.mockRejectedValue(new Error('offline'));

    store.commit('theme/SET_THEME', 'ember');
    await vi.advanceTimersByTimeAsync(500);
    const beforeStop = putBodies().length;

    stopPreferenceSync();
    await vi.advanceTimersByTimeAsync(30000);

    expect(putBodies()).toHaveLength(beforeStop);
  });
});

describe('never takes session boot down with it', () => {
  it('★ does not throw on a store it cannot subscribe to', () => {
    // startPreferenceSync runs inside sessionBoot's idle() — a timer with no
    // caller — so a synchronous throw escapes as an unhandled ERROR and aborts
    // every step queued after it (run resumption, channel reclaim). Preferences
    // are cosmetic and must never be able to do that.
    expect(() => startPreferenceSync({})).not.toThrow();
    expect(() => startPreferenceSync(null)).not.toThrow();
  });

  it('does not throw when hydration blows up synchronously', () => {
    const store = makeStore();
    fetchMock.mockImplementation(() => {
      throw new Error('synchronous explosion');
    });
    expect(() => startPreferenceSync(store)).not.toThrow();
  });
});

describe('transport', () => {
  it('owns Authorization — a caller cannot override or drop it', async () => {
    const store = makeStore();
    localStorage.setItem('token', 'real-jwt');
    fetchMock.mockResolvedValue(okJson({ success: true, preferences: null }));

    await hydrateFromServer(store);

    const [, opts] = fetchMock.mock.calls[0];
    expect(opts.headers.Authorization).toBe('Bearer real-jwt');
  });
});

describe('localStorage stays the first-paint source', () => {
  it('a synced value is written to localStorage so the NEXT boot paints it instantly', async () => {
    const store = makeStore();
    fetchMock.mockResolvedValue(
      okJson({ success: true, preferences: { global: { currentTheme: 'nord' }, device: {} } }),
    );

    await hydrateFromServer(store);
    // Without this the feature would only work while online, and every reload
    // would flash the old theme before the network answered.
    expect(localStorage.getItem('currentTheme')).toBe('nord');
  });
});


// ───────────────────────────────────────────────────────────────────────────
describe('a value the server refuses is kept, not lost on restart', () => {
  // The bug: Focused chosen against a backend whose allowlist did not have
  // 'focused' yet. The PUT came back 200 with result.global.rejected, the
  // client called it saved, and the next boot hydrated the server's 'studio'
  // over it.
  const refused = { success: true, result: { global: { applied: [], deleted: [], rejected: [{ key: 'uiMode', reason: 'not one of simple|studio' }], staleIgnored: false } } };
  const accepted = { success: true, result: { global: { applied: ['uiMode'], deleted: [], rejected: [], staleIgnored: false } } };
  const serverHas = (uiMode) => ({ success: true, preferences: { global: { uiMode }, device: {} } });
  const respond = ({ get, put }) => (url, opts = {}) => Promise.resolve(okJson(opts.method === 'PUT' ? put : get));

  it('★ regression: Focused survives a restart when the server refused it', async () => {
    // Session 1: choose Focused; the server refuses it.
    const store = makeStore();
    store.commit('theme/SET_UI_MODE', 'studio'); // where it started, before any watching
    fetchMock.mockImplementation(respond({ get: { success: true, preferences: null }, put: refused }));
    startPreferenceSync(store);
    await vi.advanceTimersByTimeAsync(0);
    store.commit('theme/SET_UI_MODE', 'focused');
    await vi.advanceTimersByTimeAsync(500);
    expect(putBodies().at(-1).global).toEqual({ uiMode: 'focused' });
    expect(readRecord('signed-out').uiMode).toMatchObject({ value: 'focused', synced: false });

    // Restart: the browser still says Focused; the server still says Studio.
    _resetForTests();
    fetchMock.mockReset();
    fetchMock.mockImplementation(respond({ get: serverHas('studio'), put: accepted }));
    const restarted = makeStore();
    restarted.commit('theme/SET_UI_MODE', 'focused'); // what theme.js reads from localStorage at boot

    const outcome = await hydrateFromServer(restarted);
    expect(restarted.state.theme.uiMode).toBe('focused');
    expect(outcome.skipped).toContain('uiMode');
  });

  it('re-sends the refused value on the next start, and clears the record once accepted', async () => {
    localStorage.setItem('agnt:prefs-unsynced', JSON.stringify({ uiMode: 'global' }));
    const store = makeStore();
    store.commit('theme/SET_UI_MODE', 'focused');
    fetchMock.mockImplementation(respond({ get: serverHas('studio'), put: accepted }));

    await hydrateFromServer(store);
    await vi.advanceTimersByTimeAsync(500);

    expect(putBodies().at(-1).global).toEqual({ uiMode: 'focused' });
    expect(localStorage.getItem('agnt:prefs-unsynced')).toBeNull();
  });

  it('another device\'s later choice still arrives; an earlier one never replaces this one', async () => {
    const store = makeStore();
    store.commit('theme/SET_UI_MODE', 'studio');
    fetchMock.mockImplementation(respond({ get: { success: true, preferences: null }, put: accepted }));
    startPreferenceSync(store);
    await vi.advanceTimersByTimeAsync(0);
    const chosenAt = Date.now();
    store.commit('theme/SET_UI_MODE', 'focused');
    await vi.advanceTimersByTimeAsync(500);
    expect(readRecord('signed-out').uiMode).toMatchObject({ value: 'focused', synced: true });

    const restartWith = async (serverAt) => {
      _resetForTests();
      fetchMock.mockReset();
      fetchMock.mockImplementation(respond({ get: { success: true, preferences: { global: { uiMode: 'studio' }, device: {}, changedAt: { global: { uiMode: serverAt } } } }, put: accepted }));
      const restarted = makeStore();
      restarted.commit('theme/SET_UI_MODE', localStorage.getItem('uiMode')); // paints focused: what theme.js reads at boot
      await hydrateFromServer(restarted);
      return restarted.state.theme.uiMode;
    };
    expect(await restartWith(chosenAt - 60000)).toBe('focused'); // older: never replaces this choice
    expect(await restartWith(chosenAt + 60000)).toBe('studio'); // provably newer: it arrives
  });

  it('ignores a malformed record and the whole-scope "*" rejection', async () => {
    localStorage.setItem('agnt:prefs-unsynced', '{not json');
    const store = makeStore();
    fetchMock.mockImplementation(respond({ get: serverHas('studio'), put: accepted }));
    await hydrateFromServer(store);
    expect(store.state.theme.uiMode).toBe('studio');

    fetchMock.mockImplementation(respond({ get: { success: true, preferences: null }, put: { success: true, result: { device: { applied: [], rejected: [{ key: '*', reason: 'missing deviceId' }] } } } }));
    startPreferenceSync(store);
    await vi.advanceTimersByTimeAsync(0);
    store.commit('theme/SET_UI_SCALE', 1.1);
    await vi.advanceTimersByTimeAsync(500);
    expect(localStorage.getItem('agnt:prefs-unsynced')).toBeNull();
  });
});

// ───────────────────────────────────────────────────────────────────────────
describe('a choice is never lost or overwritten (each case reproduced before the fix)', () => {
  const serverSays = (global, changedAt) => ({ success: true, preferences: { global, device: {}, ...(changedAt ? { changedAt: { global: changedAt } } : {}) } });
  const respond = ({ get, put = { success: true, result: { global: { applied: ['currentTheme'], deleted: [], rejected: [], ignored: [] } } } }) => (url, opts = {}) =>
    Promise.resolve(okJson(opts.method === 'PUT' ? put : get));
  /** A restart: a fresh store painted from what localStorage holds, then hydration. */
  const restart = async () => {
    _resetForTests();
    const restarted = makeStore();
    restarted.commit('theme/SET_THEME', localStorage.getItem('currentTheme')); // theme.js reads this at boot
    await hydrateFromServer(restarted);
    await vi.advanceTimersByTimeAsync(500);
    return restarted;
  };

  it('★ quitting within the 0.4 s wait: the choice survives the restart and is sent', async () => {
    localStorage.setItem('token', jwtFor('nathan'));
    fetchMock.mockImplementation(respond({ get: serverSays({ currentTheme: 'dark' }) }));
    const store = makeStore();
    startPreferenceSync(store);
    await vi.advanceTimersByTimeAsync(0);
    store.commit('theme/SET_THEME', 'everforest');
    stopPreferenceSync(); // the app quits before the push goes out
    expect(putBodies()).toHaveLength(0);

    const restarted = await restart();
    expect(restarted.state.theme.currentTheme).toBe('everforest');
    expect(putBodies().at(-1).global).toEqual({ currentTheme: 'everforest' });
  });

  it('★ a change while the sign-in is not confirmed is kept, then sent once it is', async () => {
    localStorage.setItem('token', jwtFor('nathan'));
    const unconfirmed = makeStore(false);
    watchPreferenceChanges(unconfirmed); // main.js watches from app start
    unconfirmed.commit('theme/SET_THEME', 'everforest');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(readRecord('nathan').currentTheme).toMatchObject({ value: 'everforest', synced: false });

    fetchMock.mockImplementation(respond({ get: serverSays({ currentTheme: 'dark' }) }));
    const restarted = await restart();
    expect(restarted.state.theme.currentTheme).toBe('everforest');
    expect(putBodies().at(-1).global).toEqual({ currentTheme: 'everforest' });
  });

  it('★ the server ignoring a change (it holds a newer one) shows the newer value at once', async () => {
    localStorage.setItem('token', jwtFor('nathan'));
    fetchMock.mockImplementation(respond({
      get: { success: true, preferences: null },
      put: { success: true, result: { global: { applied: [], deleted: [], rejected: [], ignored: [{ key: 'currentTheme', value: 'nord', changedAt: Date.now() + 5000 }] } } },
    }));
    const store = makeStore();
    startPreferenceSync(store);
    await vi.advanceTimersByTimeAsync(0);
    store.commit('theme/SET_THEME', 'everforest');
    await vi.advanceTimersByTimeAsync(500);

    expect(store.state.theme.currentTheme).toBe('nord');
    expect(readRecord('nathan').currentTheme).toMatchObject({ value: 'nord', synced: true });
    expect(putBodies()).toHaveLength(1); // the shown value is not echoed back
  });

  it('control: a saved choice stays after a restart', async () => {
    localStorage.setItem('token', jwtFor('nathan'));
    fetchMock.mockImplementation(respond({ get: { success: true, preferences: null } }));
    const store = makeStore();
    startPreferenceSync(store);
    await vi.advanceTimersByTimeAsync(0);
    store.commit('theme/SET_THEME', 'everforest');
    await vi.advanceTimersByTimeAsync(500);
    expect(readRecord('nathan').currentTheme.synced).toBe(true);

    fetchMock.mockImplementation(respond({ get: serverSays({ currentTheme: 'everforest' }, { currentTheme: readRecord('nathan').currentTheme.at }) }));
    const restarted = await restart();
    expect(restarted.state.theme.currentTheme).toBe('everforest');
  });

  it('a change made while signed out is adopted by the next account to sign in', async () => {
    localStorage.removeItem('token');
    const signedOut = makeStore(false);
    watchPreferenceChanges(signedOut);
    signedOut.commit('theme/SET_THEME', 'nord');
    expect(readRecord('signed-out').currentTheme).toMatchObject({ value: 'nord', synced: false });

    localStorage.setItem('token', jwtFor('nathan'));
    fetchMock.mockImplementation(respond({ get: serverSays({ currentTheme: 'dark' }, { currentTheme: 1 }) }));
    const restarted = await restart();
    expect(restarted.state.theme.currentTheme).toBe('nord');
    expect(putBodies().at(-1).global).toEqual({ currentTheme: 'nord' });
    expect(readRecord('signed-out')).toEqual({});
  });

  it('a new device takes the account\u2019s settings', async () => {
    localStorage.setItem('token', jwtFor('nathan'));
    fetchMock.mockImplementation(respond({ get: serverSays({ currentTheme: 'everforest', fontFamily: 'mono' }, { currentTheme: 5, fontFamily: 5 }) }));
    const store = makeStore();
    await hydrateFromServer(store);
    expect(store.state.theme.currentTheme).toBe('everforest');
    expect(store.state.theme.fontFamily).toBe('mono');
    expect(putBodies()).toHaveLength(0);
  });

  it('★ the first start of this build keeps what the device shows, and never sends it', async () => {
    // Upgraded install: localStorage holds a theme the account does not; no record exists yet.
    // Before the fix this device sent `light` dated level with the account's `dark`, the server
    // kept the equal-dated value, and every other device of the account turned light.
    localStorage.setItem('token', jwtFor('nathan'));
    localStorage.setItem('currentTheme', 'light');
    fetchMock.mockImplementation(respond({ get: serverSays({ currentTheme: 'dark', fontFamily: 'mono' }, { currentTheme: 70, fontFamily: 70 }) }));
    const store = makeStore();
    store.commit('theme/SET_THEME', 'light'); // painted from localStorage
    startPreferenceSync(store);
    await vi.advanceTimersByTimeAsync(500);

    expect(store.state.theme.currentTheme).toBe('light'); // kept on this device
    expect(store.state.theme.fontFamily).toBe('mono'); // never set here: the account's applies
    expect(putBodies()).toHaveLength(0); // the account keeps `dark`
    expect(readRecord('nathan').currentTheme).toMatchObject({ value: 'light', at: 70, upgrade: true });
  });

  it('★ after a restart the carried-over value is still kept and still not sent', async () => {
    localStorage.setItem('token', jwtFor('nathan'));
    localStorage.setItem('currentTheme', 'light');
    fetchMock.mockImplementation(respond({ get: serverSays({ currentTheme: 'dark' }, { currentTheme: 70 }) }));
    const store = makeStore();
    store.commit('theme/SET_THEME', 'light');
    startPreferenceSync(store);
    await vi.advanceTimersByTimeAsync(500);

    const restarted = await restart();
    expect(restarted.state.theme.currentTheme).toBe('light');
    expect(putBodies()).toHaveLength(0);
  });

  it('★ a choice made on another device after the upgrade replaces the carried-over value', async () => {
    localStorage.setItem('token', jwtFor('nathan'));
    localStorage.setItem('currentTheme', 'light');
    fetchMock.mockImplementation(respond({ get: serverSays({ currentTheme: 'dark' }, { currentTheme: 70 }) }));
    const store = makeStore();
    store.commit('theme/SET_THEME', 'light');
    startPreferenceSync(store);
    await vi.advanceTimersByTimeAsync(500);

    fetchMock.mockImplementation(respond({ get: serverSays({ currentTheme: 'nord' }, { currentTheme: 90 }) }));
    const restarted = await restart();
    expect(restarted.state.theme.currentTheme).toBe('nord');
    expect(readRecord('nathan').currentTheme).toMatchObject({ value: 'nord', at: 90, synced: true });
    expect(putBodies()).toHaveLength(0);
  });

  it('a choice made here after the upgrade is sent as usual', async () => {
    localStorage.setItem('token', jwtFor('nathan'));
    localStorage.setItem('currentTheme', 'light');
    fetchMock.mockImplementation(respond({ get: serverSays({ currentTheme: 'dark' }, { currentTheme: 70 }) }));
    const store = makeStore();
    store.commit('theme/SET_THEME', 'light');
    startPreferenceSync(store);
    await vi.advanceTimersByTimeAsync(500);

    store.commit('theme/SET_THEME', 'ember');
    await vi.advanceTimersByTimeAsync(500);
    expect(putBodies().at(-1).global).toEqual({ currentTheme: 'ember' });
  });

  it('a carried-over value equal to the account\u2019s is simply confirmed', async () => {
    localStorage.setItem('token', jwtFor('nathan'));
    localStorage.setItem('currentTheme', 'dark');
    fetchMock.mockImplementation(respond({ get: serverSays({ currentTheme: 'dark' }, { currentTheme: 70 }) }));
    const store = makeStore();
    store.commit('theme/SET_THEME', 'dark');
    startPreferenceSync(store);
    await vi.advanceTimersByTimeAsync(500);
    expect(readRecord('nathan').currentTheme).toEqual({ scope: 'global', value: 'dark', at: 70, synced: true });
    expect(putBodies()).toHaveLength(0);
  });

  it('that happens once per device: the next account to sign in takes its own settings', async () => {
    localStorage.setItem('token', jwtFor('nathan'));
    localStorage.setItem('currentTheme', 'everforest');
    const first = makeStore();
    first.commit('theme/SET_THEME', 'everforest');
    watchPreferenceChanges(first);
    _resetForTests();

    localStorage.setItem('token', jwtFor('sherry'));
    fetchMock.mockImplementation(respond({ get: serverSays({ currentTheme: 'rose' }, { currentTheme: 70 }) }));
    const next = makeStore();
    next.commit('theme/SET_THEME', 'everforest'); // the browser still paints nathan's theme
    startPreferenceSync(next);
    await vi.advanceTimersByTimeAsync(500);

    expect(next.state.theme.currentTheme).toBe('rose');
    expect(putBodies()).toHaveLength(0);
  });

  it('every synced setting has a scope for that first start', () => {
    const scoped = new Set(Object.values(_internal.MUTATION_MAP).flatMap((entry) => Object.keys(entry.pick({}) || {})));
    expect(Object.keys(_internal.READ_MAP).filter((key) => !scoped.has(key))).toEqual([]);
  });

  it('a commit that changes nothing is not a choice', async () => {
    localStorage.setItem('token', jwtFor('nathan'));
    const store = makeStore();
    watchPreferenceChanges(store);
    store.commit('theme/SET_THEME', store.state.theme.currentTheme);
    expect(readRecord('nathan')).toEqual({});
  });

  it('signing out while the start-up request is out applies nothing', async () => {
    localStorage.setItem('token', jwtFor('nathan'));
    let answer;
    fetchMock.mockReturnValue(new Promise((r) => { answer = r; }));
    const store = makeStore();
    const before = store.state.theme.currentTheme;
    const pending = hydrateFromServer(store);
    stopPreferenceSync();
    answer(okJson(serverSays({ currentTheme: 'rose' }, { currentTheme: Date.now() + 1000 })));
    expect(await pending).toEqual({ skipped: 'stopped' });
    expect(store.state.theme.currentTheme).toBe(before);
  });
});
