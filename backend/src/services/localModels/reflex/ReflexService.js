import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ReflexTokenizer, REFLEX_STOP_TOKEN } from './ReflexTokenizer.js';
import { ReflexEngram } from './ReflexEngram.js';
import { ReflexBinary, resolveDefaultBinaryPath, resolveDefaultAssetPath } from './ReflexBinary.js';
import { scrubReflexText, containsSensitiveText } from './ReflexScrubber.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MIN_PROMPT_CHARS = 4;
const MAX_CHAT_PROMPT_CHARS = 400;
const MAX_ANSWER_CHARS = 2000;
const SAMPLE_CHARS = 160;
const CONFIG_FILE = 'config.json';
const CHAT_ORIGIN = 'chat';

// Side calls whose answer depends on nothing but the messages sent.
const MEMOIZED_ORIGINS = new Set(['title', 'suggestion']);

const BOOLEAN_KEYS = ['enabled', 'enableLowStake', 'enableChatFastPath', 'enableShadowLearning'];
// [min, max, wholeNumber]
const NUMBER_RANGES = {
  minSightings: [2, 20, true],
  minSpanHours: [0, 720, false],
  maxAgeDays: [1, 90, false],
};

function clamp(value, low, high) {
  return Math.max(low, Math.min(high, value));
}

function defaultReflexDir() {
  if (process.env.AGNT_REFLEX_DIR) return process.env.AGNT_REFLEX_DIR;
  const appData = process.env.APPDATA || path.join(os.homedir(), '.agnt');
  return path.join(appData, 'AGNT', 'local-models', 'reflex');
}

function safeId(value, fallback = 'default') {
  return String(value || fallback).replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 64) || fallback;
}

function messageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part) => (typeof part === 'string' ? part : part?.text || '')).join(' ');
  return '';
}

/** The whole request, so two side calls match only when every message does. */
function wholeRequestText(messages) {
  return JSON.stringify(messages.map((message) => [message?.role || '', messageText(message)]));
}

function applyConfigPatch(config, patch) {
  if (!patch || typeof patch !== 'object') return config;
  for (const key of BOOLEAN_KEYS) {
    if (typeof patch[key] === 'boolean') config[key] = patch[key];
  }
  for (const [key, [low, high, wholeNumber]] of Object.entries(NUMBER_RANGES)) {
    const value = patch[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    config[key] = clamp(wholeNumber ? Math.round(value) : value, low, high);
  }
  return config;
}

function readStoredConfig(dataDir) {
  const file = path.join(dataDir, CONFIG_FILE);
  if (!fs.existsSync(file)) return {};
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    console.warn(`[Reflex] Ignoring unreadable ${CONFIG_FILE} (${error.message}); using defaults.`);
    return {};
  }
}

/**
 * Remembers answers the user's models have already given and repeats one only
 * when the request is exactly the same and the answer has proved stable.
 */
export class ReflexService {
  constructor(options = {}) {
    this.dataDir = options.dataDir || defaultReflexDir();
    this.config = {
      enabled: true,
      enableLowStake: true,
      enableChatFastPath: true,
      enableShadowLearning: true,
      minSightings: 3,
      minSpanHours: 20,
      maxAgeDays: 7,
    };
    applyConfigPatch(this.config, readStoredConfig(this.dataDir));
    applyConfigPatch(this.config, options);

    const tokenizerPath = options.tokenizerPath || resolveDefaultAssetPath('reflex_tokenizer.json', this.dataDir);
    const baseModelPath = options.baseModelPath || resolveDefaultAssetPath('agnt-reflex-base.agrf', this.dataDir);
    const exePath = options.exePath !== undefined ? options.exePath : resolveDefaultBinaryPath(this.dataDir);

    this.tokenizer = new ReflexTokenizer(tokenizerPath);
    const canaryTokens = [...this.tokenizer.encode('<|ROUTE|>U:Check git status in repo\nA: LOCAL', 64), REFLEX_STOP_TOKEN];
    this.binary = options.binary || new ReflexBinary({
      exePath,
      baseModelPath,
      threads: options.threads || Math.min(4, Math.max(1, os.cpus().length)),
      canaryTokens,
    });

    this.engrams = new Map();
    this.metrics = {
      lowStakeHits: 0,
      lowStakeMisses: 0,
      chatFastPathHits: 0,
      chatFastPathMisses: 0,
      turnsObserved: 0,
      turnsNotKept: 0,
    };
  }

  getEngram(userId = 'default') {
    const key = safeId(userId);
    let engram = this.engrams.get(key);
    if (!engram) {
      engram = new ReflexEngram(path.join(this.dataDir, 'users', key, 'engram.json'));
      this.engrams.set(key, engram);
    }
    return engram;
  }

  updateConfig(patch = {}) {
    applyConfigPatch(this.config, patch);
    fs.mkdirSync(this.dataDir, { recursive: true });
    const file = path.join(this.dataDir, CONFIG_FILE);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(this.config, null, 2), 'utf8');
    fs.renameSync(`${file}.tmp`, file);
    return { ...this.config };
  }

  /** Whether a remembered chat answer has enough evidence behind it to repeat. */
  isServable(skill, now = Date.now()) {
    if (!skill || !skill.answer) return false;
    const { minSightings, minSpanHours, maxAgeDays } = this.config;
    return skill.sightings >= minSightings
      && skill.lastSeenAt - skill.firstSeenAt >= minSpanHours * HOUR_MS
      && now - skill.lastSeenAt <= maxAgeDays * DAY_MS;
  }

  /**
   * Looks for a remembered answer to a chat message. Only a message that
   * opens a conversation can match, because a reply depends on what came before.
   */
  tryChatFastPath({ userId = 'default', prompt, standalone = false, now = Date.now() } = {}) {
    if (!this.config.enabled || !this.config.enableChatFastPath || !standalone) return null;
    const text = String(prompt ?? '');
    if (text.trim().length < MIN_PROMPT_CHARS || text.length > MAX_CHAT_PROMPT_CHARS) return null;

    const skill = this.getEngram(userId).getSkill(CHAT_ORIGIN, text);
    if (!this.isServable(skill, now)) {
      this.metrics.chatFastPathMisses++;
      return null;
    }
    this.metrics.chatFastPathHits++;
    return { matched: true, skillId: skill.id, answer: skill.answer, sightings: skill.sightings, verifiedAt: skill.lastSeenAt };
  }

  /**
   * Records what a model answered to a chat message. Anything that could make
   * the answer differ next time (tools, earlier messages, redacted or very
   * long text) drops what was remembered for that message instead.
   */
  recordChatTurn({ userId = 'default', prompt, answer = '', toolCallCount = 0, standalone = false, now = Date.now() } = {}) {
    if (!this.config.enabled || !this.config.enableShadowLearning || !standalone) return false;
    const text = String(prompt ?? '');
    if (text.trim().length < MIN_PROMPT_CHARS || text.length > MAX_CHAT_PROMPT_CHARS) return false;

    const reply = String(answer ?? '');
    const repeatable = toolCallCount === 0
      && reply.trim().length > 0
      && reply.length <= MAX_ANSWER_CHARS
      && !containsSensitiveText(text)
      && !containsSensitiveText(reply);

    const engram = this.getEngram(userId);
    if (!repeatable) {
      engram.forgetSkill(CHAT_ORIGIN, text);
      this.metrics.turnsNotKept++;
      return false;
    }
    engram.observeSkill({ origin: CHAT_ORIGIN, text, answer: reply, sample: scrubReflexText(text, SAMPLE_CHARS), now });
    this.metrics.turnsObserved++;
    return true;
  }

  forgetChatSkill(userId, prompt) {
    return this.getEngram(userId).forgetSkill(CHAT_ORIGIN, String(prompt ?? ''));
  }

  /**
   * Returns the answer a model already gave to this exact side call, or null.
   * The caller's validator has the last word.
   */
  tryLowStake({ userId = 'default', origin, messages, validate } = {}) {
    if (!this.config.enabled || !this.config.enableLowStake) return null;
    if (!MEMOIZED_ORIGINS.has(origin) || !Array.isArray(messages) || messages.length === 0) return null;

    const engram = this.getEngram(userId);
    const skill = engram.getSkill(`side:${origin}`, wholeRequestText(messages));
    if (!skill) {
      this.metrics.lowStakeMisses++;
      return null;
    }
    if (typeof validate === 'function' && validate(skill.answer) !== true) {
      engram.forgetSkillById(skill.id);
      this.metrics.lowStakeMisses++;
      return null;
    }
    this.metrics.lowStakeHits++;
    return { text: skill.answer, source: 'reflex-memory' };
  }

  /** Records the answer a model gave to a side call, keyed by the whole request. */
  recordLowStake({ userId = 'default', origin, messages, answer = '', now = Date.now() } = {}) {
    if (!this.config.enabled || !this.config.enableShadowLearning) return false;
    if (!MEMOIZED_ORIGINS.has(origin) || !Array.isArray(messages) || messages.length === 0) return false;

    const reply = String(answer ?? '');
    const engram = this.getEngram(userId);
    const requestText = wholeRequestText(messages);
    if (!reply.trim() || reply.length > MAX_ANSWER_CHARS || containsSensitiveText(reply)) {
      engram.forgetSkill(`side:${origin}`, requestText);
      return false;
    }
    engram.observeSkill({ origin: `side:${origin}`, text: requestText, answer: reply, now });
    return true;
  }

  listSkills(userId = 'default', now = Date.now()) {
    return this.getEngram(userId).listSkills().map((skill) => ({
      id: skill.id,
      origin: skill.origin,
      sample: skill.sample,
      answerPreview: skill.answer.slice(0, SAMPLE_CHARS),
      sightings: skill.sightings,
      firstSeenAt: skill.firstSeenAt,
      lastSeenAt: skill.lastSeenAt,
      servable: skill.origin === CHAT_ORIGIN ? this.isServable(skill, now) : true,
    }));
  }

  forgetSkillById(userId, skillId) {
    return this.getEngram(userId).forgetSkillById(String(skillId || ''));
  }

  _cartridgeDir(userId) {
    const dir = path.join(this.dataDir, 'users', safeId(userId), 'cartridges');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  listCartridges(userId) {
    const dir = this._cartridgeDir(userId);
    return fs.readdirSync(dir)
      .filter((fileName) => fileName.endsWith('.cartridge.json'))
      .map((fileName) => {
        try {
          const manifest = JSON.parse(fs.readFileSync(path.join(dir, fileName), 'utf8'));
          const loraPath = path.join(dir, `${manifest.name}.agrc`);
          return {
            name: manifest.name,
            description: manifest.description || '',
            createdAt: manifest.createdAt,
            skills: manifest.engramShard?.skills?.length || 0,
            loraKb: fs.existsSync(loraPath) ? Number((fs.statSync(loraPath).size / 1024).toFixed(1)) : 0,
          };
        } catch (error) {
          console.warn(`[Reflex] Skipping unreadable cartridge ${fileName}: ${error.message}`);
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
    const manifest = { version: 2, name: slug, description, createdAt: new Date().toISOString(), engramShard };
    fs.writeFileSync(path.join(dir, `${slug}.cartridge.json`), JSON.stringify(manifest, null, 2), 'utf8');
    const loraKb = fs.existsSync(loraPath) ? Number((fs.statSync(loraPath).size / 1024).toFixed(1)) : 0;
    return { ok: true, name: slug, loraKb, skills: engramShard.skills.length };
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
    const engram = this.getEngram(userId);
    engram.importShard(manifest.engramShard, { replace: true });
    return {
      ok: true,
      name: slug,
      loadMs: loraLoad?.load_ms ?? 0,
      canaryNll: loraLoad?.canary_nll ?? null,
      skills: engram.stats().skills,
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
    let runtime = { backend: 'memory-only', ram_mb: 0, vram_mb: 0, base_loaded: false };
    if (this.binary.isAvailable()) {
      try {
        runtime = (await this.binary.call('status')) || runtime;
      } catch (error) {
        runtime = { ...runtime, error: error.message };
      }
    }
    const skills = this.listSkills(userId);
    return {
      ok: true,
      config: { ...this.config },
      runtime,
      engram: {
        ...this.getEngram(userId).stats(),
        servableChatSkills: skills.filter((skill) => skill.origin === CHAT_ORIGIN && skill.servable).length,
      },
      metrics: { ...this.metrics },
      cartridges: this.listCartridges(userId),
    };
  }

  async stop() {
    await this.binary.stop();
  }
}

let sharedInstance = null;

export function getReflexService() {
  // Under test the shared instance points at the real data folder, so it stays off.
  if (!sharedInstance) sharedInstance = new ReflexService(process.env.VITEST ? { enabled: false } : {});
  return sharedInstance;
}

export default { ReflexService, getReflexService };
