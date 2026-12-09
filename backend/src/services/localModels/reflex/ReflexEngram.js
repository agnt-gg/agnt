import fs from 'node:fs';
import path from 'node:path';
import { scrubReflexText, scrubToolCalls } from './ReflexScrubber.js';

const STOPWORDS = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'to', 'of', 'in', 'on', 'for',
  'with', 'and', 'or', 'it', 'this', 'that', 'me', 'my', 'you', 'please', 'can',
  'do', 'run', 'check', 'show', 'get', 'tell', 'what', 'how', 'be', 'at', 'by',
]);

const MAX_SKILLS = 2000;
const MAX_FACTS = 5000;

function fnv1a(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

export function normalizeEngramText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9_./:-]+/g, ' ')
    .trim();
}

export function extractEngramShingles(text) {
  const norm = normalizeEngramText(text);
  const raw = norm.split(/\s+/).filter(Boolean);
  const filtered = raw.filter((t) => t.length > 1 && !STOPWORDS.has(t));
  const tokens = filtered.length > 0 ? filtered : raw;
  const hashes = new Set();
  for (let i = 0; i < tokens.length; i++) {
    hashes.add(fnv1a('1:' + tokens[i]));
    if (i + 1 < tokens.length) hashes.add(fnv1a('2:' + tokens[i] + '_' + tokens[i + 1]));
    if (i + 2 < tokens.length) hashes.add(fnv1a('3:' + tokens[i] + '_' + tokens[i + 1] + '_' + tokens[i + 2]));
  }
  return { norm, hashes };
}

function similarity(a, b) {
  if (!a || !b || a.size === 0 || b.size === 0) return 0;
  let overlap = 0;
  for (const h of a) if (b.has(h)) overlap++;
  const union = a.size + b.size - overlap;
  const jaccard = union > 0 ? overlap / union : 0;
  const coverage = overlap / Math.min(a.size, b.size);
  return Math.min(1.0, 0.60 * jaccard + 0.40 * coverage);
}

/**
 * Host-RAM associative memory (skills + workspace facts) backed by hashed n-grams.
 * Bounded capacity with O(1) bucket lookup and zero GPU VRAM footprint.
 */
export class ReflexEngram {
  constructor(persistPath = null) {
    this.persistPath = persistPath;
    this.skills = new Map();
    this.facts = new Map();
    this.skillIndex = new Map();
    this.factIndex = new Map();
    this.lookups = 0;
    this.lastLookupUs = 0;
    if (persistPath) this.load();
  }

  _addBuckets(indexMap, id, hashes) {
    for (const h of hashes) {
      let bucket = indexMap.get(h);
      if (!bucket) {
        bucket = new Set();
        indexMap.set(h, bucket);
      }
      bucket.add(id);
    }
  }

  _prepareSkill(sk) {
    const p1 = extractEngramShingles(sk.pattern || sk.promptSample);
    const p2 = extractEngramShingles(sk.promptSample || sk.pattern);
    sk._patNorm = p1.norm;
    sk._promptNorm = p2.norm;
    sk._patHashes = p1.hashes;
    sk._promptHashes = p2.hashes;
    sk._hashes = new Set([...p1.hashes, ...p2.hashes]);
    return sk;
  }

  _rebuildIndexes() {
    this.skillIndex.clear();
    this.factIndex.clear();
    for (const [id, sk] of this.skills) {
      this._prepareSkill(sk);
      this._addBuckets(this.skillIndex, id, sk._hashes);
    }
    for (const [key, fc] of this.facts) {
      const { hashes } = extractEngramShingles(`${key} ${fc.value} ${fc.tags || ''}`);
      fc._hashes = hashes;
      this._addBuckets(this.factIndex, key, hashes);
    }
  }

  _evictIfNeeded(map, maxSize) {
    if (map.size <= maxSize) return;
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) {
      map.delete(oldestKey);
      this._rebuildIndexes();
    }
  }

  load() {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) return;
    try {
      const data = JSON.parse(fs.readFileSync(this.persistPath, 'utf8'));
      this.skills.clear();
      this.facts.clear();
      for (const sk of (data.skills || []).slice(-MAX_SKILLS)) this.skills.set(sk.id, sk);
      for (const fc of (data.facts || []).slice(-MAX_FACTS)) this.facts.set(fc.key, fc);
      this._rebuildIndexes();
    } catch {
      // Ignore corrupt cache and start clean
    }
  }

  save() {
    if (!this.persistPath) return;
    fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
    fs.writeFileSync(this.persistPath, JSON.stringify(this.exportShard()), 'utf8');
  }

  upsertSkill({ origin = 'chat', prompt, pattern, toolCalls = [], answer = '', source = 'frontier', persist = true }) {
    const cleanPrompt = scrubReflexText(prompt, 240);
    const cleanPattern = normalizeEngramText(pattern || cleanPrompt);
    if (!cleanPattern) return null;
    const id = `${origin}:${fnv1a(cleanPattern).toString(16)}`;
    const prev = this.skills.get(id);
    const rec = {
      id,
      origin,
      pattern: cleanPattern,
      promptSample: cleanPrompt,
      toolCalls: scrubToolCalls(toolCalls),
      answer: scrubReflexText(answer, 1200),
      source,
      verifiedCount: (prev?.verifiedCount || 0) + 1,
      updatedAt: new Date().toISOString(),
    };
    this._prepareSkill(rec);
    this.skills.delete(id);
    this.skills.set(id, rec);
    this._addBuckets(this.skillIndex, id, rec._hashes);
    this._evictIfNeeded(this.skills, MAX_SKILLS);
    if (persist) this.save();
    return rec;
  }

  upsertFact(key, value, tags = '', { persist = false } = {}) {
    const k = scrubReflexText(key, 120);
    if (!k) return null;
    const rec = {
      key: k,
      value: scrubReflexText(value, 500),
      tags: scrubReflexText(tags, 80),
      updatedAt: new Date().toISOString(),
    };
    const { hashes } = extractEngramShingles(`${k} ${rec.value} ${rec.tags}`);
    rec._hashes = hashes;
    this.facts.delete(k);
    this.facts.set(k, rec);
    this._addBuckets(this.factIndex, k, hashes);
    this._evictIfNeeded(this.facts, MAX_FACTS);
    if (persist) this.save();
    return rec;
  }

  lookup(query, { origin = null, topFacts = 5 } = {}) {
    const t0 = process.hrtime.bigint();
    const { norm, hashes } = extractEngramShingles(query);

    const candidateSkills = new Set();
    for (const h of hashes) {
      const bucket = this.skillIndex.get(h);
      if (!bucket) continue;
      for (const id of bucket) candidateSkills.add(id);
    }

    let bestSkill = null;
    let bestScore = 0;
    for (const id of candidateSkills) {
      const sk = this.skills.get(id);
      if (!sk || (origin && sk.origin !== origin)) continue;
      if (sk._patNorm === norm || sk._promptNorm === norm) {
        bestSkill = sk;
        bestScore = 1.0;
        break;
      }
      const sc = Math.max(similarity(hashes, sk._patHashes), similarity(hashes, sk._promptHashes));
      if (sc > bestScore) {
        bestScore = sc;
        bestSkill = sk;
      }
    }

    const factCounts = new Map();
    for (const h of hashes) {
      const bucket = this.factIndex.get(h);
      if (!bucket) continue;
      for (const key of bucket) factCounts.set(key, (factCounts.get(key) || 0) + 1);
    }

    const facts = [];
    for (const [key, overlap] of factCounts) {
      const fc = this.facts.get(key);
      if (!fc || !fc._hashes) continue;
      const score = overlap / Math.max(1, Math.min(hashes.size, fc._hashes.size));
      facts.push({ key: fc.key, value: fc.value, tags: fc.tags, score });
    }
    facts.sort((a, b) => b.score - a.score);

    const elapsedUs = Number(process.hrtime.bigint() - t0) / 1000;
    this.lookups++;
    this.lastLookupUs = elapsedUs;

    return {
      hitScore: Number(bestScore.toFixed(4)),
      bestSkill: bestSkill ? {
        id: bestSkill.id,
        origin: bestSkill.origin,
        pattern: bestSkill.pattern,
        promptSample: bestSkill.promptSample,
        toolCalls: bestSkill.toolCalls,
        answer: bestSkill.answer,
        source: bestSkill.source,
        verifiedCount: bestSkill.verifiedCount,
      } : null,
      facts: facts.slice(0, topFacts),
      lookupUs: Number(elapsedUs.toFixed(1)),
    };
  }

  indexDirectory(rootDir, { maxFiles = 150 } = {}) {
    const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'bin', '__pycache__', '.worktrees']);
    const EXTS = new Set(['.js', '.mjs', '.ts', '.tsx', '.py', '.cu', '.cuh', '.h', '.c', '.cpp', '.rs', '.go', '.md', '.json']);
    let filesIndexed = 0;
    let symbolsIndexed = 0;

    const walk = (dir) => {
      if (filesIndexed >= maxFiles) return;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (filesIndexed >= maxFiles) break;
        if (SKIP.has(e.name)) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          walk(full);
        } else if (e.isFile() && EXTS.has(path.extname(e.name).toLowerCase())) {
          const rel = path.relative(rootDir, full).replace(/\\/g, '/');
          let syms = [];
          try {
            if (fs.statSync(full).size <= 96 * 1024) {
              const txt = fs.readFileSync(full, 'utf8');
              const m = txt.match(/(?:export\s+(?:async\s+)?(?:function|class|const)\s+[A-Za-z0-9_]+|def\s+[A-Za-z0-9_]+)/g);
              if (m) syms = m.slice(0, 6);
            }
          } catch { /* skip */ }
          this.upsertFact(`file:${rel}`, syms.length ? syms.join(', ') : rel, path.basename(rootDir));
          filesIndexed++;
          symbolsIndexed += syms.length;
        }
      }
    };

    walk(rootDir);
    this.save();
    return { filesIndexed, symbolsIndexed, totalFacts: this.facts.size };
  }

  exportShard() {
    const strip = (obj) => {
      const out = {};
      for (const [k, v] of Object.entries(obj)) if (!k.startsWith('_')) out[k] = v;
      return out;
    };
    return {
      skills: Array.from(this.skills.values()).map(strip),
      facts: Array.from(this.facts.values()).map(strip),
    };
  }

  importShard(shard, { replace = true } = {}) {
    if (replace) {
      this.skills.clear();
      this.facts.clear();
    }
    for (const sk of (shard?.skills || []).slice(-MAX_SKILLS)) this.skills.set(sk.id, sk);
    for (const fc of (shard?.facts || []).slice(-MAX_FACTS)) this.facts.set(fc.key, fc);
    this._rebuildIndexes();
    this.save();
  }

  stats() {
    return {
      skills: this.skills.size,
      facts: this.facts.size,
      indexBuckets: this.skillIndex.size + this.factIndex.size,
      vramBytes: 0,
      lookups: this.lookups,
      lastLookupUs: Number(this.lastLookupUs.toFixed(1)),
    };
  }
}
