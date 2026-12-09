import fs from 'node:fs';

export const REFLEX_STOP_TOKEN = 0;

/**
 * Byte-level BPE tokenizer for the local reflex pre-model.
 * Loads a 4,096-token BPE file when available and falls back to UTF-8 byte IDs.
 */
export class ReflexTokenizer {
  constructor(tokenizerPath = null) {
    this.vocabSize = 256;
    this.tokenBuffers = Array.from({ length: 256 }, (_, i) => Buffer.from([i]));
    this.mergeMap = new Map();
    this.hasBpe = false;

    if (tokenizerPath && fs.existsSync(tokenizerPath)) {
      this.loadFile(tokenizerPath);
    }
  }

  loadFile(tokenizerPath) {
    const raw = JSON.parse(fs.readFileSync(tokenizerPath, 'utf8'));
    if (!Array.isArray(raw.tokens_hex) || !Array.isArray(raw.merges)) return false;
    this.vocabSize = Number(raw.vocab_size) || raw.tokens_hex.length;
    this.tokenBuffers = raw.tokens_hex.map((hex) => Buffer.from(hex, 'hex'));
    this.mergeMap.clear();
    for (let rank = 0; rank < raw.merges.length; rank++) {
      const [a, b, merged] = raw.merges[rank];
      this.mergeMap.set((a << 12) | b, { rank, merged });
    }
    this.hasBpe = true;
    return true;
  }

  encode(text, maxTokens = 126) {
    if (!text) return [];
    const bytes = Buffer.from(String(text), 'utf8');
    let ids = new Array(bytes.length);
    for (let i = 0; i < bytes.length; i++) ids[i] = bytes[i];

    if (this.hasBpe) {
      while (ids.length > 1) {
        let bestRank = Infinity;
        let bestPos = -1;
        let bestMerged = -1;
        for (let i = 0; i < ids.length - 1; i++) {
          const hit = this.mergeMap.get((ids[i] << 12) | ids[i + 1]);
          if (hit && hit.rank < bestRank) {
            bestRank = hit.rank;
            bestPos = i;
            bestMerged = hit.merged;
          }
        }
        if (bestPos < 0) break;
        const next = [];
        for (let i = 0; i < ids.length; i++) {
          if (i < ids.length - 1 && ids[i] === ids[bestPos] && ids[i + 1] === ids[bestPos + 1]) {
            next.push(bestMerged);
            i++;
          } else {
            next.push(ids[i]);
          }
        }
        ids = next;
      }
    }

    return maxTokens > 0 && ids.length > maxTokens ? ids.slice(0, maxTokens) : ids;
  }

  decode(ids) {
    if (!Array.isArray(ids) || ids.length === 0) return '';
    const bufs = [];
    for (const id of ids) {
      if (id === REFLEX_STOP_TOKEN) break;
      if (id >= 0 && id < this.tokenBuffers.length) {
        bufs.push(this.tokenBuffers[id]);
      }
    }
    return Buffer.concat(bufs).toString('utf8');
  }
}
