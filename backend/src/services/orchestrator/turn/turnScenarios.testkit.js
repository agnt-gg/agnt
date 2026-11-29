/**
 * Scripted chat turns.
 *
 * A scenario drives executeChatSegment the way a route does, with the model and
 * the tools replaced by scripts, and records what the turn did: the events it
 * sent, each request it made to the model, each tool it dispatched, what it
 * returned, and the rows it left behind.
 */
import { createHash } from 'node:crypto';
import db, { dbReady } from '../../../models/database/index.js';
import UserModel from '../../../models/UserModel.js';
import AgentModel from '../../../models/AgentModel.js';
import conversationManager from '../../ConversationManager.js';

export const PIN = Object.freeze({ provider: 'openai', model: 'gpt-4o-mini' });
export const SECOND_TIER = Object.freeze({ provider: 'anthropic', model: 'claude-sonnet-4-5' });
const FIXTURE_RESULT = JSON.stringify({ success: true, results: ['fixture'] });
const ONE_PIXEL_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const run = (sql, params = []) => new Promise((resolve, reject) => db.run(sql, params, (error) => (error ? reject(error) : resolve())));
const all = (sql, params = []) => new Promise((resolve, reject) => db.all(sql, params, (error, rows) => (error ? reject(error) : resolve(rows))));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const digest = (value) => createHash('sha1').update(JSON.stringify(value ?? null)).digest('hex').slice(0, 16);

function snapshot(value) {
  try {
    return value === undefined ? null : JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

export const toolCall = (id, name, args = {}) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const search = (id, query, extra = {}) => toolCall(id, 'web_search', { query, ...extra });

/** What an adapter hands back when its stream was cut off before any reply. */
export const emptyReply = () => ({
  responseMessage: { role: 'assistant', content: '' },
  toolCalls: [],
  recoveredFromError: true,
  recoveredError: 'Provider returned empty response',
});

/** What an adapter hands back when the provider call failed. */
export const providerFailure = (message) => ({
  responseMessage: { role: 'assistant', content: 'The provider returned an error.' },
  toolCalls: [],
  recoveredFromError: true,
  recoveredError: message,
});

export const eventNames = (turn) => turn.transport.filter(([kind]) => kind === 'send').map(([, name]) => name);
export const eventsNamed = (turn, name) => turn.transport.filter(([kind, sent]) => kind === 'send' && sent === name).map(([, , payload]) => payload);

function recordingTransport() {
  const calls = [];
  const closeListeners = new Set();
  return {
    calls,
    close() {
      for (const listener of [...closeListeners]) listener();
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    start() {
      calls.push(['start']);
    },
    finish() {
      calls.push(['finish']);
    },
    reject(status, error) {
      calls.push(['reject', status, error]);
      return { rejected: status, error };
    },
    send(name, payload) {
      calls.push(['send', name, snapshot(payload)]);
    },
  };
}

let ownedTablesCache = null;
async function ownedTables() {
  if (ownedTablesCache) return ownedTablesCache;
  const tables = await all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
  const owned = [];
  for (const { name } of tables) {
    let columns;
    try {
      columns = (await all(`PRAGMA table_info("${name}")`)).map((column) => column.name);
    } catch {
      continue;
    }
    const by = name === 'users' ? ['id'] : ['user_id', 'owner_id', 'conversation_id'].filter((column) => columns.includes(column));
    if (by.length) owned.push({ name, by });
  }
  ownedTablesCache = owned;
  return owned;
}

/** Every row the given users and conversations own, table by table. */
async function readFootprint(userIds, conversationIds) {
  const rowsByTable = {};
  for (const { name, by } of await ownedTables()) {
    const clauses = [];
    const params = [];
    for (const column of by) {
      const values = column === 'conversation_id' ? conversationIds : userIds;
      if (!values.length) continue;
      clauses.push(`"${column}" IN (${values.map(() => '?').join(',')})`);
      params.push(...values);
    }
    if (!clauses.length) continue;
    const where = clauses.join(' OR ');
    let rows;
    try {
      rows = await all(`SELECT * FROM "${name}" WHERE ${where} ORDER BY rowid`, params);
    } catch {
      try {
        rows = await all(`SELECT * FROM "${name}" WHERE ${where}`, params);
      } catch {
        continue;
      }
    }
    if (rows.length) rowsByTable[name] = snapshot(rows);
  }
  return rowsByTable;
}

function scriptedAdapter(provider, steps, sinkFor, formatToolResults) {
  let index = 0;
  return {
    deferredToolStyle: () => null,
    formatToolResults: formatToolResults || ((results) => results),
    async callStream(messages, tools, onChunk, context) {
      const callIndex = index++;
      sinkFor('modelCalls').push({
        provider,
        call: callIndex,
        messages: snapshot(messages),
        toolNames: (tools || []).map((tool) => tool?.function?.name || tool?.name || null),
        toolsDigest: digest(tools),
      });
      const scripted = steps[Math.min(callIndex, steps.length - 1)];
      const step = typeof scripted === 'function' ? await scripted({ callIndex, context }) : scripted;
      if (step.chunk) onChunk({ type: 'content', delta: step.chunk, accumulated: step.chunk });
      if (step.before) await step.before({ callIndex, context });
      if (step.throws) throw step.throws;
      if (step.result) return step.result;
      const { content = null, toolCalls = [] } = step;
      if (content) onChunk({ type: 'content', delta: content, accumulated: content });
      return {
        responseMessage: { role: 'assistant', content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
        toolCalls,
        usage: { input_tokens: 10, output_tokens: 3 },
      };
    },
  };
}

export async function createTurnHarness({ impl, createLlmAdapter, key }) {
  await dbReady;
  const userId = `turn-${key}`;
  const userIds = [];
  const adapters = new Map();
  const toolHandlers = new Map();
  const turns = [];
  const late = { adapterCreations: [], modelCalls: [], toolDispatches: [] };
  const notes = {};
  let active = null;
  let activeTransport = null;

  const sinkFor = (kind) => (active ? active[kind] : late[kind]);
  const addUser = async (id) => {
    await run('INSERT OR IGNORE INTO users(id,email,name) VALUES(?,?,?)', [id, `${id}@test.local`, 'turn fixture']);
    userIds.push(id);
    return id;
  };
  await addUser(userId);

  createLlmAdapter.mockImplementation(async (provider, _client, model) => {
    const name = String(provider).toLowerCase();
    sinkFor('adapterCreations').push({ provider: name, model: model ?? null });
    const adapter = adapters.get(name);
    if (!adapter) throw new Error(`No scripted model for ${name}`);
    return adapter;
  });

  const conversationIds = () => {
    const ids = new Set();
    for (const turn of turns) {
      for (const [kind, , payload] of turn.transport) if (kind === 'send' && payload?.conversationId) ids.add(payload.conversationId);
      if (turn.result?.conversationId) ids.add(turn.result.conversationId);
    }
    return [...ids];
  };
  const footprint = () => readFootprint(userIds, conversationIds());

  /** Wait until the turn's detached writes have stopped changing the database. */
  async function settle({ quietPolls = 3, intervalMs = 120, limitMs = 8000 } = {}) {
    let last = null;
    let quiet = 0;
    const deadline = Date.now() + limitMs;
    while (Date.now() < deadline) {
      const now = digest(await footprint());
      quiet = now === last ? quiet + 1 : 0;
      last = now;
      if (quiet >= quietPolls) return true;
      await sleep(intervalMs);
    }
    return false;
  }

  const dispatchTool = async ({ toolCallId, name, args }) => {
    sinkFor('toolDispatches').push({ toolCallId, name, args: snapshot(args) });
    const handler = toolHandlers.get(name);
    return handler ? handler({ toolCallId, args }) : FIXTURE_RESULT;
  };

  async function turn({ body, chatType = 'orchestrator', as = userId, context = {}, ...rest }) {
    const transport = recordingTransport();
    const record = { chatType, transport: transport.calls, adapterCreations: [], modelCalls: [], toolDispatches: [], result: null, threw: null };
    turns.push(record);
    active = record;
    activeTransport = transport;
    try {
      record.result = snapshot(await impl.executeChatSegment({ userId: as, authToken: 'Bearer test', body, chatType, transport, dispatchTool, ...rest }, context));
    } catch (error) {
      record.threw = String(error?.message || error);
    } finally {
      active = null;
    }
    await settle();
    return record;
  }

  return {
    userId,
    turn,
    settle,
    addUser,
    script: (provider, steps, { formatToolResults } = {}) => adapters.set(provider, scriptedAdapter(provider, steps, sinkFor, formatToolResults)),
    tool: (name, handler) => toolHandlers.set(name, handler),
    settings: (settings) => UserModel.writeUserSettings(userId, settings),
    agent: (id, definition) => AgentModel.createOrUpdate(id, definition, userId),
    forget: (conversationId) => conversationManager.delete(conversationId),
    conversationId: () => conversationIds().at(-1) || null,
    stashSteer: (text) => impl.stashSteer(conversationIds().at(-1), text),
    closeCaller: () => activeTransport?.close(),
    note: (label, value) => (notes[label] ||= []).push(snapshot(value)),
    notes,
    async until(predicate, limitMs = 5000) {
      const deadline = Date.now() + limitMs;
      while (!predicate() && Date.now() < deadline) await sleep(25);
      return predicate();
    },
    async finish() {
      const settled = await settle();
      return { turns, late, notes, settled, footprint: await footprint() };
    },
  };
}

const agentBody = (id, message, extra = {}) => ({
  message,
  agentId: id,
  agentContext: { name: 'Fixture Agent', description: 'A scripted agent.', systemPrompt: 'You are a fixture agent.', availableTools: [], toolExecutorMap: {} },
  ...PIN,
  ...extra,
});
const fixtureAgent = { name: 'Fixture Agent', description: 'A scripted agent.', status: 'active', systemPrompt: 'You are a fixture agent.', ...PIN };

async function firstTurnWithTool(h) {
  h.script('openai', [{ toolCalls: [search('c1', 'agnt')] }, { content: 'First answer.' }, { content: 'Second answer.' }]);
  return h.turn({ body: { message: 'search for agnt', ...PIN } });
}
export const TRIMMED_RESULT = '[result trimmed by the client]';
const followUpBody = (first) => ({
  message: 'and again?',
  history: [
    { role: 'user', content: 'search for agnt' },
    { role: 'assistant', content: null, tool_calls: [search('c1', 'agnt')] },
    { role: 'tool', tool_call_id: 'c1', content: TRIMMED_RESULT },
    { role: 'assistant', content: 'First answer.' },
  ],
  conversationId: first.result.conversationId,
  ...PIN,
});

function asyncCallbacks(h) {
  return {
    track: (executionId) => h.note('async.track', typeof executionId),
    settle: async () => h.note('async.settle', true),
    onProgress: async (progress) => h.note('async.onProgress', progress?.type || null),
    onComplete: async (result, execution) => h.note('async.onComplete', { result, functionName: execution?.functionName, status: execution?.status }),
    onError: async (error, execution) => h.note('async.onError', { message: error?.message || String(error), functionName: execution?.functionName }),
  };
}
const asyncSteps = () => [{ toolCalls: [search('c1', 'slow lookup', { _executeAsync: true, _estimatedMinutes: 1 })] }, { content: 'Started it in the background.' }];

export const TURN_SCENARIOS = [
  {
    key: 'text',
    async run(h) {
      h.script('openai', [{ content: 'Mocked reply.' }]);
      await h.turn({ body: { message: 'hello there', ...PIN } });
    },
  },
  {
    key: 'tool',
    async run(h) {
      h.script('openai', [{ toolCalls: [search('c1', 'agnt')] }, { content: 'Done.' }]);
      await h.turn({ body: { message: 'search for agnt', ...PIN } });
    },
  },
  {
    key: 'no-message',
    async run(h) {
      h.script('openai', [{ content: 'never sent' }]);
      await h.turn({ body: { ...PIN } });
    },
  },
  {
    key: 'steer-at-tool-seam',
    async run(h) {
      h.script('openai', [{ toolCalls: [search('c1', 'agnt')] }, { content: 'One line, as redirected.' }]);
      h.tool('web_search', async () => {
        h.stashSteer('Summarise it in one line instead.');
        return FIXTURE_RESULT;
      });
      await h.turn({ body: { message: 'search for agnt', ...PIN } });
    },
  },
  {
    key: 'steer-left-over',
    async run(h) {
      h.script('openai', [{ before: () => h.stashSteer('Too late for this turn.'), content: 'Plain answer.' }]);
      await h.turn({ body: { message: 'hello there', ...PIN } });
    },
  },
  {
    key: 'failover-first-request',
    async run(h) {
      await h.settings({ fallbackEnabled: true, fallbackProviders: [SECOND_TIER] });
      h.script('openai', [{ result: providerFailure('503 upstream unavailable') }]);
      h.script('anthropic', [{ content: 'Answer from the second tier.' }]);
      await h.turn({ body: { message: 'hello there', ...PIN } });
    },
  },
  {
    key: 'failover-mid-turn',
    async run(h) {
      await h.settings({ fallbackEnabled: true, fallbackProviders: [SECOND_TIER] });
      h.script('openai', [{ toolCalls: [search('c1', 'agnt')] }, { throws: new Error('503 upstream unavailable') }]);
      h.script('anthropic', [{ content: 'Finished on the second tier.' }]);
      await h.turn({ body: { message: 'search for agnt', ...PIN } });
    },
  },
  {
    key: 'stop-mid-stream',
    async run(h) {
      const stop = new AbortController();
      h.script('openai', [{ chunk: 'Partial ans', before: () => stop.abort('user_stop'), result: emptyReply() }]);
      await h.turn({ body: { message: 'hello there', ...PIN }, signal: stop.signal });
    },
  },
  {
    key: 'stop-during-tool',
    async run(h) {
      const stop = new AbortController();
      h.script('openai', [{ toolCalls: [search('c1', 'agnt')] }, { result: emptyReply() }]);
      h.tool('web_search', async () => {
        stop.abort('user_stop');
        return FIXTURE_RESULT;
      });
      await h.turn({ body: { message: 'search for agnt', ...PIN }, signal: stop.signal });
    },
  },
  {
    key: 'agent-caller-disconnect',
    async run(h) {
      await h.agent('agent-caller-disconnect', fixtureAgent);
      h.script('openai', [{ before: () => h.closeCaller(), result: emptyReply() }]);
      await h.turn({ chatType: 'agent', body: agentBody('agent-caller-disconnect', 'hello there', { runtime: { limits: { cancelOnDisconnect: true } } }) });
    },
  },
  {
    key: 'agent-time-limit',
    async run(h) {
      await h.agent('agent-time-limit', fixtureAgent);
      const cutOff = ({ context }) => new Promise((resolve) => {
        const signal = context?.abortSignal;
        if (!signal || signal.aborted) return resolve();
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      h.script('openai', [{ before: cutOff, result: emptyReply() }]);
      await h.turn({ chatType: 'agent', body: agentBody('agent-time-limit', 'hello there', { runtime: { limits: { timeoutMs: 80 } } }) });
    },
  },
  {
    key: 'async-tool-queued',
    async run(h) {
      await h.settings({ asyncToolsEnabled: true });
      h.script('openai', asyncSteps());
      await h.turn({ body: { message: 'look it up in the background', ...PIN }, managedAsyncCallbacks: asyncCallbacks(h) });
      await h.until(() => h.notes['async.onComplete'] || h.notes['async.onError']);
    },
  },
  {
    key: 'async-requested-while-off',
    async run(h) {
      h.script('openai', asyncSteps());
      await h.turn({ body: { message: 'look it up in the background', ...PIN }, managedAsyncCallbacks: asyncCallbacks(h) });
    },
  },
  {
    key: 'tool-round-ceiling',
    async run(h) {
      await h.settings({ maxToolRounds: 2 });
      h.script('openai', [({ callIndex }) => ({ toolCalls: [search(`c${callIndex}`, `again ${callIndex}`)] })]);
      await h.turn({ body: { message: 'keep searching', ...PIN } });
    },
  },
  {
    key: 'provider-error',
    async run(h) {
      h.script('openai', [{ result: providerFailure('500 internal error') }]);
      await h.turn({ body: { message: 'hello there', ...PIN } });
    },
  },
  {
    key: 'provider-throws',
    async run(h) {
      h.script('openai', [{ throws: new Error('500 internal error') }]);
      await h.turn({ body: { message: 'hello there', ...PIN } });
    },
  },
  {
    key: 'throw-outside-chain',
    async run(h) {
      const formatToolResults = () => {
        throw new Error('format exploded');
      };
      h.script('openai', [{ toolCalls: [search('c1', 'agnt')] }, { content: 'never sent' }], { formatToolResults });
      await h.turn({ body: { message: 'search for agnt', ...PIN } });
    },
  },
  {
    key: 'throw-outside-chain-400',
    async run(h) {
      const formatToolResults = () => {
        throw Object.assign(new Error('bad tool call'), { status: 400 });
      };
      h.script('openai', [{ toolCalls: [search('c1', 'agnt')] }, { content: 'never sent' }], { formatToolResults });
      await h.turn({ body: { message: 'search for agnt', ...PIN } });
    },
  },
  {
    key: 'follow-up-in-memory',
    async run(h) {
      const first = await firstTurnWithTool(h);
      await h.turn({ body: followUpBody(first) });
    },
  },
  {
    key: 'follow-up-reloaded',
    async run(h) {
      const first = await firstTurnWithTool(h);
      h.forget(first.result.conversationId);
      await h.turn({ body: followUpBody(first) });
    },
  },
  {
    key: 'follow-up-other-requester',
    async run(h) {
      const first = await firstTurnWithTool(h);
      const other = await h.addUser(`${h.userId}-other`);
      await h.turn({ as: other, body: followUpBody(first) });
    },
  },
  {
    key: 'follow-up-other-requester-reloaded',
    async run(h) {
      const first = await firstTurnWithTool(h);
      h.forget(first.result.conversationId);
      const other = await h.addUser(`${h.userId}-other`);
      await h.turn({ as: other, body: followUpBody(first) });
    },
  },
  {
    key: 'prepared-history',
    async run(h) {
      const first = await firstTurnWithTool(h);
      await h.turn({
        body: { message: 'continue', conversationId: first.result.conversationId, ...PIN },
        preparedHistory: [...first.result.messages, { role: 'user', content: 'continue' }],
        preparedState: first.result.prefixState,
      });
    },
  },
  {
    key: 'upload-text',
    async run(h) {
      h.script('openai', [{ content: 'Read it.' }]);
      const buffer = Buffer.from('alpha\nbeta\n', 'utf8');
      await h.turn({ body: { message: 'read this file', ...PIN }, files: [{ buffer, mimetype: 'text/plain', originalname: 'notes.txt', size: buffer.length }] });
    },
  },
  {
    key: 'upload-image',
    async run(h) {
      h.script('openai', [{ content: 'Saw it.' }]);
      const buffer = Buffer.from(ONE_PIXEL_PNG, 'base64');
      await h.turn({ body: { message: 'what is in this picture', ...PIN }, files: [{ buffer, mimetype: 'image/png', originalname: 'dot.png', size: buffer.length }] });
    },
  },
  {
    key: 'agent-chat',
    async run(h) {
      await h.agent('agent-chat-fixture', fixtureAgent);
      h.script('openai', [{ toolCalls: [search('c1', 'agnt')] }, { content: 'Agent answer.' }]);
      await h.turn({ chatType: 'agent', body: agentBody('agent-chat-fixture', 'search for agnt') });
    },
  },
];
