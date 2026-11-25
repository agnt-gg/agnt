import { parseAccessLevel } from './access.js';

export const DEFAULT_AGNT_URL = 'http://localhost:3333';

/** The server's settings, from its environment. */
export function readConfig(env = process.env) {
  return {
    baseUrl: String(env.AGNT_URL || DEFAULT_AGNT_URL).trim().replace(/\/+$/, ''),
    token: String(env.AGNT_API_KEY || env.AGNT_AUTH_TOKEN || '').trim(),
    access: parseAccessLevel(env.AGNT_MCP_ACCESS),
  };
}
