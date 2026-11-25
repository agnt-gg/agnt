/**
 * The published binary, started the way an MCP client starts it: a child
 * process speaking the protocol over stdin/stdout.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startFakeAgnt, json } from './fakeAgnt.js';

const BIN = fileURLToPath(new URL('../src/index.js', import.meta.url));

let agnt;
beforeAll(async () => {
  agnt = await startFakeAgnt({
    'GET /api/memory/search': json({ success: true, count: 1, results: [{ kind: 'memory', title: 'Prefers dark mode', snippet: 'dark', timestamp: '2026-11-01T00:00:00Z', meta: {} }] }),
  });
});
afterAll(() => agnt.close());

describe('agnt-mcp over stdio', () => {
  it('serves its tools and calls AGNT with the configured key', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [BIN],
      env: { ...getDefaultEnvironment(), AGNT_URL: agnt.url, AGNT_API_KEY: 'agnt_sk_stdio', AGNT_MCP_ACCESS: 'read' },
      stderr: 'pipe',
    });
    const client = new Client({ name: 'stdio-test', version: '1.0.0' });
    await client.connect(transport);
    try {
      expect(client.getServerVersion()).toMatchObject({ name: 'agnt', title: 'AGNT' });
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(['agnt_find', 'agnt_check', 'agnt_recall']);

      const result = await client.callTool({ name: 'agnt_recall', arguments: { query: 'dark mode' } });
      expect(JSON.parse(result.content[0].text).results[0].title).toBe('Prefers dark mode');
      expect(agnt.sent('GET', '/api/memory/search')[0].authorization).toBe('Bearer agnt_sk_stdio');
    } finally {
      await client.close();
    }
  }, 30_000);

  it('prints help to stderr and keeps stdout clean', () => {
    const run = spawnSync(process.execPath, [BIN, '--help'], { encoding: 'utf8' });
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('AGNT_API_KEY');
  });

  it('refuses an unknown access level at startup', () => {
    const run = spawnSync(process.execPath, [BIN], { encoding: 'utf8', env: { ...getDefaultEnvironment(), AGNT_MCP_ACCESS: 'admin' }, input: '' });
    expect(run.status).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('AGNT_MCP_ACCESS must be one of read, run, full');
  });
});
