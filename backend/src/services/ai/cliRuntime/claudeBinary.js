/**
 * Finds the Claude Code executable: AGNT_CLAUDE_CODE_PATH, else `claude` on
 * the PATH. On Windows npm installs a `claude.cmd` shim; the native
 * executable sits in the package next to it and is what gets started.
 */
import fs from 'node:fs';
import path from 'node:path';

const isWindows = process.platform === 'win32';

function onPath(name, env) {
  const dirs = String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function nativeBesideShim(shim) {
  const packageDir = path.join(path.dirname(shim), 'node_modules', '@anthropic-ai', 'claude-code');
  const candidates = [
    path.join(packageDir, 'bin', isWindows ? 'claude.exe' : 'claude'),
    path.join(packageDir, 'node_modules', '@anthropic-ai', `claude-code-${process.platform}-${process.arch}`, isWindows ? 'claude.exe' : 'claude'),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

/** @returns {{ command: string, args: string[] }} */
export function resolveClaudeBinary(env = process.env) {
  const override = env.AGNT_CLAUDE_CODE_PATH;
  if (override) {
    if (!fs.existsSync(override)) throw new Error(`AGNT_CLAUDE_CODE_PATH points to a missing file: ${override}`);
    return /\.(c|m)?js$/i.test(override) ? { command: process.execPath, args: [override] } : { command: override, args: [] };
  }
  if (isWindows) {
    const exe = onPath('claude.exe', env);
    if (exe) return { command: exe, args: [] };
    const shim = onPath('claude.cmd', env);
    const native = shim && nativeBesideShim(shim);
    if (native) return { command: native, args: [] };
  } else {
    const bin = onPath('claude', env);
    if (bin) return { command: fs.realpathSync(bin), args: [] };
  }
  throw new Error('Claude Code is not installed on this computer. Install it with: npm install -g @anthropic-ai/claude-code');
}
