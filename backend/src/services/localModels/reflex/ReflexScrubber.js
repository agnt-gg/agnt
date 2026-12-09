/**
 * Redacts sensitive tokens and normalizes whitespace before indexing or
 * queuing text for local pre-model updates.
 */

const REDACT_RULES = [
  [/(?:sk|pk|rk|ghp|gho|glpat|xoxb|xoxp|AIza)[A-Za-z0-9_-]{14,}/g, '[REDACTED_KEY]'],
  [/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]'],
  [/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[REDACTED_JWT]'],
  [/-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----/g, '[REDACTED_PEM]'],
  [/\b(password|passwd|secret|api_key|apikey|access_token|refresh_token|auth_token)\s*[:=]\s*['"]?[^\s'",;]{6,}/gi, '$1=[REDACTED]'],
  [/\b[0-9a-fA-F]{32,}\b/g, '[HEX]'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[EMAIL]'],
];

export function scrubReflexText(raw, maxLen = 280) {
  if (raw == null) return '';
  let text = String(raw).replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  for (const [pattern, replacement] of REDACT_RULES) {
    text = text.replace(pattern, replacement);
  }
  if (maxLen > 0 && text.length > maxLen) {
    text = text.slice(0, maxLen).trimEnd();
  }
  return text;
}

export function scrubToolCalls(toolCalls = []) {
  if (!Array.isArray(toolCalls)) return [];
  const out = [];
  for (const tc of toolCalls.slice(0, 4)) {
    const name = typeof tc?.name === 'string' ? tc.name.trim() : '';
    if (!name) continue;
    const rawArgs = tc.args && typeof tc.args === 'object' ? tc.args : {};
    const cleanArgs = {};
    for (const [k, v] of Object.entries(rawArgs)) {
      if (k.startsWith('_')) continue;
      if (typeof v === 'string') cleanArgs[k] = scrubReflexText(v, 200);
      else if (typeof v === 'number' || typeof v === 'boolean') cleanArgs[k] = v;
    }
    out.push({ name, args: cleanArgs });
  }
  return out;
}
