/**
 * HTTP client for the AGNT REST API (the same API the AGNT app uses).
 *
 * Every failure becomes an AgntError whose message is written for the person
 * using the MCP client: what went wrong and what to do about it.
 */

import { readSseEvents } from './sse.js';

export const DEFAULT_TIMEOUT_MS = 30_000;

export class AgntError extends Error {
  constructor(message, { code = 'agnt_error', status = null, body = null } = {}) {
    super(message);
    this.name = 'AgntError';
    this.code = code;
    this.status = status;
    this.body = body;
  }
}

const isAbort = (error) => error?.name === 'AbortError' || error?.name === 'TimeoutError';

function errorText(body) {
  if (!body || typeof body !== 'object') return null;
  const value = body.error ?? body.message ?? body.reason;
  if (typeof value === 'string') return value;
  if (value && typeof value.message === 'string') return value.message;
  return null;
}

export function createAgntClient({ baseUrl, token, fetchImpl = globalThis.fetch }) {
  const root = String(baseUrl || '').replace(/\/+$/, '');

  const missingCredential = () => new AgntError(
    'No AGNT API key is set. Create one in AGNT under Settings > API keys, then set AGNT_API_KEY in this MCP server\'s configuration.',
    { code: 'no_credential' },
  );

  const unreachable = (cause) => new AgntError(
    `AGNT is not reachable at ${root}. Open the AGNT app, or set AGNT_URL to your AGNT's address.${cause ? ` (${cause})` : ''}`,
    { code: 'unreachable' },
  );

  function failure(status, body, path) {
    const detail = errorText(body);
    if (status === 401) {
      return new AgntError('AGNT did not accept the API key. Create a new key in AGNT under Settings > API keys and update AGNT_API_KEY.', { code: 'unauthorized', status, body });
    }
    if (status === 404) return new AgntError(detail || `Not found in AGNT: ${path}`, { code: 'not_found', status, body });
    return new AgntError(detail || `AGNT answered HTTP ${status} for ${path}`, { code: status === 403 ? 'forbidden' : 'agnt_error', status, body });
  }

  async function send(method, path, { query, body, signal, timeoutMs = DEFAULT_TIMEOUT_MS, accept = 'application/json' } = {}) {
    if (!token) throw missingCredential();
    const url = new URL(root + path);
    for (const [key, value] of Object.entries(query || {})) {
      if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
    }
    const signals = [signal, timeoutMs ? AbortSignal.timeout(timeoutMs) : null].filter(Boolean);
    try {
      return await fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: accept,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: signals.length ? AbortSignal.any(signals) : undefined,
      });
    } catch (error) {
      if (isAbort(error)) {
        if (signal?.aborted) throw new AgntError('The request was cancelled.', { code: 'cancelled' });
        throw new AgntError(`AGNT did not answer ${path} within ${Math.round(timeoutMs / 1000)}s.`, { code: 'timeout' });
      }
      throw unreachable(error?.cause?.code || error?.message);
    }
  }

  /** JSON request. `okStatuses` lists non-2xx statuses whose body is a normal answer. */
  async function request(method, path, { okStatuses = [], ...options } = {}) {
    const response = await send(method, path, options);
    const text = await response.text();
    let body = null;
    if (text) {
      try { body = JSON.parse(text); } catch { body = { message: text.slice(0, 500) }; }
    }
    if (!response.ok && !okStatuses.includes(response.status)) throw failure(response.status, body, path);
    return { status: response.status, body };
  }

  /**
   * Streams an SSE endpoint. Resolves to the open event iterator; aborting
   * `signal` closes the connection.
   */
  async function stream(path, body, { signal } = {}) {
    const response = await send('POST', path, { body, signal, timeoutMs: 0, accept: 'text/event-stream' });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      let parsed = null;
      try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { message: text.slice(0, 500) }; }
      throw failure(response.status, parsed, path);
    }
    if (!response.body) throw new AgntError(`AGNT returned an empty stream for ${path}.`);
    return readSseEvents(response.body);
  }

  return {
    baseUrl: root,
    get: async (path, options) => (await request('GET', path, options)).body,
    post: async (path, body, options) => (await request('POST', path, { ...options, body })).body,
    request,
    stream,
  };
}
