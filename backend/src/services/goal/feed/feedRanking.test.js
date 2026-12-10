import { describe, expect, it } from 'vitest';
import { feedTokens, createWeights, relevance, coverage, selectPassages, MIN_SHARED_TOKENS } from './feedRanking.js';

const weightsFor = (...texts) => createWeights(texts.map(feedTokens));
const even = () => 1;

describe('feedTokens', () => {
  it('reads inflections of one word as the same word', () => {
    const [configure, configuration, configured] = ['configure', 'configuration', 'configured'].map((word) => [...feedTokens(word)]);
    expect(configuration).toEqual(configure);
    expect(configured).toEqual(configure);
    expect([...feedTokens('tests')]).toEqual([...feedTokens('testing')]);
  });

  it('splits identifiers and paths into their words', () => {
    const fromCode = feedTokens('backend/src/services/goal/TaskOrchestrator.js');
    for (const word of feedTokens('the task orchestrator of the goal service')) expect(fromCode.has(word)).toBe(true);
  });

  it('keeps unrelated words apart', () => {
    const [authentication] = feedTokens('authentication');
    const [authorization] = feedTokens('authorization');
    expect(authentication).not.toBe(authorization);
  });

  it('returns nothing for empty or missing text', () => {
    expect(feedTokens('').size).toBe(0);
    expect(feedTokens(null).size).toBe(0);
  });
});

describe('createWeights', () => {
  it('weighs a word every post uses less than a word one post uses', () => {
    const weightOf = weightsFor('goal invoice parser', 'goal schedule timer', 'goal widget layout');
    const [goal] = feedTokens('goal');
    const [invoice] = feedTokens('invoice');
    expect(weightOf(goal)).toBeLessThan(weightOf(invoice));
    expect(weightOf(goal)).toBeGreaterThan(0);
  });
});

describe('relevance', () => {
  const task = feedTokens('Write the invoice export: render each invoice as a PDF with line items and totals');

  it('scores a post about the same thing above a post about something else', () => {
    const related = feedTokens('Invoice totals are computed in billing/totals.js; line items come from the orders table');
    const unrelated = feedTokens('The login screen now remembers the last workspace a person opened');
    const weightOf = createWeights([related, unrelated]);
    expect(relevance(task, related, weightOf)).toBeGreaterThan(relevance(task, unrelated, weightOf));
    expect(relevance(task, unrelated, weightOf)).toBe(0);
  });

  it(`needs ${MIN_SHARED_TOKENS} words in common before two texts are related at all`, () => {
    expect(relevance(feedTokens('invoice export rendering'), feedTokens('invoice reminders schedule'), even)).toBe(0);
    expect(relevance(feedTokens('invoice export rendering'), feedTokens('invoice export schedule'), even)).toBeGreaterThan(0);
  });

  it('judges a long text and a short one by how much of the short one is shared', () => {
    const note = feedTokens('invoice totals rounding');
    const longResult = feedTokens(`invoice totals rounding ${'alpha beta gamma delta epsilon zeta theta kappa lambda sigma omega '.repeat(3)}`);
    expect(relevance(note, longResult, even)).toBe(1);
  });

  it('is zero when either side is empty', () => {
    expect(relevance(new Set(), task, even)).toBe(0);
    expect(relevance(task, new Set(), even)).toBe(0);
  });
});

describe('coverage', () => {
  it('counts a single matching word, which relevance alone would not', () => {
    const post = feedTokens('Invoice totals are computed in billing/totals.js');
    expect(coverage(feedTokens('billing'), post, even)).toBe(1);
    expect(coverage(feedTokens('billing refunds'), post, even)).toBe(0.5);
    expect(coverage(feedTokens('refunds'), post, even)).toBe(0);
  });
});

describe('selectPassages', () => {
  const opening = 'SUMMARY: the export pipeline has three stages.';
  const filler = (label) => `${label}: ${'unrelated narrative about scheduling meetings and office seating. '.repeat(6)}`.trim();
  const relevantPassage = 'Invoice totals: the PDF renderer reads line items from billing/totals.js and rounds half up.';
  const text = [opening, filler('One'), filler('Two'), relevantPassage, filler('Three')].join('\n\n');
  const profile = feedTokens('render invoice PDF with line items and totals');

  it('returns the text unchanged when it fits', () => {
    expect(selectPassages('short text', profile, even, 500)).toBe('short text');
  });

  it('keeps the opening and the passage most relevant to the reader, in order', () => {
    const cut = selectPassages(text, profile, even, 400);
    expect(cut.startsWith(opening)).toBe(true);
    expect(cut).toContain(relevantPassage);
    expect(cut.indexOf(opening)).toBeLessThan(cut.indexOf(relevantPassage));
    expect(cut).not.toContain('One:');
    expect(cut).toContain('[…]');
  });

  it.each([60, 150, 400, 900, 1500])('never returns more than the budget of %i characters', (budget) => {
    expect(selectPassages(text, profile, even, budget).length).toBeLessThanOrEqual(budget);
  });

  it('cuts a single passage that is longer than the whole budget', () => {
    const cut = selectPassages('x'.repeat(5000), profile, even, 200);
    expect(cut.length).toBeLessThanOrEqual(200);
    expect(cut.length).toBeGreaterThan(100);
  });
});
