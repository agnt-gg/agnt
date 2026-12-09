import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ReflexTokenizer, REFLEX_STOP_TOKEN } from './ReflexTokenizer.js';
import { ReflexEngram } from './ReflexEngram.js';
import { ReflexBinary, resolveDefaultBinaryPath, resolveDefaultAssetPath } from './ReflexBinary.js';
import { scrubReflexText, scrubToolCalls } from './ReflexScrubber.js';

const MAX_SHADOW_QUEUE = 32;
const HIGH_BLAST_TOOLS = new Set([
  'edit_file', 'write_file', 'delete_file', 'execute_shell_command', 'run_shell',
]);
const DESTRUCTIVE_ARG_RE = /\b(rm\s+-rf|del\s+\/f|format\s+[a-z]:|git\s+push|git\s+reset\s+--hard|drop\s+table|shutdown)\b/i;

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function defaultReflexDir() {
  if (process.env.AGNT_REFLEX_DIR) return process.env.AGNT_REFLEX_DIR;
  const appData = process.env.APPDATA || path.join(os.homedir(), '.agnt');
  return path.join(appData, 'AGNT', 'local-models', 'reflex');
}

function safeId(value, fallback = 'default') {
  return String(value || fallback).replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 64) || fallback;
}

function lastUserText(messages = []) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== 'user') continue;
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) {
      return m.content.map((b) => (typeof b === 'string' ? b : b?.text || '')).join(' ');
    }
  }
  return '';
}

function isHighBlastToolPlan(toolCalls = []) {
  for (const tc of toolCalls) {
    if (HIGH_BLAST_TOOLS.has(tc?.name)) return true;
    const serialized = JSON.stringify(tc?.args || {});
    if (DESTRUCTIVE_ARG_RE.test(serialized)) return true;
  }
  return false;
}

function computeModelConfidence(serveRes, vocabSize = 4096) {
  if (!serveRes || !serveRes.ok) return 0;
  const logV = Math.log(Math.max(256, vocabSize));
  const lp = clamp(1 - (-(serveRes.mean_logprob ?? -logV)) / logV, 0, 1);
  const ent = clamp(1 - ((serveRes.mean_entropy ?? logV) / logV), 0, 1);
  const pnll = clamp(1 - ((serveRes.prompt_nll ?? logV) / logV), 0, 1);
  return clamp(0.40 * lp + 0.30 * ent + 0.30 * pnll, 0, 1);
}

/**
 * Local pre-model service combining a portable CPU SIMD base+LoRA binary
 * with a per-user zero-VRAM host-RAM Engram index and background shadow learner.
 */
export class ReflexService {
  constructor(options = {}) {
    this.dataDir = options.dataDir || defaultReflexDir();
    this.config = {
      enabled: options.enabled ?? !process.env.VITEST,
      enableLowStake: options.enableLowStake ?? true,
      enableChatFastPath: options.enableChatFastPath ?? true,
      enableShadowLearning: options.enableShadowLearning ?? true,
      confidenceThreshold: options.confidenceThreshold ?? 0.62,
      lowStakeThreshold: options.lowStakeThreshold ?? 0.52,
      shadowTrainSteps: options.shadowTrainSteps ?? 10,
      shadowLr: options.shadowLr ?? 2.5e-3,
    };

    const tokPath = options.tokenizerPath || resolveDefaultAssetPath('reflex_tokenizer.json', this.dataDir);
    const basePath = options.baseModelPath || resolveDefaultAssetPath('agnt-reflex-base.agrf', this.dataDir);
    const exePath = options.exePath !== undefined ? options.exePath : resolveDefaultBinaryPath(this.dataDir);

    this.tokenizer = new ReflexTokenizer(tokPath);
    const canaryTokens = [...this.tokenizer.encode('<|ROUTE|>U:Check git status in repo\nA: LOCAL', 64), REFLEX_STOP_TOKEN];
    this.binary = options.binary || new ReflexBinary({
      exePath,
      baseModelPath: basePath,
      threads: options.threads || Math.min(4, Math.max(1, os.cpus().length)),
      canaryTokens,
    });

    this.engrams = new Map();
    this.shadowQueue = [];
    this.shadowDraining = false;
    this.metrics = {
      lowStakeHits: 0,
      lowStakeMisses: 0,
      chatFastPathHits: 0,
      chatFastPathMisses: 0,
      shadowLearned: 0,
      shadowDropped: 0,
    };
  }

  getEngram(userId = 'default') {
    const key = safeId(userId);
    let eng = this.engrams.get(key);
    if (!eng) {
      const p = path.join(this.dataDir, 'users', key, 'engram.json');
      eng = new ReflexEngram(p);
      this.engrams.set(key, eng);
    }
    return eng;
  }

  updateConfig(patch = {}) {
    const boolKeys = ['enabled', 'enableLowStake', 'enableChatFastPath', 'enableShadowLearning'];
    for (const k of boolKeys) {
      if (typeof patch[k] === 'boolean') this.config[k] = patch[k];
    }
    if (typeof patch.confidenceThreshold === 'number') {
      this.config.confidenceThreshold = clamp(patch.confidenceThreshold, 0.2, 0.98);
    }
    if (typeof patch.lowStakeThreshold === 'number') {
      this.config.lowStakeThreshold = clamp(patch.lowStakeThreshold, 0.2, 0.98);
    }
    if (typeof patch.shadowTrainSteps === 'number') {
      this.config.shadowTrainSteps = clamp(Math.round(patch.shadowTrainSteps), 0, 24);
    }
    if (typeof patch.shadowLr === 'number') {
      this.config.shadowLr = clamp(patch.shadowLr, 1e-4, 1e-2);
    }
    return { ...this.config };
  }

  async _probeModel(prefixText, maxGen = 36) {
    if (!this.binary.isAvailable()) return null;
    const tokens = this.tokenizer.encode(prefixText, 76);
    if (!tokens.length) return null;
    const res = await this.binary.call('serve', {
      tokens,
      max_gen: maxGen,
      stop_tok: REFLEX_STOP_TOKEN,
      temp: 0.0,
      seed: 1337,
    }).catch(() => null);
    if (!res || !res.ok) return null;
    return {
      ...res,
      text: this.tokenizer.decode(res.tokens || []).trim(),
      modelConf: computeModelConfidence(res, this.tokenizer.vocabSize),
    };
  }

  /**
   * Attempts a fast local completion for low-stake origins (title, suggestion, insight, system).
   * Returns null whenever confidence or the caller's validator rejects the candidate.
   */
  async tryLowStake({ userId = 'default', origin, messages, validate } = {}) {
    if (!this.config.enabled || !this.config.enableLowStake) return null;
    const prompt = scrubReflexText(lastUserText(messages), 160);
    if (prompt.length < 4) return null;

    const eng = this.getEngram(userId).lookup(prompt, { origin });
    const tag = origin === 'title' ? '<|TITLE|>' : '<|ANS|>';
    const probe = await this._probeModel(`${tag}U:${prompt}\nA: `, origin === 'title' ? 18 : 40);

    const modelConf = probe?.modelConf || 0;
    const combined = eng.bestSkill
      ? clamp(0.45 * modelConf + 0.55 * eng.hitScore, 0, 1)
      : clamp(modelConf * 0.70, 0, 1);

    const candidate = (eng.bestSkill && eng.hitScore >= 0.72 && eng.bestSkill.answer)
      ? eng.bestSkill.answer
      : (probe?.text || '');

    if (!candidate || combined < this.config.lowStakeThreshold) {
      this.metrics.lowStakeMisses++;
      return null;
    }
    if (typeof validate === 'function' && validate(candidate) !== true) {
      this.metrics.lowStakeMisses++;
      return null;
    }

    this.metrics.lowStakeHits++;
    return {
      text: candidate,
      confidence: Number(combined.toFixed(3)),
      latencyMs: probe?.latency_ms || 0.2,
      tokS: probe?.tok_s || 0,
      source: eng.bestSkill && eng.hitScore >= 0.72 ? 'reflex-engram' : 'reflex-model',
    };
  }

  /**
   * Evaluates whether a chat turn can be answered immediately by a learned
   * local skill + pre-model before invoking a frontier model.
   */
  async tryChatFastPath({ userId = 'default', prompt, availableToolNames = [], hasAttachments = false } = {}) {
    if (!this.config.enabled || !this.config.enableChatFastPath || hasAttachments) return null;
    const clean = scrubReflexText(prompt, 180);
    if (clean.length < 4) return null;

    const eng = this.getEngram(userId).lookup(clean, { origin: 'chat' });
    if (!eng.bestSkill || eng.hitScore < 0.65) {
      this.metrics.chatFastPathMisses++;
      return null;
    }

    const toolCalls = eng.bestSkill.toolCalls || [];
    const allowed = new Set(availableToolNames);
    if (toolCalls.some((tc) => !allowed.has(tc.name))) {
      this.metrics.chatFastPathMisses++;
      return null;
    }

    const probe = await this._probeModel(`<|TOOL|>U:${clean}\nA: `, 32);
    const modelConf = probe ? probe.modelConf : 0.65;
    const combined = clamp(0.40 * modelConf + 0.60 * eng.hitScore, 0, 1);
    const needed = isHighBlastToolPlan(toolCalls)
      ? Math.min(0.92, this.config.confidenceThreshold + 0.18)
      : this.config.confidenceThreshold;

    if (combined < needed) {
      this.metrics.chatFastPathMisses++;
      return null;
    }

    this.metrics.chatFastPathHits++;
    return {
      matched: true,
      skillId: eng.bestSkill.id,
      toolCalls,
      answer: eng.bestSkill.answer,
      confidence: Number(combined.toFixed(3)),
      engramHit: eng.hitScore,
      engramUs: eng.lookupUs,
      modelLatencyMs: probe?.latency_ms || 0,
      modelTokS: probe?.tok_s || 0,
    };
  }

  /**
   * Queues a verified completed exchange for background Engram + LoRA learning.
   * Non-blocking; bounded queue prevents unbounded memory growth.
   */
  enqueueShadowReceipt({ userId = 'default', origin = 'chat', prompt, toolCalls = [], answer = '', source = 'frontier', verified = true } = {}) {
    if (!this.config.enabled || !this.config.enableShadowLearning || !verified) return false;
    const cleanPrompt = scrubReflexText(prompt, 200);
    const cleanAnswer = scrubReflexText(answer, 600);
    const cleanTools = scrubToolCalls(toolCalls);
    if (cleanPrompt.length < 4 || (!cleanAnswer && cleanTools.length === 0)) return false;

    this.getEngram(userId).upsertSkill({
      origin,
      prompt: cleanPrompt,
      toolCalls: cleanTools,
      answer: cleanAnswer,
      source,
    });

    if (this.shadowQueue.length >= MAX_SHADOW_QUEUE) {
      this.shadowQueue.shift();
      this.metrics.shadowDropped++;
    }
    this.shadowQueue.push({ origin, prompt: cleanPrompt, toolCalls: cleanTools, answer: cleanAnswer });
    this._drainShadowQueue();
    return true;
  }

  async _drainShadowQueue() {
    if (this.shadowDraining) return;
    this.shadowDraining = true;
    try {
      while (this.shadowQueue.length > 0) {
        const item = this.shadowQueue.shift();
        if (!this.binary.isAvailable() || this.config.shadowTrainSteps <= 0) {
          this.metrics.shadowLearned++;
          continue;
        }
        const tag = item.origin === 'title' ? '<|TITLE|>' : (item.toolCalls.length ? '<|TOOL|>' : '<|ANS|>');
        const target = item.toolCalls.length
          ? JSON.stringify({ tool: item.toolCalls[0].name, keys: Object.keys(item.toolCalls[0].args || {}).slice(0, 3) })
          : item.answer.slice(0, 140);
        const ids = [...this.tokenizer.encode(`${tag}U:${item.prompt}\nA: ${target}`, 125), REFLEX_STOP_TOKEN];
        await this.binary.call('ingest_receipt', {
          tokens: ids,
          train_steps: this.config.shadowTrainSteps,
          lr: this.config.shadowLr,
        }).catch(() => {});
        this.metrics.shadowLearned++;
      }
    } finally {
      this.shadowDraining = false;
    }
  }

  /**
   * Cold-start bootstrap from a user's existing local SQLite executions.
   */
  async bootstrapFromHistory(userId, queryAll, { limit = 120 } = {}) {
    const engram = this.getEngram(userId);
    const maxRows = clamp(Number(limit) || 120, 10, 500);
    let importedSkills = 0;

    const rows = await queryAll(
      `SELECT ae.initial_prompt, ae.final_response, ate.tool_name, ate.input
       FROM agent_executions ae
       LEFT JOIN agent_tool_executions ate ON ate.execution_id = ae.id AND ate.status = 'completed'
       WHERE ae.user_id = ? AND ae.status = 'completed'
         AND ae.initial_prompt IS NOT NULL AND LENGTH(ae.initial_prompt) >= 6
       GROUP BY ae.id
       ORDER BY ae.start_time DESC LIMIT ?`,
      [userId, maxRows]
    );

    for (const row of rows || []) {
      const toolCalls = [];
      if (row.tool_name) {
        let args = {};
        try { args = typeof row.input === 'string' ? JSON.parse(row.input) : (row.input || {}); } catch { args = {}; }
        toolCalls.push({ name: row.tool_name, args });
      }
      const saved = engram.upsertSkill({
        origin: 'chat',
        prompt: row.initial_prompt,
        toolCalls,
        answer: row.final_response || '',
        source: 'history-bootstrap',
        persist: false,
      });
      if (saved) importedSkills++;
    }
    engram.save();
    return { importedSkills, engram: engram.stats() };
  }

  _cartridgeDir(userId) {
    const dir = path.join(this.dataDir, 'users', safeId(userId), 'cartridges');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  listCartridges(userId) {
    const dir = this._cartridgeDir(userId);
    return fs.readdirSync(dir)
      .filter((f) => f.endsWith('.cartridge.json'))
      .map((f) => {
        try {
          const m = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
          const loraPath = path.join(dir, `${m.name}.agrc`);
          const loraKb = fs.existsSync(loraPath) ? Number((fs.statSync(loraPath).size / 1024).toFixed(1)) : 0;
          return {
            name: m.name,
            description: m.description || '',
            createdAt: m.createdAt,
            skills: m.engramShard?.skills?.length || 0,
            facts: m.engramShard?.facts?.length || 0,
            loraKb,
          };
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  }

  async saveCartridge(userId, name, description = '') {
    const slug = safeId(name, 'snapshot');
    const dir = this._cartridgeDir(userId);
    const loraPath = path.join(dir, `${slug}.agrc`);
    if (this.binary.isAvailable()) {
      await this.binary.call('save_cartridge', { path: loraPath });
    }
    const engramShard = this.getEngram(userId).exportShard();
    const manifest = {
      version: 1,
      name: slug,
      description,
      createdAt: new Date().toISOString(),
      engramShard,
    };
    fs.writeFileSync(path.join(dir, `${slug}.cartridge.json`), JSON.stringify(manifest, null, 2), 'utf8');
    const loraKb = fs.existsSync(loraPath) ? Number((fs.statSync(loraPath).size / 1024).toFixed(1)) : 0;
    return { ok: true, name: slug, loraKb, skills: engramShard.skills.length, facts: engramShard.facts.length };
  }

  async loadCartridge(userId, name) {
    const slug = safeId(name, 'snapshot');
    const dir = this._cartridgeDir(userId);
    const manifestPath = path.join(dir, `${slug}.cartridge.json`);
    if (!fs.existsSync(manifestPath)) throw new Error(`Cartridge "${slug}" not found`);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const loraPath = path.join(dir, `${slug}.agrc`);
    let loraLoad = null;
    if (this.binary.isAvailable() && fs.existsSync(loraPath)) {
      loraLoad = await this.binary.call('load_cartridge', { path: loraPath });
    }
    this.getEngram(userId).importShard(manifest.engramShard || { skills: [], facts: [] }, { replace: true });
    return {
      ok: true,
      name: slug,
      loadMs: loraLoad?.load_ms ?? 0,
      canaryNll: loraLoad?.canary_nll ?? null,
      skills: this.getEngram(userId).skills.size,
    };
  }

  async bench() {
    if (!this.binary.isAvailable()) return { ok: false, error: 'native_binary_unavailable' };
    return this.binary.call('bench');
  }

  async canaryCheck({ allowRollback = true } = {}) {
    if (!this.binary.isAvailable()) return { ok: false, error: 'native_binary_unavailable' };
    return this.binary.call('canary_check', { allow_rollback: allowRollback ? 1 : 0 });
  }

  async getStatus(userId = 'default') {
    const binaryStatus = this.binary.isAvailable()
      ? await this.binary.call('status').catch(() => null)
      : null;
    return {
      ok: true,
      config: { ...this.config },
      runtime: binaryStatus || { backend: 'engram-only', ram_mb: 0, vram_mb: 0, base_loaded: false },
      engram: this.getEngram(userId).stats(),
      metrics: { ...this.metrics, shadowQueueDepth: this.shadowQueue.length },
      cartridges: this.listCartridges(userId),
    };
  }

  async stop() {
    await this.binary.stop();
  }
}

let sharedInstance = null;

export function getReflexService() {
  if (!sharedInstance) sharedInstance = new ReflexService();
  return sharedInstance;
}

export default { ReflexService, getReflexService };
