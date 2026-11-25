/**
 * The MCP server end to end: a real MCP client, the real server and a
 * stand-in AGNT over HTTP. Every assertion is on what crosses a wire.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createAgntClient } from '../src/agntClient.js';
import { createAgntMcpServer, TOOL_ORDER, SERVER_INSTRUCTIONS } from '../src/server.js';
import { startFakeAgnt, json, sse } from './fakeAgnt.js';

const KEY = 'agnt_sk_test';
const textOf = (result) => result.content.map((part) => part.text).join('\n');

let agnt;
let sessions;

async function connect({ access = 'run', token = KEY, baseUrl = agnt.url } = {}) {
  const server = createAgntMcpServer({ client: createAgntClient({ baseUrl, token }), access });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'agnt-mcp-test', version: '1.0.0' });
  await client.connect(clientSide);
  sessions.push({ client, server });
  return client;
}

const call = (client, name, args = {}, options) => client.callTool({ name, arguments: args }, undefined, options);

beforeEach(async () => {
  agnt = await startFakeAgnt();
  sessions = [];
});

afterEach(async () => {
  for (const { client, server } of sessions) {
    await client.close();
    await server.close();
  }
  await agnt.close();
});

describe('tool list', () => {
  it('is the same eight tools, in a fixed order', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(TOOL_ORDER);
    expect(client.getInstructions()).toBe(SERVER_INSTRUCTIONS);
  });

  it('is find, check and recall only at access level read', async () => {
    const client = await connect({ access: 'read' });
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(['agnt_find', 'agnt_check', 'agnt_recall']);
  });

  it('marks the lookup tools read-only', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const readOnly = tools.filter((tool) => tool.annotations?.readOnlyHint).map((tool) => tool.name);
    expect(readOnly).toEqual(['agnt_find', 'agnt_check', 'agnt_recall']);
  });
});

describe('agnt_ask', () => {
  const answered = (conversationId, answer) => sse([
    ['conversation_started', { conversationId }],
    ['tool_start', { toolCall: { id: 't1', name: 'web_search', args: {} } }],
    ['tool_start', { toolCall: { id: 't2', name: 'web_search', args: {} } }],
    ['content_delta', { delta: answer, accumulated: answer }],
    ['final_content', { content: answer }],
    ['done', {}],
  ]);

  it('returns the answer, the conversation id and the tools AGNT used', async () => {
    agnt.routes['POST /api/orchestrator/chat'] = answered('c1', 'Three open invoices.');
    const client = await connect();
    const result = await call(client, 'agnt_ask', { message: 'Which invoices are open?' });

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('Three open invoices.');
    expect(textOf(result)).toContain('conversation_id: c1');
    expect(textOf(result)).toContain('tools used: web_search x2');
    const [sent] = agnt.sent('POST', '/api/orchestrator/chat');
    expect(sent.authorization).toBe(`Bearer ${KEY}`);
    expect(sent.body).toEqual({ message: 'Which invoices are open?', history: [] });
  });

  it('sends the earlier exchange when a conversation continues', async () => {
    agnt.routes['POST /api/orchestrator/chat'] = answered('c1', 'Three open invoices.');
    const client = await connect();
    await call(client, 'agnt_ask', { message: 'Which invoices are open?' });
    await call(client, 'agnt_ask', { message: 'Email the oldest one.', conversation_id: 'c1' });

    const second = agnt.sent('POST', '/api/orchestrator/chat')[1];
    expect(second.body).toEqual({
      message: 'Email the oldest one.',
      conversationId: 'c1',
      history: [
        { role: 'user', content: 'Which invoices are open?' },
        { role: 'assistant', content: 'Three open invoices.' },
      ],
    });
  });

  it('rebuilds the history of a conversation it has not seen from AGNT', async () => {
    agnt.routes['GET /api/orchestrator/conversations/old'] = json({
      success: true,
      conversation: { messages: [{ role: 'system', content: 'x' }, { role: 'user', content: 'Earlier' }, { role: 'assistant', content: 'Reply' }] },
    });
    agnt.routes['POST /api/orchestrator/chat'] = answered('old', 'Next.');
    const client = await connect();
    await call(client, 'agnt_ask', { message: 'And then?', conversation_id: 'old' });

    expect(agnt.sent('POST', '/api/orchestrator/chat')[0].body.history).toEqual([
      { role: 'user', content: 'Earlier' }, { role: 'assistant', content: 'Reply' },
    ]);
  });

  it('says so when the conversation does not exist', async () => {
    const client = await connect();
    const result = await call(client, 'agnt_ask', { message: 'Hi', conversation_id: 'nope' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('AGNT has no conversation nope');
    expect(agnt.sent('POST', '/api/orchestrator/chat')).toEqual([]);
  });

  it('reports each tool AGNT starts as progress', async () => {
    agnt.routes['POST /api/orchestrator/chat'] = answered('c1', 'Done.');
    const client = await connect();
    const progress = [];
    await call(client, 'agnt_ask', { message: 'Research it' }, { onprogress: (update) => progress.push(update.message) });
    expect(progress).toEqual(['Running web_search', 'Running web_search']);
  });

  it('asks a saved agent by name, without the chat window\'s extras', async () => {
    agnt.routes['GET /api/agents/summary'] = json({ agents: [{ id: 'a1', name: 'Researcher' }, { id: 'a2', name: 'Writer' }] });
    agnt.routes['POST /api/agents/a1/chat'] = answered('c9', 'Found it.');
    const client = await connect();
    const result = await call(client, 'agnt_ask', { message: 'Find it', agent: 'researcher' });

    expect(textOf(result)).toContain('agent: Researcher');
    expect(agnt.sent('POST', '/api/agents/a1/chat')[0].body.runtime).toEqual({ profile: 'background' });
  });

  it('suggests close names for an unknown agent', async () => {
    agnt.routes['GET /api/agents/summary'] = json({ agents: [{ id: 'a1', name: 'Research Assistant', description: '' }] });
    const client = await connect();
    const result = await call(client, 'agnt_ask', { message: 'Hi', agent: 'Research' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('"Research Assistant" (a1)');
  });

  it('returns a conversation id to check later when AGNT is still working', async () => {
    agnt.routes['POST /api/orchestrator/chat'] = sse([
      ['conversation_started', { conversationId: 'c2' }],
      ['content_delta', { delta: 'Reading 40 files', accumulated: 'Reading 40 files' }],
    ], { holdOpen: true });
    const client = await connect();
    const result = await call(client, 'agnt_ask', { message: 'Audit the repo', wait_seconds: 1 });

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('still working');
    expect(textOf(result)).toContain('Reading 40 files');
    expect(textOf(result)).toContain('conversation_id: c2');
    expect(agnt.sent('POST', '/api/orchestrator/runs/c2/cancel')).toEqual([]);

    agnt.routes['GET /api/orchestrator/runs/c2'] = json({ known: true, active: true, startedAt: 1_700_000_000_000 });
    expect(JSON.parse(textOf(await call(client, 'agnt_check', { conversation_id: 'c2' }))).status).toBe('running');

    agnt.routes['GET /api/orchestrator/runs/c2'] = json({ known: true, active: false, ended: true, status: 'completed' });
    agnt.routes['GET /api/orchestrator/conversations/c2'] = json({ success: true, conversation: { messages: [] } });
    expect(JSON.parse(textOf(await call(client, 'agnt_check', { conversation_id: 'c2' }))).status).toBe('finishing');

    agnt.routes['GET /api/orchestrator/conversations/c2'] = json({
      success: true,
      conversation: { messages: [{ role: 'user', content: 'Audit the repo' }, { role: 'assistant', content: 'Two issues.' }], finalResponse: 'Two issues.' },
    });
    const done = await call(client, 'agnt_check', { conversation_id: 'c2' });
    expect(textOf(done)).toContain('Two issues.');
    expect(textOf(done)).toContain('status: completed');

    agnt.routes['POST /api/orchestrator/chat'] = answered('c2', 'Fixed.');
    await call(client, 'agnt_ask', { message: 'Fix them', conversation_id: 'c2' });
    expect(agnt.sent('POST', '/api/orchestrator/chat').at(-1).body.history).toEqual([
      { role: 'user', content: 'Audit the repo' }, { role: 'assistant', content: 'Two issues.' },
    ]);
  });

  it('reports a run that ends in an error', async () => {
    agnt.routes['POST /api/orchestrator/chat'] = sse([
      ['conversation_started', { conversationId: 'c3' }],
      ['error', { error: 'Provider request failed', recoverable: false }],
      ['done', {}],
    ]);
    const client = await connect();
    const result = await call(client, 'agnt_ask', { message: 'Hi' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe('AGNT could not finish: Provider request failed');
  });
});

describe('agnt_find and agnt_call_tool', () => {
  const catalog = [
    { id: 'gmail_api', description: 'Send, reply and read emails in Gmail', is_plugin: true, plugin_name: 'gmail-plugin', parameters: { type: 'object', properties: { operation: { type: 'string' } } } },
    { id: 'execute_shell_command', description: 'Run a shell command', is_plugin: false, parameters: { type: 'object', properties: { command: { type: 'string' } } } },
    { id: 'web_search', description: 'Search the web', is_plugin: false, parameters: { type: 'object', properties: { query: { type: 'string' } } } },
    { id: 'cua_click', description: 'Click on the desktop', is_plugin: true, plugin_name: 'cua-toolkit', parameters: { type: 'object', properties: {} } },
  ];

  beforeEach(() => {
    agnt.routes['GET /api/tools/orchestrator-tools'] = json({ tools: catalog });
    agnt.routes['GET /api/plugins/installed'] = json({ plugins: [
      { name: 'gmail-plugin', detectedCapabilities: [] },
      { name: 'cua-toolkit', detectedCapabilities: ['filesystem', 'spawn-process'] },
    ] });
    agnt.routes['POST /api/tools/gmail_api/execute'] = json({ success: true, tool: 'gmail_api', result: { sent: true, id: 'm1' } });
    agnt.routes['POST /api/tools/execute_shell_command/execute'] = json({ success: true, result: { stdout: 'ok' } });
  });

  it('finds a tool with its input schema, asking AGNT for schemas', async () => {
    const client = await connect();
    const found = JSON.parse(textOf(await call(client, 'agnt_find', { kind: 'tools', query: 'gmail email' })));

    expect(found.results[0]).toEqual({
      name: 'gmail_api',
      description: 'Send, reply and read emails in Gmail',
      source: 'plugin: gmail-plugin',
      callable: true,
      input_schema: catalog[0].parameters,
    });
    expect(agnt.sent('GET', '/api/tools/orchestrator-tools')[0].query).toEqual({ include: 'parameters' });
  });

  it('marks which tools this access level can call', async () => {
    const callableAt = async (access) => {
      const client = await connect({ access });
      const found = JSON.parse(textOf(await call(client, 'agnt_find', { kind: 'tools', limit: 10 })));
      return Object.fromEntries(found.results.map((tool) => [tool.name, tool.callable]));
    };
    expect(await callableAt('run')).toEqual({ gmail_api: true, execute_shell_command: false, web_search: true, cua_click: false });
    expect(await callableAt('full')).toEqual({ gmail_api: true, execute_shell_command: true, web_search: true, cua_click: true });
  });

  it('notes when AGNT does not report input schemas', async () => {
    agnt.routes['GET /api/tools/orchestrator-tools'] = json({ tools: catalog.map(({ parameters, ...tool }) => tool) });
    const client = await connect();
    const found = JSON.parse(textOf(await call(client, 'agnt_find', { kind: 'tools', query: 'search' })));
    expect(found.results[0].input_schema).toBeUndefined();
    expect(found.note).toMatch(/does not report tool input schemas/);
  });

  it('calls a connected-app tool and returns its result', async () => {
    const client = await connect();
    const result = await call(client, 'agnt_call_tool', { name: 'gmail-api', args: { operation: 'Send Email' } });

    expect(result.isError).toBeFalsy();
    expect(JSON.parse(textOf(result))).toEqual({ sent: true, id: 'm1' });
    expect(agnt.sent('POST', '/api/tools/gmail_api/execute')[0].body).toEqual({ args: { operation: 'Send Email' } });
  });

  it('calls shell and desktop tools only at access level full', async () => {
    const client = await connect();
    for (const name of ['execute_shell_command', 'cua_click']) {
      const refused = await call(client, 'agnt_call_tool', { name, args: {} });
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toContain('AGNT_MCP_ACCESS is "full"');
    }
    expect(agnt.requests.filter((request) => request.path.endsWith('/execute'))).toEqual([]);

    const full = await connect({ access: 'full' });
    const ran = await call(full, 'agnt_call_tool', { name: 'execute_shell_command', args: { command: 'echo ok' } });
    expect(JSON.parse(textOf(ran))).toEqual({ stdout: 'ok' });
  });

  it('refuses a tool AGNT does not have', async () => {
    const client = await connect();
    const result = await call(client, 'agnt_call_tool', { name: 'made_up_tool' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('AGNT has no tool named "made_up_tool"');
  });

  it('returns a tool\'s own failure as an error', async () => {
    agnt.routes['POST /api/tools/web_search/execute'] = json({ success: false, tool: 'web_search', error: 'quota exceeded' });
    const client = await connect();
    const result = await call(client, 'agnt_call_tool', { name: 'web_search', args: { query: 'x' } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('web_search failed: quota exceeded');
  });
});

describe('agnt_find for agents, workflows, goals and connections', () => {
  it('ranks by name and trims descriptions', async () => {
    agnt.routes['GET /api/workflows/summary'] = json({ workflows: [
      { id: 'w1', name: 'Weekly report', description: 'x'.repeat(500), status: 'active', node_count: 4 },
      { id: 'w2', name: 'Inbox triage', description: 'Sorts the weekly inbox', status: 'inactive', node_count: 3 },
    ] });
    const client = await connect();
    const found = JSON.parse(textOf(await call(client, 'agnt_find', { kind: 'workflows', query: 'weekly' })));
    expect(found.results.map((workflow) => workflow.id)).toEqual(['w1', 'w2']);
    expect(found.results[0].description.length).toBeLessThanOrEqual(300);
  });

  it('lists connections with their status', async () => {
    agnt.routes['GET /api/users/connection-health'] = json({ success: true, data: { providers: [
      { provider: 'google', status: 'healthy' }, { provider: 'slack', status: 'expired' },
    ] } });
    const client = await connect({ access: 'read' });
    const found = JSON.parse(textOf(await call(client, 'agnt_find', { kind: 'connections' })));
    expect(found.results).toEqual([{ name: 'google', status: 'healthy' }, { name: 'slack', status: 'expired' }]);
  });
});

describe('agnt_run_workflow', () => {
  beforeEach(() => {
    agnt.routes['GET /api/workflows/summary'] = json({ workflows: [
      { id: 'w1', name: 'Weekly report' }, { id: 'w2', name: 'Inbox triage' }, { id: 'w3', name: 'Inbox triage' },
    ] });
  });

  it('runs a workflow by name and returns its outputs', async () => {
    agnt.routes['POST /api/workflows/w1/run'] = json({ success: true, executionId: 'e1', outputs: { n2: { total: 42 } }, errors: {} });
    const client = await connect();
    const result = await call(client, 'agnt_run_workflow', { workflow: 'weekly report', input: { week: 47 } });

    expect(JSON.parse(textOf(result))).toEqual({
      workflow: 'Weekly report', workflow_id: 'w1', success: true, execution_id: 'e1', outputs: { n2: { total: 42 } }, errors: {},
    });
    expect(agnt.sent('POST', '/api/workflows/w1/run')[0].body).toEqual({ input: { week: 47 } });
  });

  it('returns a failed step as an error with its details', async () => {
    agnt.routes['POST /api/workflows/w1/run'] = json({ success: false, executionId: 'e2', outputs: {}, errors: { n2: 'timeout' } }, 422);
    const client = await connect();
    const result = await call(client, 'agnt_run_workflow', { workflow: 'w1' });
    expect(result.isError).toBe(true);
    expect(JSON.parse(textOf(result)).errors).toEqual({ n2: 'timeout' });
  });

  it('asks for an id when two workflows share a name', async () => {
    const client = await connect();
    const result = await call(client, 'agnt_run_workflow', { workflow: 'Inbox triage' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('w2, w3');
  });
});

describe('goals, status, cancel and recall', () => {
  it('plans and starts a new goal', async () => {
    agnt.routes['POST /api/goals/create'] = json({ message: 'Goal created and analyzed', goal: { id: 'g1', title: 'Ship the MCP' } }, 201);
    agnt.routes['POST /api/goals/g1/execute'] = json({ message: 'Goal execution started', goalId: 'g1', status: 'executing' });
    const client = await connect();
    const result = JSON.parse(textOf(await call(client, 'agnt_start_goal', { description: 'Ship the MCP with tests', priority: 'high' })));

    expect(result).toMatchObject({ goal_id: 'g1', title: 'Ship the MCP', status: 'executing' });
    expect(agnt.sent('POST', '/api/goals/create')[0].body).toEqual({ title: 'Ship the MCP with tests', description: 'Ship the MCP with tests', priority: 'high' });
  });

  it('runs an existing goal without planning a new one', async () => {
    agnt.routes['POST /api/goals/g7/execute'] = json({ status: 'executing' });
    const client = await connect();
    await call(client, 'agnt_start_goal', { goal_id: 'g7' });
    expect(agnt.sent('POST', '/api/goals/create')).toEqual([]);
    expect(agnt.sent('POST', '/api/goals/g7/execute')).toHaveLength(1);
  });

  it('checks a goal and needs exactly one id', async () => {
    agnt.routes['GET /api/goals/g1/status'] = json({ goalId: 'g1', status: 'active', progress: 40 });
    const client = await connect();
    expect(JSON.parse(textOf(await call(client, 'agnt_check', { goal_id: 'g1' })))).toMatchObject({ status: 'active', progress: 40 });
    expect((await call(client, 'agnt_check', {})).isError).toBe(true);
    expect((await call(client, 'agnt_check', { goal_id: 'g1', conversation_id: 'c1' })).isError).toBe(true);
  });

  it('cancels a conversation run and pauses a goal', async () => {
    agnt.routes['POST /api/orchestrator/runs/c1/cancel'] = json({ success: true, result: 'cancelled' });
    agnt.routes['POST /api/goals/g1/pause'] = json({ success: true });
    const client = await connect();
    expect(JSON.parse(textOf(await call(client, 'agnt_cancel', { conversation_id: 'c1' })))).toMatchObject({ result: 'cancelled' });
    expect(JSON.parse(textOf(await call(client, 'agnt_cancel', { goal_id: 'g1' })))).toMatchObject({ success: true });
  });

  it('searches history with the given filters', async () => {
    agnt.routes['GET /api/memory/search'] = json({ success: true, count: 1, results: [
      { kind: 'conversation', id: 'x', title: 'Pricing chat', snippet: 'we chose «annual»', timestamp: '2026-11-01T00:00:00Z', meta: { conversation_id: 'x' } },
    ] });
    const client = await connect({ access: 'read' });
    const found = JSON.parse(textOf(await call(client, 'agnt_recall', { query: 'pricing', sources: ['conversations', 'outputs'], limit: 5 })));

    expect(found.results[0]).toMatchObject({ kind: 'conversation', title: 'Pricing chat', ids: { conversation_id: 'x' } });
    expect(agnt.sent('GET', '/api/memory/search')[0].query).toEqual({ q: 'pricing', sources: 'conversations,outputs', limit: '5' });
  });
});

describe('when AGNT cannot be used', () => {
  it('explains that AGNT is not running', async () => {
    const closed = agnt.url;
    await agnt.close();
    agnt = await startFakeAgnt();
    const client = await connect({ baseUrl: closed });
    const result = await call(client, 'agnt_recall', { query: 'x' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(`AGNT is not reachable at ${closed}`);
  });

  it('explains a rejected API key', async () => {
    agnt.routes['GET /api/memory/search'] = json({ success: false, error: 'Invalid token' }, 401);
    const client = await connect();
    const result = await call(client, 'agnt_recall', { query: 'x' });
    expect(textOf(result)).toContain('AGNT did not accept the API key');
  });

  it('explains a missing API key without calling AGNT', async () => {
    const client = await connect({ token: '' });
    const result = await call(client, 'agnt_recall', { query: 'x' });
    expect(textOf(result)).toContain('No AGNT API key is set');
    expect(agnt.requests).toEqual([]);
  });
});
