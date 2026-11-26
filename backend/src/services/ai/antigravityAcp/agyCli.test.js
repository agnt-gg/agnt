import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agnt-agycli-'));
process.env.AGNT_AGY_GEMINI_HOME = tempHome;
const { resolveAgyBinary, agyAppDataDir, agyConversationsDir, sweepAgySessionFiles, scheduleAgySessionSweep, removeAgySessionFiles, agyAcpArgs } = await import('./agyCli.js');

afterAll(() => fs.rmSync(tempHome, { recursive: true, force: true }));

const touch = (name) => {
  fs.mkdirSync(agyConversationsDir(), { recursive: true });
  fs.writeFileSync(path.join(agyConversationsDir(), name), 'x');
};

describe('agyCli', () => {
  beforeEach(() => fs.rmSync(agyConversationsDir(), { recursive: true, force: true }));

  it('keeps AGNT sessions in their own app-data directory under the gemini home', () => {
    expect(agyAppDataDir()).toBe(path.join(tempHome, 'agnt-acp'));
    expect(agyAcpArgs()).toEqual(['acp', '--disable-telemetry', '--include-default-customizations=false', '--app-data-dir', 'agnt-acp']);
  });

  it('sweeps finished session files and keeps live ones', () => {
    const live = '11111111-1111-1111-1111-111111111111';
    const done = '22222222-2222-2222-2222-222222222222';
    for (const name of [`${live}.db`, `${done}.db`, `${done}.db-wal`, `${done}.db-shm`]) touch(name);
    expect(sweepAgySessionFiles((id) => id === live)).toBe(3);
    expect(fs.readdirSync(agyConversationsDir())).toEqual([`${live}.db`]);
  });

  it('keeps sweeping after the first pass, catching files written late', async () => {
    const late = '44444444-4444-4444-4444-444444444444';
    scheduleAgySessionSweep(() => false, [30, 120]);
    await new Promise((resolve) => setTimeout(resolve, 60));
    touch(`${late}.db`);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(fs.readdirSync(agyConversationsDir())).toEqual([]);
  });

  it('gives a session that finishes mid-schedule a full schedule of its own', async () => {
    const later = '55555555-5555-5555-5555-555555555555';
    scheduleAgySessionSweep(() => false, [20, 40]);
    await new Promise((resolve) => setTimeout(resolve, 30));
    scheduleAgySessionSweep(() => false, [20, 40]);
    await new Promise((resolve) => setTimeout(resolve, 15));
    touch(`${later}.db`);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(fs.readdirSync(agyConversationsDir())).toEqual([]);
  });

  it('removes one session by id and ignores ids that are not session ids', async () => {
    const id = '33333333-3333-3333-3333-333333333333';
    touch(`${id}.db`);
    touch('other.db');
    await removeAgySessionFiles('../../etc');
    await removeAgySessionFiles(id, { attempts: 1 });
    expect(fs.readdirSync(agyConversationsDir())).toEqual(['other.db']);
  });

  it('finds agy from an explicit setting, and reports a missing one as null', () => {
    const fake = path.join(tempHome, process.platform === 'win32' ? 'agy.exe' : 'agy');
    fs.writeFileSync(fake, '');
    expect(resolveAgyBinary({ env: { AGNT_AGY_BIN: fake } })).toBe(fake);
    expect(resolveAgyBinary({ env: { AGNT_AGY_BIN: path.join(tempHome, 'missing') } })).toBeNull();
    expect(resolveAgyBinary({ env: { PATH: tempHome, LOCALAPPDATA: '' }, platform: process.platform })).toBe(fake);
  });
});
