/**
 * Keyword ranking for agnt_find. An install has hundreds of tools and agents;
 * the client gets the few that match instead of all of them.
 */

const STOPWORDS = new Set([
  'a', 'an', 'and', 'any', 'are', 'for', 'from', 'how', 'i', 'in', 'into', 'is', 'it', 'me', 'my',
  'of', 'on', 'or', 'some', 'that', 'the', 'this', 'to', 'tool', 'tools', 'use', 'using', 'with',
]);

/** Lower-cased words, light plural stripping, stopwords dropped. */
export function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1 && !STOPWORDS.has(word))
    .map((word) => (word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word));
}

/**
 * Ranks `items` against `query`. `fields` maps a field name to its weight;
 * the first field is the item's name, and an exact name match always ranks first.
 * An empty query keeps the original order.
 */
export function rank(items, query, fields, limit) {
  const words = tokenize(query);
  const [nameField] = Object.keys(fields);
  const wanted = String(query || '').trim().toLowerCase().replace(/-/g, '_');
  if (words.length === 0 && !wanted) return { total: items.length, results: items.slice(0, limit) };

  const scored = [];
  for (const item of items) {
    const name = String(item[nameField] ?? '').toLowerCase();
    let score = name.replace(/-/g, '_') === wanted ? 1000 : 0;
    for (const [field, weight] of Object.entries(fields)) {
      const fieldWords = new Set(tokenize(item[field]));
      for (const word of words) {
        if (fieldWords.has(word)) score += weight * 2;
        else if ([...fieldWords].some((candidate) => candidate.startsWith(word))) score += weight;
      }
    }
    if (score > 0) scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score || String(a.item[nameField]).localeCompare(String(b.item[nameField])));
  return { total: scored.length, results: scored.slice(0, limit).map((entry) => entry.item) };
}
