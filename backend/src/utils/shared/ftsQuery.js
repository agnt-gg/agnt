export function sanitizeFtsQuery(q) {
  if (!q || typeof q !== 'string') return '';
  const terms = [];
  for (const word of q.split(/\s+/)) {
    const parts = word.split(/[^a-zA-Z0-9]+/).filter(Boolean);
    if (parts.length === 0) continue;
    if (parts.length === 1) {
      // Single bareword: keep the >= 2 char floor that suppresses noise tokens.
      if (parts[0].length >= 2) terms.push(`${parts[0]}*`);
    } else {
      // Compound: adjacency constrains the short parts, so no length floor.
      // Quoting is also what keeps a stray double-quote from reaching FTS5 —
      // the split above has already dropped every non-alphanumeric character.
      terms.push(`"${parts.join(' ')}"*`);
    }
  }
  return terms.join(' ');
}
