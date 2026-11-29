export function setStreamErrorFactory(failFn, positiveFn) { _fail = failFn; _positive = positiveFn; }
let _fail = (code, opts) => { const e = new Error(code); e.code = code; if (opts?.status) e.status = opts.status; throw e; };
let _positive = (v, fb) => (v === undefined ? fb : v);
const fail = (...a) => _fail(...a);
const positive = (...a) => _positive(...a);

export async function* readEventStream(response, { maxFrameBytes = 1024 * 1024 } = {}) {
  positive(maxFrameBytes, 1024 * 1024);
  if (!response?.ok) fail('upstream_http_error', { status: response?.status });
  if (!response.body || !response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')) fail('invalid_event_stream');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '', frameBytes = 0, event = '', data = [], lastId = '', retry, ended = false;
  const record = () => {
    const result = data.length ? { event: event || 'message', data: data.join('\n'), id: lastId, ...(retry === undefined ? {} : { retry }) } : null;
    event = ''; data = []; retry = undefined; frameBytes = 0;
    return result;
  };
  function line(value) {
    if (value === '') return record();
    frameBytes += Buffer.byteLength(value, 'utf8') + 1;
    if (frameBytes > maxFrameBytes) fail('event_frame_too_large');
    if (value.startsWith(':')) return null;
    const colon = value.indexOf(':');
    const key = colon < 0 ? value : value.slice(0, colon);
    let content = colon < 0 ? '' : value.slice(colon + 1);
    if (content.startsWith(' ')) content = content.slice(1);
    if (key === 'event') event = content;
    else if (key === 'data') data.push(content);
    else if (key === 'id' && !content.includes('\0')) lastId = content;
    else if (key === 'retry' && /^\d+$/.test(content) && Number.isSafeInteger(Number(content))) retry = Number(content);
    return null;
  }
  try {
    while (true) {
      const { value, done } = await reader.read();
      pending += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let index = 0;
      while (index < pending.length) {
        const delimiter = pending.slice(index).search(/[\r\n]/);
        if (delimiter < 0) break;
        const end = index + delimiter;
        if (pending[end] === '\r' && end + 1 === pending.length && !done) break;
        const item = line(pending.slice(index, end));
        index = end + (pending[end] === '\r' && pending[end + 1] === '\n' ? 2 : 1);
        if (item) yield item;
      }
      pending = pending.slice(index);
      if (frameBytes + Buffer.byteLength(pending, 'utf8') > maxFrameBytes) fail('event_frame_too_large');
      if (done) { ended = true; break; } // SSE requires a blank line to dispatch; incomplete EOF is discarded.
    }
  } finally {
    if (!ended) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

const STREAM_ERROR_STATUS = Object.freeze({
  overloaded_error: 529,
  rate_limit_error: 429,
});


export class StreamError extends Error {
  constructor(payload, headers) {
    const upstream = payload?.error || {};
    const type = upstream.type || 'stream_error';
    const requestId = payload?.request_id || headers?.get?.('request-id') || null;
    const status = STREAM_ERROR_STATUS[type];
    const message = upstream.message || 'Streaming request failed';
    super(`${status ? `${status} ` : ''}${type}: ${message}${requestId ? ` (request_id: ${requestId})` : ''}`);
    this.name = 'StreamError';
    this.status = status;
    this.type = type;
    this.requestId = requestId;
    this.error = upstream;
    this.headers = headers;
  }
}

function parseStreamErrorFrame(frame) {
  let event = '';
  const data = [];
  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
  }
  if (event !== 'error' || data.length === 0) return null;
  try {
    return JSON.parse(data.join('\n'));
  } catch {
    return { error: { type: 'stream_error', message: data.join('\n') } };
  }
}


function preserveStreamErrors(response) {
  const contentType = response?.headers?.get?.('content-type') || '';
  if (!response?.body || !contentType.includes('text/event-stream')) return response;

  const source = response.body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = '';

  let pumping = false;
  const stream = new ReadableStream({
    async pull(controller) {
      if (pumping) return;
      pumping = true;
      try {
        while (true) {
          const separator = pending.match(/\r?\n\r?\n/);
          if (separator) {
            const end = separator.index + separator[0].length;
            const frame = pending.slice(0, separator.index);
            const encodedFrame = pending.slice(0, end);
            pending = pending.slice(end);
            const payload = parseStreamErrorFrame(frame);
            if (payload) {
              await source.cancel().catch(() => {});
              controller.error(new StreamError(payload, response.headers));
              return;
            }
            controller.enqueue(encoder.encode(encodedFrame));
            return;
          }

          const { value, done } = await source.read();
          if (!done) {
            pending += decoder.decode(value, { stream: true });
            continue;
          }

          pending += decoder.decode();
          if (pending) {
            const payload = parseStreamErrorFrame(pending);
            if (payload) {
              controller.error(new StreamError(payload, response.headers));
              return;
            }
            controller.enqueue(encoder.encode(pending));
            pending = '';
            return;
          }
          controller.close();
          return;
        }
      } finally {
        pumping = false;
      }
    },
    cancel(reason) {
      return source.cancel(reason);
    },
  });

  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}



export function describeConnectionError(error) {
  if (!error || typeof error !== 'object') return { summary: String(error) };
  const out = {
    status: error.status ?? error.response?.status ?? null,
    code: error.code ?? null,
    message: error.message ?? null,
  };
  if (error.error !== undefined) out.error = error.error;
  if (error.body !== undefined) out.body = error.body;
  if (error.response?.data !== undefined) out.responseData = error.response.data;
  if (error.headers) {
    const interesting = ['x-request-id', 'x-codex-request-id', 'cf-ray', 'content-type', 'retry-after'];
    out.headers = {};
    for (const h of interesting) {
      const v = typeof error.headers.get === 'function' ? error.headers.get(h) : error.headers[h];
      if (v) out.headers[h] = v;
    }
    if (Object.keys(out.headers).length === 0) delete out.headers;
  }
  return out;
}

export function buildConnectionErrorGuidance(error, model) {
  const status = Number(error?.status || error?.response?.status || 0);
  const message = String(error?.message || '').toLowerCase();

  if (status === 401 || status === 403 || message.includes('unauthorized') || message.includes('forbidden')) {
    return `This model (${model}) uses the Codex Responses API. The Codex OAuth authorization was rejected; reconnect your OAuth account or try a different model.`;
  }

  if (
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    status === 529 ||
    message.includes('overloaded') ||
    message.includes('temporarily unavailable')
  ) {
    return `This model (${model}) uses the Codex Responses API. The upstream Codex service is rate-limited, overloaded, or temporarily unavailable; retry later or try a different model.`;
  }

  if (status === 400) {
    return `This model (${model}) uses the Codex Responses API. The request could not be accepted; try a different model or reduce the active tool/context surface.`;
  }

  return `This model (${model}) uses the Codex Responses API. Try again or switch models; reconnect OAuth only if provider status shows the Codex connection is expired.`;
}


export { preserveStreamErrors, parseStreamErrorFrame };
