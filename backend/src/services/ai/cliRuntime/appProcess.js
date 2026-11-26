/**
 * What every vendor app process shares: the environment it starts with, a
 * record of running processes (stopped when AGNT exits), and pruning of the
 * conversation files the apps keep in AGNT's runtime folder.
 */
import fs from 'node:fs';
import path from 'node:path';

const ENV_ALLOWLIST = [
  'PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'windir', 'ComSpec', 'SystemDrive', 'ProgramData', 'ProgramFiles',
  'ProgramFiles(x86)', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR',
  'USER', 'USERNAME', 'LOGNAME', 'LANG', 'LC_ALL', 'SHELL', 'COMPUTERNAME', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE',
];

/** The operating-system variables an app needs, and nothing else from AGNT's environment. */
export function baseEnvironment(base = process.env) {
  const env = {};
  for (const key of ENV_ALLOWLIST) if (base[key] !== undefined) env[key] = base[key];
  return env;
}

const live = new Set();
let exitHookInstalled = false;

export function trackChild(child) {
  live.add(child);
  child.on('exit', () => live.delete(child));
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.on('exit', () => { for (const running of live) { try { running.kill(); } catch { /* already gone */ } } });
  }
}

export const runningAppProcesses = () => live.size;

const PRUNE_AFTER_MS = 14 * 24 * 60 * 60 * 1000;
const pruned = new Set();

/** Once per folder per AGNT run: deletes files under `dir` untouched for 14 days. */
export function pruneOldFiles(dir, maxAgeMs = PRUNE_AFTER_MS) {
  if (pruned.has(dir)) return;
  pruned.add(dir);
  const cutoff = Date.now() - maxAgeMs;
  const walk = (folder) => {
    let names;
    try { names = fs.readdirSync(folder); } catch { return; }
    for (const name of names) {
      const full = path.join(folder, name);
      let info;
      try { info = fs.statSync(full); } catch { continue; }
      if (info.isDirectory()) {
        walk(full);
        try { if (fs.readdirSync(full).length === 0) fs.rmdirSync(full); } catch { /* in use */ }
      } else if (info.mtimeMs < cutoff) {
        try { fs.unlinkSync(full); } catch { /* in use */ }
      }
    }
  };
  setImmediate(() => walk(dir));
}
