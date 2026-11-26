/**
 * Finds the Codex executable: AGNT_CODEX_PATH, else the native binary inside
 * the npm package that `codex` on the PATH belongs to.
 */
import fs from 'node:fs';
import path from 'node:path';

const TRIPLES = {
  'win32-x64': 'x86_64-pc-windows-msvc', 'win32-arm64': 'aarch64-pc-windows-msvc',
  'darwin-x64': 'x86_64-apple-darwin', 'darwin-arm64': 'aarch64-apple-darwin',
  'linux-x64': 'x86_64-unknown-linux-musl', 'linux-arm64': 'aarch64-unknown-linux-musl',
};
const isWindows = process.platform === 'win32';
const exeName = isWindows ? 'codex.exe' : 'codex';

function onPath(name, env) {
  for (const dir of String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/** The native binary inside an @openai/codex package folder, if present. */
export function nativeInPackage(packageDir, platformKey = `${process.platform}-${process.arch}`) {
  const triple = TRIPLES[platformKey];
  if (!triple) return null;
  const candidates = [
    path.join(packageDir, 'node_modules', '@openai', `codex-${platformKey}`, 'vendor', triple, 'bin', exeName),
    path.join(packageDir, 'vendor', triple, 'bin', exeName),
    path.join(packageDir, 'vendor', triple, 'codex', exeName),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

/** @returns {{ command: string, args: string[] }} */
export function resolveCodexBinary(env = process.env) {
  const override = env.AGNT_CODEX_PATH;
  if (override) {
    if (!fs.existsSync(override)) throw new Error(`AGNT_CODEX_PATH points to a missing file: ${override}`);
    return /\.(c|m)?js$/i.test(override) ? { command: process.execPath, args: [override] } : { command: override, args: [] };
  }
  const shim = isWindows ? onPath('codex.cmd', env) : onPath('codex', env);
  if (shim) {
    const packageDir = isWindows
      ? path.join(path.dirname(shim), 'node_modules', '@openai', 'codex')
      : path.resolve(path.dirname(fs.realpathSync(shim)), '..');
    const native = nativeInPackage(packageDir);
    if (native) return { command: native, args: [] };
    const launcher = path.join(packageDir, 'bin', 'codex.js');
    if (fs.existsSync(launcher)) return { command: process.execPath, args: [launcher] };
  }
  if (isWindows) {
    const exe = onPath('codex.exe', env);
    if (exe) return { command: exe, args: [] };
  }
  throw new Error('Codex is not installed on this computer. Install it with: npm install -g @openai/codex');
}
