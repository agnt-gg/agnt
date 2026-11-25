/**
 * User preferences, one row per setting: what the user chose, and when.
 *
 * user_preferences         one row per (user, scope, device, setting). scope 'global' uses
 *                          device_id ''; 'device' rows belong to one device's bucket.
 * user_preference_devices  the devices that have written, with their label and last write.
 * user_setting_times       when each account setting (default AI, instructions, routing, tool
 *                          limits: the users.* settings columns) was last chosen, so a save
 *                          carrying an older choice is refused rather than written over a newer one.
 *
 * The users.preferences JSON column is the earlier store. It is copied in here at every start,
 * newer-only, so a database last written by an older build (a rolled-back tenant) still comes
 * forward with every change it made, and a copy that already ran changes nothing.
 */
import { parsePreferences } from '../../utils/userPreferences.js';

const run = (db, sql, params = []) => new Promise((resolve, reject) => db.run(sql, params, (error) => (error ? reject(error) : resolve())));
const all = (db, sql, params = []) => new Promise((resolve, reject) => db.all(sql, params, (error, rows) => (error ? reject(error) : resolve(rows || []))));

/** Record when an account setting was chosen; a time never moves backwards. */
export const UPSERT_SETTING_TIME = `INSERT INTO user_setting_times (user_id, key, changed_at)
  VALUES (?, ?, ?)
  ON CONFLICT(user_id, key) DO UPDATE SET
    changed_at = MAX(user_setting_times.changed_at, excluded.changed_at)`;

/** Keep the value only if it was chosen strictly later (copies) or at the same time or later (live writes). */
export const UPSERT_PREFERENCE = (comparison) => `INSERT INTO user_preferences (user_id, scope, device_id, key, value, changed_at, changed_by)
  VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(user_id, scope, device_id, key) DO UPDATE SET
    value = excluded.value, changed_at = excluded.changed_at, changed_by = excluded.changed_by
  WHERE excluded.changed_at ${comparison} user_preferences.changed_at`;

export const UPSERT_DEVICE = `INSERT INTO user_preference_devices (user_id, device_id, label, updated_at)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(user_id, device_id) DO UPDATE SET
    label = COALESCE(excluded.label, user_preference_devices.label),
    updated_at = MAX(user_preference_devices.updated_at, excluded.updated_at)`;

export async function initializePreferenceSchema(db) {
  await run(db, `CREATE TABLE IF NOT EXISTS user_preferences (
    user_id TEXT NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN ('global', 'device')),
    device_id TEXT NOT NULL DEFAULT '',
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    changed_at INTEGER NOT NULL,
    changed_by TEXT,
    PRIMARY KEY (user_id, scope, device_id, key)
  )`);
  await run(db, `CREATE TABLE IF NOT EXISTS user_preference_devices (
    user_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    label TEXT,
    updated_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, device_id)
  )`);
  await run(db, `CREATE TABLE IF NOT EXISTS user_setting_times (
    user_id TEXT NOT NULL,
    key TEXT NOT NULL,
    changed_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, key)
  )`);
  return copyPreferenceColumn(db);
}

/** Bring every users.preferences value into the rows, newer-only. Returns how many rows it wrote. */
export async function copyPreferenceColumn(db) {
  const users = await all(db, `SELECT id, preferences FROM users WHERE preferences IS NOT NULL AND preferences <> ''`);
  let written = 0;
  const upsert = UPSERT_PREFERENCE('>');
  for (const user of users) {
    const prefs = parsePreferences(user.preferences);
    for (const [key, value] of Object.entries(prefs.global)) {
      await run(db, upsert, [user.id, 'global', '', key, JSON.stringify(value), prefs.globalAt[key] || 0, null]);
      written += 1;
    }
    for (const [deviceId, bucket] of Object.entries(prefs.devices)) {
      await run(db, UPSERT_DEVICE, [user.id, deviceId, bucket.label, bucket.updatedAt || 0]);
      for (const [key, value] of Object.entries(bucket.prefs)) {
        await run(db, upsert, [user.id, 'device', deviceId, key, JSON.stringify(value), bucket.prefsAt[key] || 0, deviceId]);
        written += 1;
      }
    }
  }
  return written;
}
