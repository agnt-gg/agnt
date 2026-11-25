#!/usr/bin/env node
/**
 * agnt-mcp: the AGNT MCP server over stdio.
 *
 * stdout carries the protocol, so everything else goes to stderr.
 */

import { createRequire } from 'node:module';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createAgntClient } from './agntClient.js';
import { readConfig, DEFAULT_AGNT_URL } from './config.js';
import { createAgntMcpServer } from './server.js';

const { version } = createRequire(import.meta.url)('../package.json');

const HELP = `agnt-mcp ${version}: use your AGNT from any MCP client.

Environment:
  AGNT_API_KEY     your AGNT API key (AGNT > Settings > API keys)
  AGNT_URL         where your AGNT runs (default ${DEFAULT_AGNT_URL})
  AGNT_MCP_ACCESS  read | run | full (default run)
`;

async function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stderr.write(HELP);
    return;
  }
  if (argv.includes('--version') || argv.includes('-v')) {
    process.stderr.write(`${version}\n`);
    return;
  }

  const config = readConfig();
  const server = createAgntMcpServer({ client: createAgntClient(config), access: config.access });
  await server.connect(new StdioServerTransport());
  process.stderr.write(`[agnt-mcp] ${version} ready: ${config.baseUrl}, access ${config.access}${config.token ? '' : ', no API key set'}\n`);
}

main(process.argv.slice(2)).catch((error) => {
  process.stderr.write(`[agnt-mcp] ${error?.message || error}\n`);
  process.exit(1);
});
