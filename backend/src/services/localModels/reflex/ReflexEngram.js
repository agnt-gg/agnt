import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const STORE_VERSION = 2;
const MAX_SKILLS = 2000;

/** Canonical form used to decide whether two texts are the same request. */
export function normalizeExactText(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

function digest(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 32);
}

export function reflexSkillId(origin, text) {
  return `${origin}:${digest(normalizeExactText(text))}`;
}

function isStoredSkill(record) {
  return Boolean(record)
    && typeof record.id === 'string'
    && typeof record.origin === 'string'
    && typeof record.answer === 'string'
    && typeof record.answerHash === 'string'
    && Number.isInteger(record.sightings) && record.sightings >= 1
    && Number.isFinite(record.firstSeenAt)
    && Number.isFinite(record.lastSeenAt);
}

/**
 * Bounded store of observed request/answer pairs, keyed by the exact request.
 * A record counts how many consecutive times the same request produced the
 * same answer; any different answer starts the count again.
 */
export class ReflexEngram {
  constructor(persistPath = null) {
    this.persistPath = persistPath;
    this.skills = new Map();
    this.lookups = 0;
    if (persistPath) this.load();
  }

  load() {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) return;
    let data;
    try {
      data = JSON.parse(fs.readFileSync(this.persistPath, 'utf8'));
    } catch (error) {
      const asidePath = `${this.persistPath}.unreadable-${Date.now()}`;
      let kept = `left in place at ${this.persistPath}`;
      try {
        fs.renameSync(this.persistPath, asidePath);
        kept = `moved to ${asidePath}`;
      } catch (renameError) {
        kept += ` (could not move it aside: ${renameError.message})`;
      }
      console.warn(`[Reflex] Could not read the skill store (${error.message}); starting empty. The original was ${kept}.`);
      return;
    }
    this.importShard(data, { replace: true, persist: false });
  }

  save() {
    if (!this.persistPath) return;
    fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
    const tempPath = `${this.persistPath}.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify(this.exportShard()), 'utf8');
    fs.renameSync(tempPath, this.persistPath);
  }

  getSkill(origin, text) {
    this.lookups++;
    return this.skills.get(reflexSkillId(origin, text)) || null;
  }

  /** Records one more observation of `text` being answered with `answer`. */
  observeSkill({ origin, text, answer, sample = '', now = Date.now(), persist = true }) {
    const id = reflexSkillId(origin, text);
    const answerHash = digest(normalizeExactText(answer));
    const previous = this.skills.get(id);
    const sameAnswer = Boolean(previous) && previous.answerHash === answerHash;
    const record = {
      id,
      origin,
      sample,
      answer: String(answer),
      answerHash,
      sightings: sameAnswer ? previous.sightings + 1 : 1,
      firstSeenAt: sameAnswer ? previous.firstSeenAt : now,
      lastSeenAt: now,
    };
    this.skills.delete(id);
    this.skills.set(id, record);
    while (this.skills.size > MAX_SKILLS) {
      this.skills.delete(this.skills.keys().next().value);
    }
    if (persist) this.save();
    return record;
  }

  forgetSkill(origin, text, options) {
    return this.forgetSkillById(reflexSkillId(origin, text), options);
  }

  forgetSkillById(id, { persist = true } = {}) {
    const existed = this.skills.delete(id);
    if (existed && persist) this.save();
    return existed;
  }

  listSkills() {
    return Array.from(this.skills.values(), (record) => ({ ...record }));
  }

  exportShard() {
    return { version: STORE_VERSION, skills: this.listSkills() };
  }

  importShard(shard, { replace = true, persist = true } = {}) {
    if (replace) this.skills.clear();
    const incoming = shard?.version === STORE_VERSION && Array.isArray(shard.skills) ? shard.skills : [];
    for (const record of incoming.filter(isStoredSkill).slice(-MAX_SKILLS)) {
      this.skills.set(record.id, { ...record });
    }
    if (persist) this.save();
  }

  stats() {
    return { skills: this.skills.size, lookups: this.lookups };
  }
}
