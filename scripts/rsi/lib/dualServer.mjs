import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/**
 * Spawn an isolated headless AGNT server bound to PORT=0 in a throwaway USER_DATA_PATH.
 * Caps child V8 heap to prevent memory pressure during paired A/B runs.
 */
export async function spawnIsolatedServer({
  repoRoot,
  label = 'server',
  seedDbPath = null,
  extraEnv = {},
  bootTimeoutMs = 45000,
  maxOldSpaceMb = 1024,
}) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), `agnt-rsi-${label}-`));
  const dataDir = path.join(userDataDir, 'Data');
  fs.mkdirSync(dataDir, { recursive: true });
  const targetDb = path.join(dataDir, 'agnt.db');

  if (seedDbPath && fs.existsSync(seedDbPath)) {
    fs.copyFileSync(seedDbPath, targetDb);
  } else {
    fs.writeFileSync(targetDb, '');
  }

  const readyFile = path.join(userDataDir, 'bench-ready.json');
  const existingNodeOpts = String(process.env.NODE_OPTIONS || '').trim();
  const heapFlag = `--max-old-space-size=${maxOldSpaceMb}`;
  const nodeOptions = existingNodeOpts.includes('--max-old-space-size')
    ? existingNodeOpts
    : `${existingNodeOpts} ${heapFlag}`.trim();

  const env = {
    ...process.env,
    NODE_OPTIONS: nodeOptions,
    PORT: '0',
    AGNT_BENCH_MODE: '1',
    AGNT_BENCH_READY_FILE: readyFile,
    USER_DATA_PATH: userDataDir,
    NODE_ENV: 'test',
    ...extraEnv,
  };
  delete env.AGNT_HOME;
  delete env.ELECTRON_RUN_AS_NODE;

  const child = spawn(process.execPath, ['backend/server.js'], {
    cwd: repoRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const logs = [];
  let port = null;
  let host = '127.0.0.1';
  let exited = false;

  const readyPromise = new Promise((resolve, reject) => {
    let poll = null;
    const finish = (h, p) => {
      if (port) return;
      port = p;
      host = h;
      clearTimeout(timer);
      if (poll) clearInterval(poll);
      resolve({ host, port });
    };
    const timer = setTimeout(() => {
      if (poll) clearInterval(poll);
      reject(new Error(`[${label}] Timed out waiting for agntBenchReady after ${bootTimeoutMs}ms.\nLast logs:\n${logs.slice(-25).join('\n')}`));
    }, bootTimeoutMs);

    poll = setInterval(() => {
      if (!fs.existsSync(readyFile)) return;
      try {
        const msg = JSON.parse(fs.readFileSync(readyFile, 'utf8'));
        if (msg.agntBenchReady && msg.port) finish(msg.host || '127.0.0.1', Number(msg.port));
      } catch { /* half-written */ }
    }, 50);

    const onLine = (line) => {
      logs.push(line);
      if (logs.length > 300) logs.shift();
      if (line.includes('"agntBenchReady"')) {
        try {
          const idx = line.indexOf('{');
          const msg = JSON.parse(line.slice(idx));
          if (msg.agntBenchReady && msg.port) {
            finish(msg.host || '127.0.0.1', Number(msg.port));
            return;
          }
        } catch { /* ignore partial lines */ }
      }
      const m = line.match(/Master server listening on ([\d.]+|localhost):(\d+)/);
      if (m && Number(m[2]) > 0 && !port) {
        finish(m[1], Number(m[2]));
      }
    };

    let outBuf = '';
    child.stdout.on('data', (chunk) => {
      outBuf += chunk.toString('utf8');
      const parts = outBuf.split(/\r?\n/);
      outBuf = parts.pop() || '';
      for (const l of parts) if (l.trim()) onLine(l);
    });
    child.stderr.on('data', (chunk) => {
      for (const l of chunk.toString('utf8').split(/\r?\n/)) {
        if (l.trim()) {
          logs.push('[stderr] ' + l);
          if (logs.length > 300) logs.shift();
        }
      }
    });
    child.on('exit', (code, signal) => {
      exited = true;
      clearTimeout(timer);
      if (poll) clearInterval(poll);
      if (!port) {
        reject(new Error(`[${label}] Server exited early (code=${code}, signal=${signal}).\nLogs:\n${logs.slice(-30).join('\n')}`));
      }
    });
  });

  const info = await readyPromise;
  const baseUrl = `http://${info.host}:${info.port}`;

  async function stop() {
    if (!exited) {
      await new Promise((resolve) => {
        const killTimer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          resolve();
        }, 4000);
        child.once('exit', () => { clearTimeout(killTimer); resolve(); });
        try { child.kill('SIGTERM'); } catch { clearTimeout(killTimer); resolve(); }
      });
    }
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }

  return {
    label,
    host: info.host,
    port: info.port,
    baseUrl,
    apiBase: `${baseUrl}/api`,
    userDataDir,
    dbPath: targetDb,
    pid: child.pid,
    getLogs: () => [...logs],
    stop,
  };
}

/**
 * Drive one real /api/orchestrator/chat SSE turn against an isolated server.
 * Parses standard `event: <name>` + `data: <json>` SSE frames from chatTransport.js,
 * with identical transport retry handling on 429/5xx.
 */
export async function runOrchestratorTurn({
  apiBase,
  authToken,
  message,
  conversationId,
  history = null,
  provider = null,
  model = null,
  enabledTools = null,
  workspacePath = null,
  timeoutMs = 120000,
  maxRetries = 2,
  retryBaseMs = 2000,
}) {
  let attempt = 0;
  while (true) {
    attempt++;
    const result = await executeSingleTurn({
      apiBase,
      authToken,
      message,
      conversationId,
      history,
      provider,
      model,
      enabledTools,
      workspacePath,
      timeoutMs,
    });
    if (result.ok || !result.retryable || attempt > maxRetries) {
      return { ...result, attempts: attempt };
    }
    await new Promise(r => setTimeout(r, retryBaseMs * attempt));
  }
}

async function executeSingleTurn({
  apiBase,
  authToken,
  message,
  conversationId,
  history,
  provider,
  model,
  enabledTools,
  workspacePath,
  timeoutMs,
}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const started = Date.now();
  const events = [];
  const toolCalls = [];
  const toolErrors = [];
  let finalContent = '';
  let streamedContent = '';
  let usage = null;
  let error = null;
  let retryable = false;

  const body = { message, conversationId };
  if (Array.isArray(history)) body.history = history;
  if (provider) body.provider = provider;
  if (model) body.model = model;
  if (Array.isArray(enabledTools)) body.enabledTools = enabledTools;
  if (workspacePath) body.workspacePath = workspacePath;

  try {
    const res = await fetch(`${apiBase}/orchestrator/chat`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${authToken}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const txt = (await res.text().catch(() => '')).slice(0, 300);
      error = `HTTP ${res.status}: ${txt}`;
      retryable = res.status === 429 || res.status >= 500;
      return { ok: false, retryable, error, events, toolCalls, toolErrors, finalContent: '', usage, wallMs: Date.now() - started };
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let currentEvent = 'message';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const rawLine of lines) {
        const line = rawLine.trimEnd();
        if (line === '') {
          currentEvent = 'message';
          continue;
        }
        if (line.startsWith(':')) continue;
        if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim() || 'message';
          continue;
        }
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          const ev = JSON.parse(payload);
          const evType = currentEvent !== 'message' ? currentEvent : (ev.type || 'message');
          events.push({ event: evType, data: ev });
          if (evType === 'final_content' && typeof ev.content === 'string') {
            finalContent = ev.content;
            if (ev.recovered_from_error) error = error || 'recovered_from_error';
          } else if ((evType === 'content' || evType === 'token' || evType === 'text') && typeof ev.content === 'string') {
            streamedContent += ev.content;
          } else if (evType === 'complete' && typeof ev.content === 'string' && !finalContent) {
            finalContent = ev.content;
          } else if (evType === 'tool_call' || evType === 'tool_start') {
            toolCalls.push(ev.name || ev.tool_name || ev.tool || 'unknown');
          } else if (evType === 'tool_result' && (ev.success === false || ev.error)) {
            toolErrors.push({ tool: ev.name || ev.tool_name || 'unknown', error: String(ev.error || 'failed').slice(0, 160) });
          } else if (evType === 'error') {
            const msg = String(ev.error || ev.message || 'stream_error');
            error = msg;
            retryable = /429|rate.?limit|overloaded|503|502|504|ECONNRESET|timeout/i.test(msg);
          }
          if (ev.usage) usage = ev.usage;
        } catch { /* non-JSON SSE payload */ }
      }
    }
    const content = finalContent || streamedContent;
    return {
      ok: !error,
      retryable,
      error,
      events,
      toolCalls,
      toolErrors,
      finalContent: content,
      usage,
      wallMs: Date.now() - started,
    };
  } catch (err) {
    const msg = err?.message || String(err);
    retryable = /abort|timeout|ECONNRESET|fetch failed/i.test(msg);
    return { ok: false, retryable, error: msg, events, toolCalls, toolErrors, finalContent: finalContent || streamedContent, usage, wallMs: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Extract ground-truth subscription & reliability metrics directly from an isolated server's agnt.db.
 */
export async function extractRunTelemetry(dbPath, sinceMs = 0) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    return emptyTelemetry();
  }
  const sqlite3 = require('sqlite3');
  return new Promise((resolve) => {
    const db = new sqlite3.Database(dbPath, sqlite3.OPEN_READONLY, (openErr) => {
      if (openErr) return resolve(emptyTelemetry());
      const qAll = (sql, params = []) => new Promise(res => db.all(sql, params, (e, rows) => res(e ? [] : (rows || []))));
      (async () => {
        try {
          const llmRows = await qAll(
            `SELECT input_tokens, output_tokens, cache_read_tokens, duration_ms, status
             FROM llm_calls WHERE COALESCE(ts, 0) >= ?`,
            [sinceMs]
          );
          const toolRows = await qAll(
            `SELECT tool_name, status, (COALESCE(end_time, 0) - COALESCE(start_time, 0)) AS duration_ms
             FROM agent_tool_executions WHERE COALESCE(start_time, 0) >= ?`,
            [sinceMs]
          );
          const execRows = await qAll(
            `SELECT status, duration_ms FROM agent_executions WHERE COALESCE(started_at, 0) >= ?`,
            [sinceMs]
          );

          let inputTokens = 0;
          let cacheReadTokens = 0;
          let outputTokens = 0;
          let llmErrors = 0;
          for (const r of llmRows) {
            inputTokens += Number(r.input_tokens || 0);
            cacheReadTokens += Number(r.cache_read_tokens || 0);
            outputTokens += Number(r.output_tokens || 0);
            if (r.status && r.status !== 'ok' && r.status !== 'success' && r.status !== 'completed') llmErrors++;
          }
          const uncachedInputTokens = Math.max(0, inputTokens - cacheReadTokens);
          const cacheReadRatio = inputTokens > 0 ? Number((cacheReadTokens / inputTokens).toFixed(4)) : 1;

          const toolCalls = toolRows.length;
          const toolErrors = toolRows.filter(r => r.status && r.status !== 'completed' && r.status !== 'success').length;
          const toolErrorRate = toolCalls > 0 ? Number((toolErrors / toolCalls).toFixed(4)) : 0;
          const serverErrors = llmErrors + execRows.filter(r => r.status === 'failed' || r.status === 'error').length;

          resolve({
            inputTokens,
            cacheReadTokens,
            uncachedInputTokens,
            outputTokens,
            cacheReadRatio,
            llmCalls: llmRows.length,
            llmErrors,
            toolCalls,
            toolErrors,
            toolErrorRate,
            serverErrors,
          });
        } finally {
          db.close();
        }
      })();
    });
  });
}

function emptyTelemetry() {
  return {
    inputTokens: 0,
    cacheReadTokens: 0,
    uncachedInputTokens: 0,
    outputTokens: 0,
    cacheReadRatio: 1,
    llmCalls: 0,
    llmErrors: 0,
    toolCalls: 0,
    toolErrors: 0,
    toolErrorRate: 0,
    serverErrors: 0,
  };
}
