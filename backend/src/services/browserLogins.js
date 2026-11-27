/**
 * Saved website logins for the AGNT browser: a username and password per
 * site, so an agent can sign in or sign up by itself. Cookies already keep
 * most sites signed in; these cover the moment a site asks again.
 */

import { randomInt, randomUUID } from 'crypto';
import { encrypt, decrypt } from '../utils/encryption.js';

const SITE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const LOWER = 'abcdefghijkmnopqrstuvwxyz';
const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const DIGITS = '23456789';
const SYMBOLS = '!@#$%^&*-_=+?';
const PASSWORD_LENGTH = 20;

/** "https://www.app.pulumi.com/signin" or "Pulumi.com" -> "app.pulumi.com" / "pulumi.com". Null when it is not a site. */
export function normalizeSite(input) {
  const raw = String(input || '').trim().toLowerCase();
  if (!raw) return null;
  let host = raw;
  try { host = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(raw) ? raw : `https://${raw}`).hostname; } catch { return null; }
  host = host.replace(/^www\./, '');
  return SITE.test(host) ? host : null;
}

/** The site and each parent domain, most specific first: app.pulumi.com, pulumi.com. */
function siteCandidates(site) {
  const labels = site.split('.');
  const out = [];
  for (let i = 0; i <= labels.length - 2; i += 1) out.push(labels.slice(i).join('.'));
  return out;
}

/** A random password with every character class, from a CSPRNG. */
export function generatePassword(length = PASSWORD_LENGTH) {
  const size = Math.max(12, Number(length) || PASSWORD_LENGTH);
  const all = LOWER + UPPER + DIGITS + SYMBOLS;
  const pick = (set) => set[randomInt(set.length)];
  const chars = [pick(LOWER), pick(UPPER), pick(DIGITS), pick(SYMBOLS)];
  while (chars.length < size) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

/**
 * @param {object} deps
 * @param {() => Promise<import('sqlite3').Database>} deps.getDb
 * @param {(text: string) => string} deps.encrypt
 * @param {(text: string) => string} deps.decrypt
 */
export function createBrowserLogins({ getDb, encrypt, decrypt }) {
  const query = async (method, sql, params) => {
    const db = await getDb();
    return new Promise((resolve, reject) => {
      db[method](sql, params, function onDone(err, rows) { if (err) reject(err); else resolve(method === 'run' ? this : rows); });
    });
  };

  const requireSite = (site) => {
    const normalized = normalizeSite(site);
    if (!normalized) throw new Error(`"${site}" is not a website name. Use the site's domain, e.g. "pulumi.com".`);
    return normalized;
  };

  async function save({ userId, site, username = null, password }) {
    if (!userId) throw new Error('A saved login needs a user.');
    if (!password) throw new Error('A saved login needs a password.');
    const normalized = requireSite(site);
    await query('run', `INSERT INTO browser_logins (id, user_id, site, username, password, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, datetime('now'), datetime('now'))
      ON CONFLICT(user_id, site) DO UPDATE SET username = COALESCE(excluded.username, browser_logins.username),
        password = excluded.password, updated_at = datetime('now')`,
    [randomUUID(), userId, normalized, username || null, encrypt(String(password))]);
    return { site: normalized };
  }

  /** The login for a site or its parent domain, with the password. For typing only. */
  async function find(userId, site) {
    const normalized = requireSite(site);
    for (const candidate of siteCandidates(normalized)) {
      // eslint-disable-next-line no-await-in-loop -- at most a few labels, most specific wins
      const row = await query('get', 'SELECT site, username, password FROM browser_logins WHERE user_id = ? AND site = ?', [userId, candidate]);
      if (row) return { site: row.site, username: row.username, password: decrypt(row.password) };
    }
    return null;
  }

  /** The saved login for a site, or a new generated one saved first. Never replaces an existing password. */
  async function findOrCreate({ userId, site, username = null }) {
    const existing = await find(userId, site);
    if (existing) return { ...existing, created: false };
    const password = generatePassword();
    const saved = await save({ userId, site, username, password });
    return { site: saved.site, username, password, created: true };
  }

  /** What is saved, without passwords. */
  async function list(userId) {
    const rows = await query('all', 'SELECT site, username, updated_at FROM browser_logins WHERE user_id = ? ORDER BY site', [userId]);
    return rows.map((row) => ({ site: row.site, username: row.username || null, updatedAt: row.updated_at }));
  }

  return { save, find, findOrCreate, list };
}

const browserLogins = createBrowserLogins({
  getDb: async () => {
    const { default: db, dbReady } = await import('../models/database/index.js');
    await dbReady;
    return db;
  },
  encrypt,
  decrypt,
});

export default browserLogins;
