import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Spawn an isolated headless AGNT server bound to PORT=0 in a throwaway USER_DATA_PATH.
 * Never touches %APPDATA%/AGNT/Data/agnt.db or port 3333.
 */
export async function spawnIsolatedServer({
  repoRoot,
  label = 'server',
  seedDbPath = null,
  extraEnv = {},
  bootTimeoutMs = 45000,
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
  const env = {
    ...process.env,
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
      if (logs.length > 400) logs.shift();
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
        if (l.trim()) logs.push('[stderr] ' + l);
      }
    });
    child.on('exit', (code, signal) => {
      exited = true;
      clearTimeout(timer);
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
 * Tracks subscription-relevant metrics (tokens, cached read ratio, turns, tool errors, wallMs).
 */
export async function runOrchestratorTurn({
  apiBase,
  authToken,
  message,
  conversationId,
  provider = null,
  model = null,
  enabledTools = null,
  timeoutMs = 90000,
}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const started = Date.now();
  const events = [];
  let finalContent = '';
  let usage = null;
  let error = null;

  const body = { message, conversationId };
  if (provider) body.provider = provider;
  if (model) body.model = model;
  if (Array.isArray(enabledTools)) body.enabledTools = enabledTools;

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
      error = `HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`;
      return { ok: false, error, events, finalContent, usage, wallMs: Date.now() - started };
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          const ev = JSON.parse(payload);
          events.push(ev);
          if (ev.type === 'content' && typeof ev.content === 'string') finalContent += ev.content;
          if (ev.type === 'complete' && typeof ev.content === 'string' && !finalContent) finalContent = ev.content;
          if (ev.usage) usage = ev.usage;
          if (ev.type === 'error') error = ev.error || ev.message || 'stream_error';
        } catch { /* non-JSON SSE comment */ }
      }
    }
    return { ok: !error, error, events, finalContent, usage, wallMs: Date.now() - started };
  } catch (err) {
    return { ok: false, error: err.message, events, finalContent, usage, wallMs: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}
