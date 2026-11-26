/**
 * Whether a subscription provider runs on its vendor's app.
 *
 * On by default whenever the app is installed; AGNT_CLAUDE_TRANSPORT=api or
 * AGNT_CODEX_TRANSPORT=api keeps the direct connection. Without the app the
 * direct connection is used, so nothing stops working on a computer that
 * does not have it.
 */
import { resolveClaudeBinary } from './claudeBinary.js';
import { resolveCodexBinary } from './codexBinary.js';

const installed = new Map();

function appInstalled(name, resolve, env) {
  if (env !== process.env) {
    try { resolve(env); return true; } catch { return false; }
  }
  if (!installed.has(name)) {
    try { resolve(env); installed.set(name, true); } catch { installed.set(name, false); }
  }
  return installed.get(name);
}

function choose(setting, name, resolve, env) {
  const value = String(env[setting] || '').trim().toLowerCase();
  if (value === 'api') return false;
  if (value === 'app' || value === 'binary' || value === 'app-server') return true;
  return appInstalled(name, resolve, env);
}

export const claudeCodeUsesApp = (env = process.env) => choose('AGNT_CLAUDE_TRANSPORT', 'claude', resolveClaudeBinary, env);
export const codexUsesApp = (env = process.env) => choose('AGNT_CODEX_TRANSPORT', 'codex', resolveCodexBinary, env);
