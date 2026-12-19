import crypto from 'node:crypto';

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = canonicalize(value[key]);
    }
    return out;
  }
  return value;
}

/** Computes a stable SHA-256 digest of an MCP server's tool definitions. */
export function fingerprintMcpTools(tools) {
  const normalized = (Array.isArray(tools) ? tools : [])
    .map((t) => ({
      name: String(t?.name || ''),
      description: String(t?.description || ''),
      inputSchema: canonicalize(t?.inputSchema || {}),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

/** Compares current MCP tools against a previously approved digest. */
export function verifyMcpToolPin(expectedHash, tools) {
  const actualHash = fingerprintMcpTools(tools);
  if (!expectedHash) {
    return { status: 'unpinned', actualHash, changed: false };
  }
  const ok = expectedHash.length === actualHash.length &&
    crypto.timingSafeEqual(Buffer.from(expectedHash, 'utf8'), Buffer.from(actualHash, 'utf8'));
  return { status: ok ? 'verified' : 'changed', expectedHash, actualHash, changed: !ok };
}
