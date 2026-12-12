/**
 * The installed Codex version is read from the executable, and the Codex model
 * list is requested for the version that will run the models.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseCodexVersion, installedCodexVersion, codexModelListVersion } from './codexVersion.js';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-version-'));
afterAll(() => fs.rmSync(sandbox, { recursive: true, force: true }));

let counter = 0;
/** An env whose Codex executable is a fresh file in the sandbox. */
function fakeInstall(content = 'binary') {
  counter += 1;
  const file = path.join(sandbox, `codex-${counter}.bin`);
  fs.writeFileSync(file, content);
  return { file, env: { AGNT_CODEX_PATH: file } };
}

describe('parseCodexVersion', () => {
  it.each([
    ['codex-cli 0.177.3', '0.177.3'],
    ['codex-cli 0.155.0-alpha.9.2\n', '0.155.0-alpha.9.2'],
    ['', null],
    ['no version here', null],
    [undefined, null],
  ])('%j -> %j', (output, expected) => {
    expect(parseCodexVersion(output)).toBe(expected);
  });
});

describe('installedCodexVersion', () => {
  it('reads an unchanged executable once', async () => {
    const { env } = fakeInstall();
    const read = vi.fn(async () => '1.2.3');
    expect(await installedCodexVersion({ env, read })).toBe('1.2.3');
    expect(await installedCodexVersion({ env, read })).toBe('1.2.3');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('shares one read between concurrent callers', async () => {
    const { env } = fakeInstall();
    const read = vi.fn(async () => '1.2.4');
    const versions = await Promise.all([installedCodexVersion({ env, read }), installedCodexVersion({ env, read }), installedCodexVersion({ env, read })]);
    expect(versions).toEqual(['1.2.4', '1.2.4', '1.2.4']);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('reads again after the executable is replaced', async () => {
    const { file, env } = fakeInstall('old build');
    const read = vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValueOnce('2.0.0');
    expect(await installedCodexVersion({ env, read })).toBe('1.0.0');
    fs.writeFileSync(file, 'a newer and longer build');
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(file, later, later);
    expect(await installedCodexVersion({ env, read })).toBe('2.0.0');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('is null without reading when Codex is not installed', async () => {
    const read = vi.fn();
    expect(await installedCodexVersion({ env: { AGNT_CODEX_PATH: path.join(sandbox, 'missing.bin') }, read })).toBeNull();
    expect(await installedCodexVersion({ env: { PATH: sandbox }, read })).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it('is null when the read fails, and tries again next time', async () => {
    const { env } = fakeInstall();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const read = vi.fn().mockRejectedValueOnce(new Error('did not start')).mockResolvedValueOnce('3.0.0');
    expect(await installedCodexVersion({ env, read })).toBeNull();
    expect(await installedCodexVersion({ env, read })).toBe('3.0.0');
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('is null when the executable reports no version, and tries again next time', async () => {
    const { env } = fakeInstall();
    const read = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce('3.1.0');
    expect(await installedCodexVersion({ env, read })).toBeNull();
    expect(await installedCodexVersion({ env, read })).toBe('3.1.0');
  });

  it('asks the executable itself for its version', async () => {
    const launcher = path.join(sandbox, 'launcher.mjs');
    fs.writeFileSync(launcher, "if (process.argv.includes('--version')) console.log('codex-cli 9.8.7');\n");
    expect(await installedCodexVersion({ env: { AGNT_CODEX_PATH: launcher } })).toBe('9.8.7');
  });
});

describe('codexModelListVersion', () => {
  const latest = async () => '9.9.9';

  it('is the installed version when Codex runs on the app', async () => {
    expect(await codexModelListVersion({ usesApp: () => true, installed: async () => '0.150.0', latest })).toBe('0.150.0');
  });

  it('is the newest released version when Codex uses the direct connection', async () => {
    const installed = vi.fn(async () => '0.150.0');
    expect(await codexModelListVersion({ usesApp: () => false, installed, latest })).toBe('9.9.9');
    expect(installed).not.toHaveBeenCalled();
  });

  it('is the newest released version when the installed version cannot be read', async () => {
    expect(await codexModelListVersion({ usesApp: () => true, installed: async () => null, latest })).toBe('9.9.9');
  });
});
