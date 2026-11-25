/**
 * The AGNT MCP server: a small, fixed set of tools over the user's own AGNT.
 *
 * Eight tools, always in the same order, whatever is installed. The client
 * reaches the hundreds of tools, agents and workflows behind them through
 * agnt_find instead of having them all in its context.
 */

import { createRequire } from 'node:module';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { AgntError } from './agntClient.js';
import { allows, accessRequiredFor, normalizeToolName, DEFAULT_ACCESS } from './access.js';
import { rank } from './search.js';
import { createConversationStore, textTurns } from './conversations.js';

const { version: PACKAGE_VERSION } = createRequire(import.meta.url)('../package.json');

export const SERVER_INSTRUCTIONS = [
  'AGNT is the user\'s own agent platform, running on their computer or their AGNT cloud instance.',
  'It holds their agents, workflows, goals, memory, plugins and connected accounts (email, chat, code, docs, CRM and more) and uses those accounts on their behalf, so you never handle credentials.',
  '- Multi-step work, or unsure which tool fits: agnt_ask. AGNT plans it and runs it with everything it has.',
  '- One precise action: agnt_find with kind "tools", then agnt_call_tool with the input_schema it returned.',
  '- The user\'s saved automations: agnt_find kind "workflows", then agnt_run_workflow. Long autonomous objectives: agnt_start_goal.',
  '- Anything still running returns an id: poll it with agnt_check, stop it with agnt_cancel.',
  '- What the user did or decided before: agnt_recall.',
].join('\n');

export const TOOL_ORDER = Object.freeze([
  'agnt_ask', 'agnt_find', 'agnt_call_tool', 'agnt_run_workflow', 'agnt_start_goal', 'agnt_check', 'agnt_cancel', 'agnt_recall',
]);

const MAX_TEXT = 24_000;
const MAX_SCHEMA_CHARS = 6_000;
const CATALOG_TTL_MS = 60_000;
const HEARTBEAT_MS = 10_000;
const TOOL_CALL_TIMEOUT_MS = 300_000;
const GOAL_PLANNING_TIMEOUT_MS = 180_000;

export function clip(value, max = MAX_TEXT) {
  const textValue = typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? '');
  return textValue.length > max ? `${textValue.slice(0, max)}\n[${textValue.length - max} more characters not shown]` : textValue;
}

const reply = (value) => ({ content: [{ type: 'text', text: clip(value) }] });
const refuse = (message) => ({ isError: true, content: [{ type: 'text', text: message }] });
const brief = (value, max = 300) => {
  const textValue = String(value ?? '').replace(/\s+/g, ' ').trim();
  return textValue.length > max ? `${textValue.slice(0, max - 1)}…` : textValue;
};
const path = (strings, ...values) => strings.reduce((out, part, i) => out + part + (i < values.length ? encodeURIComponent(values[i]) : ''), '');

/** Memoises an async loader for `ttlMs`, sharing one in-flight load. */
function cached(load, ttlMs) {
  let value;
  let loadedAt = 0;
  let inflight = null;
  return async () => {
    if (value !== undefined && Date.now() - loadedAt < ttlMs) return value;
    if (!inflight) {
      inflight = load()
        .then((loaded) => { value = loaded; loadedAt = Date.now(); return loaded; })
        .finally(() => { inflight = null; });
    }
    return inflight;
  };
}

/** Finds an item by id, then by exact (case-insensitive) name; suggests close names otherwise. */
export function resolveByIdOrName(items, reference, { kind, nameKey = 'name' }) {
  const wanted = String(reference ?? '').trim();
  const byId = items.find((item) => String(item.id) === wanted);
  if (byId) return byId;
  const exact = items.filter((item) => String(item[nameKey] ?? '').trim().toLowerCase() === wanted.toLowerCase());
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    throw new AgntError(`${exact.length} ${kind}s are named "${wanted}". Pass one of these ids instead: ${exact.map((item) => item.id).join(', ')}`, { code: 'ambiguous' });
  }
  const { results } = rank(items, wanted, { [nameKey]: 3, description: 1 }, 5);
  const suggestions = results.map((item) => `"${item[nameKey]}" (${item.id})`).join(', ');
  throw new AgntError(`AGNT has no ${kind} named "${wanted}".${suggestions ? ` Closest: ${suggestions}.` : ` Use agnt_find with kind "${kind}s".`}`, { code: 'not_found' });
}

/** Progress notifications for one tool call, when the client asked for them. */
function progressReporter(extra) {
  const token = extra?._meta?.progressToken;
  if (token === undefined || typeof extra?.sendNotification !== 'function') return { report() {}, stop() {} };
  let step = 0;
  const report = (message) => {
    step += 1;
    extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: step, message } }).catch(() => {});
  };
  const heartbeat = setInterval(() => report('AGNT is still working'), HEARTBEAT_MS);
  heartbeat.unref?.();
  return { report, stop: () => clearInterval(heartbeat) };
}

function toolTally(names) {
  const counts = new Map();
  for (const name of names) counts.set(name, (counts.get(name) || 0) + 1);
  return [...counts].map(([name, count]) => (count > 1 ? `${name} x${count}` : name)).join(', ');
}

function footer({ conversationId, agentName, tools, status }) {
  const parts = [`conversation_id: ${conversationId}`];
  if (agentName) parts.push(`agent: ${agentName}`);
  if (status) parts.push(`status: ${status}`);
  if (tools?.length) parts.push(`tools used: ${toolTally(tools)}`);
  return `[AGNT | ${parts.join(' | ')}]`;
}

/**
 * @param {object} options
 * @param {ReturnType<import('./agntClient.js').createAgntClient>} options.client
 * @param {'read'|'run'|'full'} [options.access]
 * @param {ReturnType<typeof createConversationStore>} [options.conversations]
 */
export function createAgntMcpServer({ client, access = DEFAULT_ACCESS, conversations = createConversationStore() }) {
  const server = new McpServer(
    { name: 'agnt', title: 'AGNT', version: PACKAGE_VERSION },
    { instructions: SERVER_INSTRUCTIONS },
  );

  const toolCatalog = cached(async () => {
    const body = await client.get('/api/tools/orchestrator-tools', { query: { include: 'parameters' } });
    return Array.isArray(body?.tools) ? body.tools : [];
  }, CATALOG_TTL_MS);

  const installedPlugins = cached(async () => {
    const body = await client.get('/api/plugins/installed', { timeoutMs: 60_000 });
    return Array.isArray(body?.plugins) ? body.plugins : [];
  }, CATALOG_TTL_MS);

  const pluginCapabilities = async () => new Map((await installedPlugins()).map((plugin) => [plugin.name, plugin.detectedCapabilities || []]));

  /** Access a direct call needs; null when AGNT has no such tool. */
  async function accessForTool(toolName) {
    if (accessRequiredFor(toolName) === 'full') return 'full';
    const tool = (await toolCatalog()).find((entry) => normalizeToolName(entry.id) === toolName);
    if (!tool) return null;
    if (!tool.is_plugin) return 'run';
    const capabilities = (await pluginCapabilities()).get(tool.plugin_name);
    return capabilities ? accessRequiredFor(toolName, capabilities) : 'full';
  }

  async function rebuildConversation(conversationId) {
    try {
      const body = await client.get(path`/api/orchestrator/conversations/${conversationId}`);
      conversations.seed(conversationId, textTurns(body?.conversation?.messages));
    } catch (error) {
      if (error.code === 'not_found') {
        throw new AgntError(`AGNT has no conversation ${conversationId}. Leave conversation_id empty to start a new one.`, { code: 'not_found' });
      }
      throw error;
    }
  }

  const handlers = {
    async agnt_ask({ message, conversation_id: conversationId, agent, wait_seconds: waitSeconds = 50 }, extra) {
      let agentRow = null;
      if (agent) {
        const body = await client.get('/api/agents/summary');
        agentRow = resolveByIdOrName(body?.agents || [], agent, { kind: 'agent' });
      }
      if (conversationId && !conversations.has(conversationId)) await rebuildConversation(conversationId);

      const chatPath = agentRow ? path`/api/agents/${agentRow.id}/chat` : '/api/orchestrator/chat';
      const requestBody = {
        message,
        history: conversationId ? conversations.history(conversationId) : [],
        ...(conversationId ? { conversationId } : {}),
        ...(agentRow ? { runtime: { profile: 'background' } } : {}),
      };

      const run = { conversationId: conversationId || null, tools: [], answer: null, partial: '', error: null, started: false, finished: false };
      const stopWaiting = new AbortController();
      const deadline = setTimeout(() => stopWaiting.abort(), waitSeconds * 1000);
      const onClientCancel = () => stopWaiting.abort();
      extra?.signal?.addEventListener('abort', onClientCancel, { once: true });
      const progress = progressReporter(extra);

      try {
        const events = await client.stream(chatPath, requestBody, { signal: stopWaiting.signal });
        run.started = true;
        for await (const { event, data } of events) {
          if (event === 'conversation_started' && data?.conversationId) run.conversationId = data.conversationId;
          else if (event === 'content_delta') run.partial = typeof data?.accumulated === 'string' ? data.accumulated : run.partial + (data?.delta || '');
          else if (event === 'tool_start' && data?.toolCall?.name) {
            run.tools.push(data.toolCall.name);
            progress.report(`Running ${data.toolCall.name}`);
          } else if (event === 'final_content') run.answer = typeof data?.content === 'string' ? data.content : run.answer;
          else if (event === 'error') run.error = data?.error || data?.message || 'AGNT reported an error';
          else if (event === 'done') break;
        }
        run.finished = true;
      } catch (error) {
        if (!stopWaiting.signal.aborted) throw error;
      } finally {
        clearTimeout(deadline);
        extra?.signal?.removeEventListener('abort', onClientCancel);
        progress.stop();
      }

      if (extra?.signal?.aborted) {
        if (run.conversationId) await client.post(path`/api/orchestrator/runs/${run.conversationId}/cancel`, {}).catch(() => {});
        return refuse('Cancelled.');
      }

      if (!run.finished) {
        if (!run.started || !run.conversationId) return refuse(`AGNT did not start the task within ${waitSeconds}s. Try again, or raise wait_seconds.`);
        conversations.setPending(run.conversationId, message);
        const partial = run.partial.trim() ? `\n\nSo far:\n${clip(run.partial.trim(), 4_000)}` : '';
        return reply(`AGNT is still working on this.${partial}\n\nCall agnt_check with this conversation_id for the result, or agnt_cancel to stop it.\n${footer({ ...run, agentName: agentRow?.name, status: 'running' })}`);
      }

      const answer = run.answer ?? run.partial;
      if (!answer.trim()) return refuse(run.error ? `AGNT could not finish: ${run.error}` : 'AGNT finished without an answer.');
      if (run.conversationId) conversations.commit(run.conversationId, message, answer);
      return reply(`${answer}\n\n${footer({ ...run, agentName: agentRow?.name })}`);
    },

    async agnt_find({ kind, query, limit = 8 }) {
      const loaders = {
        tools: async () => {
          const [tools, capabilities] = await Promise.all([toolCatalog(), access === 'full' ? new Map() : pluginCapabilities()]);
          return tools.map((tool) => {
            const needs = tool.is_plugin && access !== 'full'
              ? (capabilities.has(tool.plugin_name) ? accessRequiredFor(tool.id, capabilities.get(tool.plugin_name)) : 'full')
              : accessRequiredFor(tool.id);
            return {
              name: tool.id,
              description: tool.description,
              source: tool.is_plugin ? `plugin: ${tool.plugin_name}` : String(tool.id).startsWith('mcp__') ? 'mcp server' : 'built in',
              plugin: tool.plugin_name || '',
              callable: allows(access, needs),
              ...(tool.parameters ? { input_schema: tool.parameters } : {}),
            };
          });
        },
        agents: async () => ((await client.get('/api/agents/summary'))?.agents || []).map((agent) => ({
          id: agent.id, name: agent.name, description: agent.description, model: agent.model || null, tools: agent.toolCount ?? null,
        })),
        workflows: async () => ((await client.get('/api/workflows/summary'))?.workflows || []).map((workflow) => ({
          id: workflow.id, name: workflow.name, description: workflow.description, status: workflow.status, nodes: workflow.node_count ?? null,
        })),
        goals: async () => ((await client.get('/api/goals/summary'))?.goals || []).map((goal) => ({
          id: goal.id, title: goal.title, description: goal.description, status: goal.status, progress: goal.progress ?? null,
          tasks: goal.task_count == null ? null : `${goal.completed_tasks ?? 0}/${goal.task_count}`, updated_at: goal.updated_at,
        })),
        skills: async () => ((await client.get('/api/skills'))?.skills || []).map((skill) => ({
          name: skill.name, description: skill.description, category: skill.category || '',
        })),
        plugins: async () => (await installedPlugins()).map((plugin) => ({
          name: plugin.name, title: plugin.displayName || plugin.name, description: plugin.description, enabled: plugin.enabled !== false,
          tools: (plugin.tools || []).map((tool) => tool.type).filter(Boolean),
        })),
        connections: async () => ((await client.get('/api/users/connection-health', { timeoutMs: 60_000 }))?.data?.providers || []).map((provider) => ({
          name: provider.provider, status: provider.status,
        })),
      };
      const fields = {
        tools: { name: 3, plugin: 2, description: 1 },
        agents: { name: 3, description: 1 },
        workflows: { name: 3, description: 1 },
        goals: { title: 3, description: 1 },
        skills: { name: 3, category: 1, description: 1 },
        plugins: { name: 3, title: 3, description: 1 },
        connections: { name: 3 },
      };

      const items = await loaders[kind]();
      const { total, results } = rank(items, query, fields[kind], limit);
      const exactName = results.length === 1 && String(results[0].name ?? '').toLowerCase() === String(query ?? '').trim().toLowerCase().replace(/-/g, '_');
      const shaped = results.map(({ plugin, ...item }) => {
        const out = { ...item, ...(item.description !== undefined ? { description: brief(item.description, exactName ? 2_000 : 300) } : {}) };
        if (out.input_schema && !exactName && JSON.stringify(out.input_schema).length > MAX_SCHEMA_CHARS) {
          out.input_schema = `Large schema: call agnt_find with kind "tools" and query "${out.name}" to see it.`;
        }
        return out;
      });
      const noSchemas = kind === 'tools' && shaped.length > 0 && !shaped.some((tool) => tool.input_schema);
      return reply({
        kind,
        ...(query ? { query } : {}),
        matches: total,
        showing: shaped.length,
        results: shaped,
        ...(noSchemas ? { note: 'This AGNT version does not report tool input schemas. Update AGNT, or use agnt_ask.' } : {}),
        ...(!query && total > shaped.length ? { tip: 'Pass a query to narrow the list.' } : {}),
      });
    },

    async agnt_call_tool({ name, args = {} }) {
      const toolName = normalizeToolName(name);
      if (access !== 'full') {
        const needs = await accessForTool(toolName);
        if (needs === null) return refuse(`AGNT has no tool named "${name}". Use agnt_find with kind "tools" to look it up.`);
        if (!allows(access, needs)) {
          return refuse(`${toolName} works directly on this computer, so this server calls it only when AGNT_MCP_ACCESS is "full" (it is "${access}").`);
        }
      }
      const { body } = await client.request('POST', path`/api/tools/${toolName}/execute`, { body: { args }, timeoutMs: TOOL_CALL_TIMEOUT_MS });
      if (body?.success === false) {
        const details = body.details && typeof body.details === 'object' ? `\n${clip(body.details, 4_000)}` : '';
        return refuse(`${toolName} failed: ${body.error || 'no reason given'}${details}`);
      }
      return reply(body?.result ?? body);
    },

    async agnt_run_workflow({ workflow, input = {}, wait_seconds: waitSeconds = 120 }, extra) {
      const workflows = (await client.get('/api/workflows/summary'))?.workflows || [];
      const target = resolveByIdOrName(workflows, workflow, { kind: 'workflow' });
      try {
        const { status, body } = await client.request('POST', path`/api/workflows/${target.id}/run`, {
          body: { input }, okStatuses: [422], timeoutMs: waitSeconds * 1000, signal: extra?.signal,
        });
        const result = { workflow: target.name, workflow_id: target.id, success: Boolean(body?.success), execution_id: body?.executionId || null, outputs: body?.outputs || {}, errors: body?.errors || {} };
        return status === 422 ? { ...reply(result), isError: true } : reply(result);
      } catch (error) {
        if (error.code !== 'timeout') throw error;
        return reply(`"${target.name}" is still running in AGNT after ${waitSeconds}s; it keeps running there. Its result will appear in AGNT's run history (agnt_recall with sources ["executions"]).`);
      }
    },

    async agnt_start_goal({ goal_id: goalId, title, description, priority }) {
      let id = goalId;
      let goalTitle = title || null;
      if (!id) {
        if (!description && !title) return refuse('Give either goal_id (to run an existing goal) or a description of the new goal.');
        const created = await client.post('/api/goals/create', {
          title: title || brief(description, 80),
          ...(description ? { description } : {}),
          ...(priority ? { priority } : {}),
        }, { timeoutMs: GOAL_PLANNING_TIMEOUT_MS });
        id = created?.goal?.id;
        goalTitle = created?.goal?.title || goalTitle;
        if (!id) throw new AgntError('AGNT planned the goal but returned no goal id.');
      }
      const started = await client.post(path`/api/goals/${id}/execute`, {});
      return reply({ goal_id: id, ...(goalTitle ? { title: goalTitle } : {}), status: started?.status || 'executing', next: 'agnt_check with this goal_id shows progress; agnt_cancel pauses it.' });
    },

    async agnt_check({ conversation_id: conversationId, goal_id: goalId, execution_id: executionId }) {
      const given = [conversationId, goalId, executionId].filter(Boolean);
      if (given.length !== 1) return refuse('Give exactly one of conversation_id, goal_id or execution_id.');
      if (goalId) return reply({ goal_id: goalId, ...(await client.get(path`/api/goals/${goalId}/status`)) });
      if (executionId) return reply(await client.get(path`/api/executions/${executionId}`));

      const run = await client.get(path`/api/orchestrator/runs/${conversationId}`);
      if (run?.active) {
        return reply({ conversation_id: conversationId, status: 'running', started_at: run.startedAt ? new Date(run.startedAt).toISOString() : null, next: 'Check again shortly.' });
      }
      let log;
      try {
        log = (await client.get(path`/api/orchestrator/conversations/${conversationId}`))?.conversation;
      } catch (error) {
        if (error.code !== 'not_found') throw error;
        return reply({ conversation_id: conversationId, status: run?.known ? (run.status || 'ended') : 'unknown', note: 'AGNT has no saved answer for this conversation yet.' });
      }
      const turns = textTurns(log?.messages);
      const pending = conversations.pending(conversationId);
      if (pending && !turns.some((turn) => turn.role === 'user' && turn.content.includes(pending.slice(0, 200)))) {
        return reply({ conversation_id: conversationId, status: 'finishing', next: 'AGNT is saving the answer. Check again shortly.' });
      }
      const answer = typeof log?.finalResponse === 'string' && log.finalResponse.trim()
        ? log.finalResponse
        : [...turns].reverse().find((turn) => turn.role === 'assistant')?.content;
      if (!answer) return reply({ conversation_id: conversationId, status: run?.status || 'ended', note: 'The run ended without an answer.' });
      if (pending) conversations.commit(conversationId, pending, answer);
      else if (!conversations.has(conversationId)) conversations.seed(conversationId, turns);
      return reply(`${answer}\n\n${footer({ conversationId, status: run?.status || 'completed' })}`);
    },

    async agnt_cancel({ conversation_id: conversationId, goal_id: goalId }) {
      if (Boolean(conversationId) === Boolean(goalId)) return refuse('Give exactly one of conversation_id or goal_id.');
      if (goalId) return reply({ goal_id: goalId, ...(await client.post(path`/api/goals/${goalId}/pause`, {})) });
      return reply({ conversation_id: conversationId, ...(await client.post(path`/api/orchestrator/runs/${conversationId}/cancel`, {})) });
    },

    async agnt_recall({ query, since, until, sources, limit = 10 }) {
      const body = await client.get('/api/memory/search', {
        query: { q: query, since, until, sources: sources?.length ? sources.join(',') : undefined, limit },
        timeoutMs: 60_000,
      });
      const results = (body?.results || []).map((row) => ({
        kind: row.kind, title: row.title, snippet: brief(row.snippet, 400), timestamp: row.timestamp, ids: row.meta || {},
      }));
      return reply({ query, matches: body?.count ?? results.length, results });
    },
  };

  const recallSources = z.enum(['conversations', 'executions', 'outputs', 'insights', 'memory', 'versions']);

  const definitions = {
    agnt_ask: {
      level: 'run',
      config: {
        title: 'Ask AGNT',
        description: 'Hand a task to AGNT, the user\'s own agent platform. AGNT plans and carries it out with everything the user has set up: hundreds of tools, plugins, connected accounts (used with the user\'s own credentials), agents, workflows, goals, memory and files. Best for multi-step work or when you are unsure which tool fits. Set `agent` to ask one of the user\'s saved agents instead of AGNT\'s orchestrator. Returns the answer and a conversation_id; pass the conversation_id back to continue the same conversation. A task still running at wait_seconds returns its conversation_id: get the result with agnt_check.',
        inputSchema: {
          message: z.string().min(1).describe('The task or question, written as you would to a capable assistant.'),
          conversation_id: z.string().optional().describe('Continue this AGNT conversation (from an earlier agnt_ask result).'),
          agent: z.string().optional().describe('A saved agent\'s id or exact name (agnt_find kind "agents"). Omit for AGNT\'s orchestrator.'),
          wait_seconds: z.number().int().min(1).max(600).optional().describe('How long to wait for the answer before returning a conversation_id to check later. Default 50.'),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      },
    },
    agnt_find: {
      level: 'read',
      config: {
        title: 'Find in AGNT',
        description: 'Search what the user\'s AGNT has: tools (with their input_schema, ready for agnt_call_tool), agents, workflows, goals, skills, plugins, or connections (connected accounts and their status). Returns the best matches for `query`.',
        inputSchema: {
          kind: z.enum(['tools', 'agents', 'workflows', 'goals', 'skills', 'plugins', 'connections']).describe('What to search.'),
          query: z.string().optional().describe('Keywords, e.g. "send gmail" or "weekly report". An exact tool name returns that tool\'s full schema.'),
          limit: z.number().int().min(1).max(25).optional().describe('Most results to return. Default 8.'),
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
    },
    agnt_call_tool: {
      level: 'run',
      config: {
        title: 'Call an AGNT tool',
        description: 'Run one AGNT tool directly, with no AI in between: built-in tools, plugin tools and connected-app tools, using the user\'s connected accounts. Find the tool and its input_schema with agnt_find kind "tools" first.',
        inputSchema: {
          name: z.string().min(1).describe('The tool name exactly as agnt_find returned it.'),
          args: z.record(z.any()).optional().describe('Arguments matching the tool\'s input_schema.'),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      },
    },
    agnt_run_workflow: {
      level: 'run',
      config: {
        title: 'Run an AGNT workflow',
        description: 'Run one of the user\'s saved AGNT workflows once, now, and return its outputs. Does not switch the workflow on or change its schedule.',
        inputSchema: {
          workflow: z.string().min(1).describe('The workflow\'s id or exact name (agnt_find kind "workflows").'),
          input: z.record(z.any()).optional().describe('Passed to the workflow\'s trigger; later steps read it as the trigger\'s output.'),
          wait_seconds: z.number().int().min(1).max(600).optional().describe('How long to wait for the run to finish. Default 120.'),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      },
    },
    agnt_start_goal: {
      level: 'run',
      config: {
        title: 'Start an AGNT goal',
        description: 'Start a long-running, autonomous AGNT goal: AGNT plans the tasks, runs them, evaluates the result and keeps going until done. Give a description to create a new goal (planning takes up to a few minutes), or goal_id to run an existing one. Returns at once with a goal_id; follow it with agnt_check.',
        inputSchema: {
          description: z.string().optional().describe('What the goal should achieve, with any success criteria.'),
          title: z.string().optional().describe('A short title. Defaults to the start of the description.'),
          goal_id: z.string().optional().describe('Run an existing goal instead (agnt_find kind "goals").'),
          priority: z.enum(['low', 'medium', 'high']).optional(),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      },
    },
    agnt_check: {
      level: 'read',
      config: {
        title: 'Check on AGNT work',
        description: 'Status and result of AGNT work: a conversation (from agnt_ask), a goal (from agnt_start_goal) or a workflow execution. Give exactly one id.',
        inputSchema: {
          conversation_id: z.string().optional(),
          goal_id: z.string().optional(),
          execution_id: z.string().optional(),
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
    },
    agnt_cancel: {
      level: 'run',
      config: {
        title: 'Stop AGNT work',
        description: 'Stop a running agnt_ask conversation, or pause a goal. Give exactly one id.',
        inputSchema: {
          conversation_id: z.string().optional(),
          goal_id: z.string().optional(),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
    },
    agnt_recall: {
      level: 'read',
      config: {
        title: 'Search AGNT history',
        description: 'Search the user\'s AGNT history: past conversations, agent and workflow runs, generated outputs, insights and saved memories. Use it to find what was done or decided before.',
        inputSchema: {
          query: z.string().min(1).describe('Keywords; all must match.'),
          since: z.string().optional().describe('ISO-8601 lower bound, e.g. 2026-01-01T00:00:00Z.'),
          until: z.string().optional().describe('ISO-8601 upper bound.'),
          sources: z.array(recallSources).optional().describe('Limit to these sources. Default: all.'),
          limit: z.number().int().min(1).max(50).optional().describe('Most results to return. Default 10.'),
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
    },
  };

  for (const name of TOOL_ORDER) {
    const { level, config } = definitions[name];
    if (!allows(access, level)) continue;
    server.registerTool(name, config, async (args, extra) => {
      try {
        return await handlers[name](args, extra);
      } catch (error) {
        if (error instanceof AgntError) return refuse(error.message);
        console.error(`[agnt-mcp] ${name} failed:`, error);
        return refuse(`${name} failed unexpectedly: ${error?.message || error}`);
      }
    });
  }

  return server;
}
