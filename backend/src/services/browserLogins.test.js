import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import sqlite3 from 'sqlite3';
import { createBrowserLogins, normalizeSite, generatePassword } from './browserLogins.js';

const SCHEMA = `CREATE TABLE browser_logins (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, site TEXT NOT NULL, username TEXT, password TEXT NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP, UNIQUE(user_id, site))`;

const reversible = { encrypt: (text) => `enc:${[...text].reverse().join('')}`, decrypt: (text) => [...text.slice(4)].reverse().join('') };

let db;
let logins;
const rows = () => new Promise((resolve, reject) => db.all('SELECT * FROM browser_logins', (err, r) => (err ? reject(err) : resolve(r))));

beforeEach(async () => {
  db = new sqlite3.Database(':memory:');
  await new Promise((resolve, reject) => db.run(SCHEMA, (err) => (err ? reject(err) : resolve())));
  logins = createBrowserLogins({ getDb: async () => db, ...reversible });
});
afterEach(() => new Promise((resolve) => db.close(resolve)));

describe('normalizeSite', () => {
  it('reduces a URL, a host or a name to the bare host', () => {
    expect(normalizeSite('https://www.App.Pulumi.com/signin?x=1')).toBe('app.pulumi.com');
    expect(normalizeSite('Pulumi.com')).toBe('pulumi.com');
    expect(normalizeSite('www.github.com')).toBe('github.com');
  });

  it('refuses anything that is not a site', () => {
    for (const bad of ['', null, 'pulumi', 'not a site', 'javascript:alert(1)']) expect(normalizeSite(bad), String(bad)).toBeNull();
  });
});

describe('generatePassword', () => {
  it('is 20 characters with every character class, and different each time', () => {
    const seen = new Set();
    for (let i = 0; i < 200; i += 1) {
      const pw = generatePassword();
      expect(pw).toHaveLength(20);
      expect(pw).toMatch(/[a-z]/);
      expect(pw).toMatch(/[A-Z]/);
      expect(pw).toMatch(/[0-9]/);
      expect(pw).toMatch(/[!@#$%^&*\-_=+?]/);
      seen.add(pw);
    }
    expect(seen.size).toBe(200);
  });
});

describe('saved logins', () => {
  it('stores the password encrypted and finds it by site', async () => {
    await logins.save({ userId: 'u1', site: 'https://pulumi.com/signin', username: 'nathan@agnt.gg', password: 'hunter2!' });
    const [row] = await rows();
    expect(row.site).toBe('pulumi.com');
    expect(row.password).not.toContain('hunter2');
    expect(await logins.find('u1', 'pulumi.com')).toEqual({ site: 'pulumi.com', username: 'nathan@agnt.gg', password: 'hunter2!' });
  });

  it('a subdomain finds the parent domain\'s login, and the most specific wins', async () => {
    await logins.save({ userId: 'u1', site: 'pulumi.com', password: 'parent' });
    expect((await logins.find('u1', 'app.pulumi.com')).password).toBe('parent');
    await logins.save({ userId: 'u1', site: 'app.pulumi.com', password: 'child' });
    expect((await logins.find('u1', 'app.pulumi.com')).password).toBe('child');
    expect(await logins.find('u1', 'notpulumi.com')).toBeNull();
  });

  it('is per user: another user finds nothing and lists nothing', async () => {
    await logins.save({ userId: 'u1', site: 'pulumi.com', password: 'mine' });
    expect(await logins.find('u2', 'pulumi.com')).toBeNull();
    expect(await logins.list('u2')).toEqual([]);
  });

  it('saving again updates the password and keeps the username when none is given', async () => {
    await logins.save({ userId: 'u1', site: 'pulumi.com', username: 'nathan@agnt.gg', password: 'one' });
    await logins.save({ userId: 'u1', site: 'pulumi.com', password: 'two' });
    expect(await rows()).toHaveLength(1);
    expect(await logins.find('u1', 'pulumi.com')).toMatchObject({ username: 'nathan@agnt.gg', password: 'two' });
  });

  it('findOrCreate creates once, then returns the same password: a retry never changes it', async () => {
    const first = await logins.findOrCreate({ userId: 'u1', site: 'pulumi.com', username: 'nathan@agnt.gg' });
    expect(first.created).toBe(true);
    expect(first.password).toHaveLength(20);
    const second = await logins.findOrCreate({ userId: 'u1', site: 'pulumi.com', username: 'other@agnt.gg' });
    expect(second).toMatchObject({ created: false, password: first.password, username: 'nathan@agnt.gg' });
  });

  it('list never carries a password', async () => {
    await logins.save({ userId: 'u1', site: 'pulumi.com', username: 'nathan@agnt.gg', password: 'secret-value' });
    const listed = await logins.list('u1');
    expect(listed).toEqual([{ site: 'pulumi.com', username: 'nathan@agnt.gg', updatedAt: expect.any(String) }]);
    expect(JSON.stringify(listed)).not.toContain('secret');
  });

  it('refuses a missing user, password or site', async () => {
    await expect(logins.save({ site: 'pulumi.com', password: 'x' })).rejects.toThrow(/user/);
    await expect(logins.save({ userId: 'u1', site: 'pulumi.com' })).rejects.toThrow(/password/);
    await expect(logins.save({ userId: 'u1', site: 'pulumi', password: 'x' })).rejects.toThrow(/not a website/);
  });

  it('round-trips through the real encryption module', async () => {
    const encryption = await import('../utils/encryption.js');
    const real = createBrowserLogins({ getDb: async () => db, encrypt: encryption.encrypt, decrypt: encryption.decrypt });
    await real.save({ userId: 'u1', site: 'pulumi.com', password: 'real-secret' });
    const [row] = await rows();
    expect(row.password.startsWith(encryption.CIPHERTEXT_PREFIX)).toBe(true);
    expect((await real.find('u1', 'pulumi.com')).password).toBe('real-secret');
  });
});
