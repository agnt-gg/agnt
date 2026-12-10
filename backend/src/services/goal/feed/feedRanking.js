/**
 * Relevance scoring for the goal board: how much a post has to do with a task.
 *
 * Lexical on purpose. It runs on every post for every reader, between tool
 * rounds, so it has to cost microseconds and need no model. The tokenizer is
 * the one agent memories already use (memorySimilarity.js); what is added here
 * is identifier splitting and a crude stem, because a task says "configure"
 * where a post says "configuration" and `TaskOrchestrator` where a post says
 * "the task orchestrator".
 *
 * Pure functions, no I/O.
 *
 * What this score can carry: inside one goal nearly every post is on topic, and
 * measured against stored goals it ranks a task's declared dependencies barely
 * above chance. It orders and trims; it must not be the only thing standing
 * between a task and something it needs (see TaskFeed.js).
 */

import { contentTokens } from '../../../utils/shared/memorySimilarity.js';

/** Stems are cut to this many letters, so long inflections of one word meet. */
const STEM_LENGTH = 6;
const SUFFIXES = ['ations', 'ation', 'ings', 'ing', 'ies', 'ed', 'es', 's'];
const MIN_STEM_AFTER_SUFFIX = 4;

/** Two texts need at least this many distinct words in common to be related at all. */
export const MIN_SHARED_TOKENS = 2;

function stem(word) {
  let base = word;
  for (const suffix of SUFFIXES) {
    if (base.endsWith(suffix) && base.length - suffix.length >= MIN_STEM_AFTER_SUFFIX) {
      base = base.slice(0, -suffix.length);
      break;
    }
  }
  return base.length > STEM_LENGTH ? base.slice(0, STEM_LENGTH) : base;
}

/** The comparable words of a text, as a set of stems. */
export function feedTokens(text) {
  const spaced = String(text ?? '').replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  const stems = new Set();
  for (const word of contentTokens(spaced)) stems.add(stem(word));
  return stems;
}

/**
 * Weights for a board: a word most posts use says little about any one of
 * them. Returns a function from token to weight (always positive, so a board
 * with a single post still scores).
 * @param {Iterable<Set<string>>} postTokenSets
 */
export function createWeights(postTokenSets) {
  const documentFrequency = new Map();
  let total = 0;
  for (const tokens of postTokenSets) {
    total++;
    for (const token of tokens) documentFrequency.set(token, (documentFrequency.get(token) || 0) + 1);
  }
  return (token) => {
    const seenIn = documentFrequency.get(token) || 0;
    return Math.log(1 + (total - seenIn + 0.5) / (seenIn + 0.5));
  };
}

function weightOfAll(tokens, weightOf) {
  let sum = 0;
  for (const token of tokens) sum += weightOf(token);
  return sum;
}

/**
 * How related two token sets are, 0 to 1: the weight of the words they share
 * over the weight of the lighter side. Measured against the lighter side so a
 * two-line note and a three-page result are both judged by how much of the
 * SHORTER text is about the other one.
 */
export function relevance(profileTokens, postTokens, weightOf) {
  if (!profileTokens?.size || !postTokens?.size) return 0;
  const [small, large] = profileTokens.size <= postTokens.size ? [profileTokens, postTokens] : [postTokens, profileTokens];
  let sharedCount = 0;
  let sharedWeight = 0;
  for (const token of small) {
    if (!large.has(token)) continue;
    sharedCount++;
    sharedWeight += weightOf(token);
  }
  if (sharedCount < MIN_SHARED_TOKENS) return 0;
  const lighter = Math.min(weightOfAll(profileTokens, weightOf), weightOfAll(postTokens, weightOf));
  return lighter > 0 ? sharedWeight / lighter : 0;
}

/**
 * How much of a search query a post answers, 0 to 1: the weight of the query
 * words the post contains over the weight of the whole query. For an explicit
 * search, where one matching word is already an answer.
 */
export function coverage(queryTokens, postTokens, weightOf) {
  if (!queryTokens?.size || !postTokens?.size) return 0;
  let sharedWeight = 0;
  for (const token of queryTokens) if (postTokens.has(token)) sharedWeight += weightOf(token);
  const whole = weightOfAll(queryTokens, weightOf);
  return whole > 0 ? sharedWeight / whole : 0;
}

const PASSAGE_CHARS = 600;
const GAP_MARK = '[…]';

function splitPassages(text) {
  const passages = [];
  for (const paragraph of text.split(/\n\s*\n/)) {
    let rest = paragraph.trim();
    while (rest.length > PASSAGE_CHARS) {
      const lineBreak = rest.lastIndexOf('\n', PASSAGE_CHARS);
      const cut = lineBreak > PASSAGE_CHARS / 3 ? lineBreak : PASSAGE_CHARS;
      passages.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) passages.push(rest);
  }
  return passages;
}

/**
 * Cut a long text down to `budget` characters by keeping the passages that
 * have most to do with the reader, in their original order. The opening
 * passage is always kept: it is where a result says what it is.
 */
export function selectPassages(text, profileTokens, weightOf, budget) {
  const full = String(text ?? '');
  if (full.length <= budget) return full;
  const passages = splitPassages(full);
  if (passages.length === 0) return '';

  const ranked = passages
    .map((passage, index) => ({ index, passage, score: index === 0 ? Infinity : relevance(profileTokens, feedTokens(passage), weightOf) }))
    .sort((a, b) => b.score - a.score || a.index - b.index);

  // Every kept passage may be followed by a gap mark and a line break, and one
  // more gap mark can close the text: that room is counted up front.
  const gapRoom = GAP_MARK.length + 1;
  const kept = [];
  let used = gapRoom;
  for (const candidate of ranked) {
    const cost = candidate.passage.length + gapRoom + 1;
    if (used + cost <= budget) {
      kept.push(candidate);
      used += cost;
    } else if (kept.length === 0) {
      kept.push({ ...candidate, passage: candidate.passage.slice(0, Math.max(0, budget - used - gapRoom - 1)) });
      break;
    }
  }
  kept.sort((a, b) => a.index - b.index);

  const parts = [];
  let previousIndex = -1;
  for (const { index, passage } of kept) {
    if (index !== previousIndex + 1) parts.push(GAP_MARK);
    parts.push(passage);
    previousIndex = index;
  }
  if (previousIndex !== passages.length - 1) parts.push(GAP_MARK);
  return parts.join('\n');
}
