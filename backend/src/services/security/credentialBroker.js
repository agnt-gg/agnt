import dns from 'node:dns/promises';
import net from 'node:net';

/** Default per-provider host allowlists for handle-based outbound calls. */
export const PROVIDER_HOST_ALLOWLIST = Object.freeze({
  openai: ['api.openai.com'],
  anthropic: ['api.anthropic.com'],
  google: ['www.googleapis.com', 'gmail.googleapis.com', 'oauth2.googleapis.com', 'generativelanguage.googleapis.com'],
  github: ['api.github.com', 'uploads.github.com'],
  slack: ['slack.com', 'api.slack.com'],
  stripe: ['api.stripe.com'],
  notion: ['api.notion.com'],
  dropbox: ['api.dropboxapi.com', 'content.dropboxapi.com'],
  openrouter: ['openrouter.ai'],
  groq: ['api.groq.com'],
  xai: ['api.x.ai'],
  perplexity: ['api.perplexity.ai'],
  firecrawl: ['api.firecrawl.dev'],
  discord: ['discord.com', 'discordapp.com'],
  linear: ['api.linear.app'],
  hubspot: ['api.hubapi.com'],
  airtable: ['api.airtable.com'],
  resend: ['api.resend.com'],
});

function isPrivateOrDisallowedIp(ip) {
  const clean = String(ip || '').toLowerCase().replace(/^::ffff:/, '');
  if (net.isIPv4(clean)) {
    const p = clean.split('.').map(Number);
    if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
    if (p[0] >= 224) return true;
    return false;
  }
  if (net.isIPv6(clean)) {
    if (clean === '::1' || clean === '::') return true;
    return /^(?:fc|fd|fe[89ab]|ff)/.test(clean);
  }
  return true;
}

/** Validates that a target URL uses HTTPS, matches the provider allowlist, and resolves publicly. */
export async function validateBrokerTarget(providerId, rawUrl, { allowlist = PROVIDER_HOST_ALLOWLIST, lookupImpl = dns.lookup } = {}) {
  const allowedHosts = allowlist[String(providerId || '').toLowerCase()];
  if (!Array.isArray(allowedHosts) || allowedHosts.length === 0) {
    throw new Error(`No host allowlist configured for provider '${providerId}'`);
  }
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error('Invalid broker target URL');
  }
  if (u.protocol !== 'https:') {
    throw new Error('Broker target must use HTTPS');
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const matched = allowedHosts.some((entry) => {
    const norm = entry.toLowerCase();
    return host === norm || (norm.startsWith('*.') && host.endsWith(norm.slice(1)));
  });
  if (!matched) {
    throw new Error(`Host '${host}' is not allowed for provider '${providerId}'`);
  }
  if (net.isIP(host)) {
    if (isPrivateOrDisallowedIp(host)) throw new Error('Target host IP is not allowed');
    return u.toString();
  }
  const addrs = await lookupImpl(host, { all: true });
  if (!Array.isArray(addrs) || addrs.length === 0) {
    throw new Error('Unable to resolve target host');
  }
  for (const a of addrs) {
    if (isPrivateOrDisallowedIp(a.address)) {
      throw new Error('Resolved target address is not allowed');
    }
  }
  return u.toString();
}

/** Executes an authenticated provider HTTP call without exposing raw credentials to the caller. */
export async function brokerFetch({
  providerId,
  url,
  method = 'GET',
  headers = {},
  body = undefined,
  resolveCredential,
  headerName = 'Authorization',
  headerPrefix = 'Bearer ',
  allowlist = PROVIDER_HOST_ALLOWLIST,
  lookupImpl = dns.lookup,
  fetchImpl = globalThis.fetch,
  timeoutMs = 20_000,
}) {
  if (typeof resolveCredential !== 'function') {
    throw new Error('resolveCredential callback is required');
  }
  const safeUrl = await validateBrokerTarget(providerId, url, { allowlist, lookupImpl });
  const secret = await resolveCredential(providerId);
  if (typeof secret !== 'string' || !secret.trim()) {
    throw new Error(`No credential available for provider '${providerId}'`);
  }

  const outboundHeaders = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() === headerName.toLowerCase() || k.toLowerCase() === 'authorization') continue;
    outboundHeaders[k] = v;
  }
  outboundHeaders[headerName] = `${headerPrefix}${secret.trim()}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(safeUrl, {
      method,
      headers: outboundHeaders,
      body,
      redirect: 'manual',
      signal: controller.signal,
    });
    const text = await response.text();
    const resHeaders = {};
    response.headers?.forEach?.((val, key) => {
      resHeaders[key] = val;
    });
    return { status: response.status, ok: response.ok, headers: resHeaders, body: text };
  } finally {
    clearTimeout(timer);
  }
}
