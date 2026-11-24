import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Preferences as one row per setting. Real sqlite3 in memory: the newer-only rule is a SQL
 * predicate, so a mocked driver would prove nothing about it.
 */
vi.mock('./database/index.js', async () => {
  const { default: sqlite3 } = await import('sqlite3');
  return { default: new sqlite3.Database(':memory:') };
});

const { default: db } = await import('./database/index.js');
const { default: UserModel } = await import('./UserModel.js');
const { initializePreferenceSchema, copyPreferenceColumn } = await import('./database/preferenceSchema.js');

const run = (sql, params = []) => new Promise((resolve, reject) => db.run(sql, params, (err) => (err ? reject(err) : resolve())));
const all = (sql, params = []) => new Promise((resolve, reject) => db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows))));
const column = async (id) => JSON.parse((await all('SELECT preferences FROM users WHERE id = ?', [id]))[0].preferences);
const DEV = 'dev-mac';

beforeEach(async () => {
  for (const t of ['users', 'user_preferences', 'user_preference_devices']) await run(`DROP TABLE IF EXISTS ${t}`);
  await run('CREATE TABLE users (id TEXT PRIMARY KEY, preferences TEXT, updated_at TEXT)');
  await run("INSERT INTO users (id) VALUES ('u1')");
});

afterAll(() => new Promise((resolve) => db.close(resolve)));

describe('bringing users.preferences into rows', () => {
  it('copies every setting with its time, and running again changes nothing', async () => {
    await run('UPDATE users SET preferences = ? WHERE id = ?', [
      JSON.stringify({ global: { currentTheme: 'everforest', uiMode: 'studio' }, devices: { [DEV]: { prefs: { uiScale: 110 }, label: 'Mac', updatedAt: 50 } }, updatedAt: 40 }),
      'u1',
    ]);
    expect(await initializePreferenceSchema(db)).toBe(3);
    const rows = await all('SELECT scope, device_id, key, value, changed_at FROM user_preferences ORDER BY key');
    expect(rows).toEqual([
      { scope: 'global', device_id: '', key: 'currentTheme', value: '"everforest"', changed_at: 40 },
      { scope: 'global', device_id: '', key: 'uiMode', value: '"studio"', changed_at: 40 },
      { scope: 'device', device_id: DEV, key: 'uiScale', value: '110', changed_at: 50 },
    ]);
    await copyPreferenceColumn(db);
    expect(await all('SELECT key, value, changed_at FROM user_preferences ORDER BY key')).toEqual(rows.map(({ key, value, changed_at }) => ({ key, value, changed_at })));
  });

  it('a later change an older build wrote to the column comes forward; an earlier one does not', async () => {
    await initializePreferenceSchema(db);
    await UserModel.updatePreferences('u1', { global: { currentTheme: 'nord', fontFamily: 'mono' }, changedAt: { global: { currentTheme: 100, fontFamily: 100 } } });
    // An older build (no per-setting times) changed the theme later, and carried the font along.
    await run('UPDATE users SET preferences = ? WHERE id = ?', [JSON.stringify({ global: { currentTheme: 'rose', fontFamily: 'mono' }, devices: {}, updatedAt: 300 }), 'u1']);
    await copyPreferenceColumn(db);
    expect((await UserModel.getPreferences('u1')).global).toEqual({ currentTheme: 'rose', fontFamily: 'mono' });
    // An earlier one never replaces the rows.
    await run('UPDATE users SET preferences = ? WHERE id = ?', [JSON.stringify({ global: { currentTheme: 'dark' }, devices: {}, updatedAt: 200 }), 'u1']);
    await copyPreferenceColumn(db);
    expect((await UserModel.getPreferences('u1')).global.currentTheme).toBe('rose');
  });
});

describe('UserModel preferences on rows', () => {
  beforeEach(() => initializePreferenceSchema(db));

  it('keeps each setting at its own time: an older theme loses, a newer font still lands', async () => {
    await UserModel.updatePreferences('u1', { global: { currentTheme: 'everforest' }, changedAt: { global: { currentTheme: 500 } } });
    const { result } = await UserModel.updatePreferences('u1', {
      global: { currentTheme: 'dark', fontFamily: 'mono' },
      changedAt: { global: { currentTheme: 200, fontFamily: 600 } },
    });
    expect(result.global.applied).toEqual(['fontFamily']);
    expect(result.global.ignored).toEqual([{ key: 'currentTheme', value: 'everforest', changedAt: 500 }]);
    const prefs = await UserModel.getPreferences('u1');
    expect(prefs.global).toEqual({ currentTheme: 'everforest', fontFamily: 'mono' });
    expect(prefs.globalAt).toEqual({ currentTheme: 500, fontFamily: 600 });
  });

  it('records which device made a change, keeps device settings apart, and keeps the column current', async () => {
    await UserModel.updatePreferences('u1', { global: { themeFace: 'light' }, device: { uiScale: 125 }, deviceId: DEV, deviceLabel: 'Mac · AGNT', changedAt: { global: { themeFace: 10 }, device: { uiScale: 10 } } });
    expect(await all('SELECT scope, device_id, key, changed_by FROM user_preferences ORDER BY key')).toEqual([
      { scope: 'global', device_id: '', key: 'themeFace', changed_by: DEV },
      { scope: 'device', device_id: DEV, key: 'uiScale', changed_by: DEV },
    ]);
    expect(await all('SELECT device_id, label, updated_at FROM user_preference_devices')).toEqual([{ device_id: DEV, label: 'Mac · AGNT', updated_at: 10 }]);
    const col = await column('u1');
    expect(col.global).toEqual({ themeFace: 'light' });
    expect(col.devices[DEV].prefs).toEqual({ uiScale: 125 });
  });

  it('a request from an older client (one updatedAt) still works, per setting', async () => {
    await UserModel.updatePreferences('u1', { global: { currentTheme: 'nord' }, updatedAt: 100 });
    const { result } = await UserModel.updatePreferences('u1', { global: { currentTheme: 'dark' }, updatedAt: 50 });
    expect(result.global.staleIgnored).toBe(true);
    expect((await UserModel.getPreferences('u1')).global.currentTheme).toBe('nord');
  });

  it('a user that does not exist stores nothing', async () => {
    await expect(UserModel.updatePreferences('nobody', { global: { currentTheme: 'dark' } })).rejects.toMatchObject({ code: 'USER_NOT_FOUND' });
    expect(await all('SELECT * FROM user_preferences')).toEqual([]);
  });

  it('reads the column when the rows are not there', async () => {
    await run('DROP TABLE user_preferences');
    await run('UPDATE users SET preferences = ? WHERE id = ?', [JSON.stringify({ global: { currentTheme: 'rose' }, devices: {}, updatedAt: 9 }), 'u1']);
    expect((await UserModel.getPreferences('u1')).global).toEqual({ currentTheme: 'rose' });
  });
});
