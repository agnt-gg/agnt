/**
 * The version of the Codex executable AGNT runs, and the version the Codex
 * model list is requested for.
 */
import fs from 'node:fs';
import { promisify } from 'node:util';
import { execFile } from '../../security/toolProcess.js';
import { getClientVersion } from '../clientVersions.js';
import { codexUsesApp } from './appTransports.js';
import { resolveCodexBinary } from './codexBinary.js';

const execFileAsync = promisify(execFile);
const VERSION_TIMEOUT_MS = 5_000;
const VERSION_PATTERN = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/;

let known = null; // { identity, version }
let reading = null; // { identity, promise }

/** The version in `codex --version` output, or null. */
export function parseCodexVersion(output) {
  return String(output || '').match(VERSION_PATTERN)?.[1] || null;
}

async function readVersion(binary) {
  const { stdout } = await execFileAsync(binary.command, [...binary.args, '--version'], { timeout: VERSION_TIMEOUT_MS, windowsHide: true });
  return parseCodexVersion(stdout);
}

// Changes when the executable is replaced, so an update is seen without a restart.
function identityOf(binary) {
  const file = binary.args[0] || binary.command;
  const { mtimeMs, size } = fs.statSync(file);
  return [binary.command, ...binary.args, mtimeMs, size].join('|');
}

/**
 * @param {{ env?: object, read?: (binary: {command: string, args: string[]}) => Promise<string|null> }} [options]
 * @returns {Promise<string|null>} null when Codex is not installed or does not report a version. Never rejects.
 */
export async function installedCodexVersion({ env = process.env, read = readVersion } = {}) {
  let binary;
  let identity;
  try {
    binary = resolveCodexBinary(env);
    identity = identityOf(binary);
  } catch {
    return null;
  }
  if (known?.identity === identity) return known.version;
  if (reading?.identity !== identity) {
    const promise = Promise.resolve()
      .then(() => read(binary))
      .then((version) => {
        if (version) known = { identity, version };
        return version || null;
      })
      .catch((error) => {
        console.warn(`[codexVersion] could not read the installed Codex version: ${error.message}`);
        return null;
      })
      .finally(() => {
        if (reading?.promise === promise) reading = null;
      });
    reading = { identity, promise };
  }
  return reading.promise;
}

/**
 * The client version the Codex model list is requested for.
 *
 * The list depends on the version asking. When Codex runs on the installed
 * app, that app runs the model, so the list is requested for its version and
 * names only models it can run. Otherwise the newest released version is used.
 *
 * @returns {Promise<string>}
 */
export async function codexModelListVersion({
  env = process.env,
  usesApp = codexUsesApp,
  installed = installedCodexVersion,
  latest = () => getClientVersion('openai-codex'),
} = {}) {
  if (usesApp(env)) {
    const version = await installed({ env });
    if (version) return version;
  }
  return latest();
}
