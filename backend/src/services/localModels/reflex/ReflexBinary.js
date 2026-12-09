import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const IDLE_SHUTDOWN_MS = 10 * 60_000;
const RPC_TIMEOUT_MS = 15_000;

export function resolveDefaultBinaryPath(dataDir = null) {
  const binName = process.platform === 'win32' ? 'agnt-reflex.exe' : 'agnt-reflex';
  const candidates = [
    process.env.AGNT_REFLEX_BIN,
    dataDir ? path.join(dataDir, binName) : null,
    path.resolve(__dirname, '../../../../native/agnt-reflex/build', binName),
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export function resolveDefaultAssetPath(fileName, dataDir = null) {
  const candidates = [
    dataDir ? path.join(dataDir, fileName) : null,
    path.resolve(__dirname, '../../../../native/agnt-reflex/assets', fileName),
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/**
 * Manages the portable CPU-first `agnt-reflex` child process over JSON-line stdio.
 * Lazily starts on first call, shuts down after idle timeout, and reports
 * `available: false` cleanly when no native binary exists on the host.
 */
export class ReflexBinary {
  constructor({ exePath = null, baseModelPath = null, threads = 4, canaryTokens = null } = {}) {
    this.exePath = exePath;
    this.baseModelPath = baseModelPath;
    this.threads = threads;
    this.canaryTokens = canaryTokens;
    this.proc = null;
    this.readyInfo = null;
    this.alive = false;
    this.nextId = 1;
    this.pending = new Map();
    this.chain = Promise.resolve();
    this.idleTimer = null;
    this.startPromise = null;
  }

  isAvailable() {
    return Boolean(this.exePath && fs.existsSync(this.exePath));
  }

  _bumpIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => { this.stop().catch(() => {}); }, IDLE_SHUTDOWN_MS);
    if (typeof this.idleTimer.unref === 'function') this.idleTimer.unref();
  }

  async ensureStarted() {
    if (this.alive) {
      this._bumpIdle();
      return this.readyInfo;
    }
    if (!this.isAvailable()) return null;
    if (this.startPromise) return this.startPromise;

    this.startPromise = this._spawnProcess().finally(() => { this.startPromise = null; });
    return this.startPromise;
  }

  async _spawnProcess() {
    const args = ['--threads', String(this.threads)];
    if (this.baseModelPath && fs.existsSync(this.baseModelPath)) {
      args.push('--base', this.baseModelPath);
    }

    const proc = spawn(this.exePath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = proc;

    const stderrBuf = [];
    proc.stderr.on('data', (d) => stderrBuf.push(d.toString('utf8')));
    proc.on('exit', (code) => {
      this.alive = false;
      this.proc = null;
      for (const [, w] of this.pending) w.reject(new Error(`agnt-reflex exited (${code})`));
      this.pending.clear();
    });

    const rl = readline.createInterface({ input: proc.stdout });
    const ready = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('agnt-reflex startup timeout')), 10_000);
      rl.on('line', (line) => {
        const t = line.trim();
        if (!t || !t.startsWith('{')) return;
        let msg;
        try { msg = JSON.parse(t); } catch { return; }
        if (msg.event === 'ready') {
          clearTimeout(timer);
          this.alive = true;
          this.readyInfo = msg;
          resolve(msg);
          return;
        }
        if (msg.id && this.pending.has(msg.id)) {
          const w = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          w.resolve(msg);
        }
      });
      proc.once('exit', (code) => {
        if (!this.alive) {
          clearTimeout(timer);
          reject(new Error(`agnt-reflex failed (${code}): ${stderrBuf.join('').trim()}`));
        }
      });
    });

    if (Array.isArray(this.canaryTokens) && this.canaryTokens.length >= 4) {
      await this._sendRaw('set_canary', { tokens: this.canaryTokens }).catch((error) => {
        console.warn(`[Reflex] Could not set the canary sequence: ${error?.message || error}`);
      });
    }
    this._bumpIdle();
    return ready;
  }

  _sendRaw(cmd, payload = {}) {
    return new Promise((resolve, reject) => {
      if (!this.alive || !this.proc) {
        resolve(null);
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`agnt-reflex RPC timeout: ${cmd}`));
        }
      }, RPC_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.proc.stdin.write(JSON.stringify({ id, cmd, ...payload }) + '\n', (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  call(cmd, payload = {}) {
    const run = async () => {
      const started = await this.ensureStarted();
      if (!started || !this.proc) return null;
      this._bumpIdle();
      return this._sendRaw(cmd, payload);
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => {});
    return next;
  }

  async stop() {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    if (!this.alive || !this.proc) return;
    try {
      await Promise.race([this.call('quit'), new Promise((r) => setTimeout(r, 800))]);
    } catch { /* ignore */ }
    try { this.proc?.kill(); } catch { /* ignore */ }
    this.alive = false;
    this.proc = null;
  }
}
