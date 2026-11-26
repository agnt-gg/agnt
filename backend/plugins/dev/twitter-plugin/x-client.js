/**
 * HTTP client for the X API v2 at https://api.x.com: requests, error mapping,
 * pagination and media upload. No SDK: every call is a plain fetch so the
 * plugin carries no dependencies and every failure goes through one mapper.
 */
import dns from 'node:dns/promises';
import net from 'node:net';

export const X_API_BASE = 'https://api.x.com';

const REQUEST_TIMEOUT_MS = 30000;
const SIMPLE_UPLOAD_LIMITS = { 'image/jpeg': 5, 'image/png': 5, 'image/webp': 5, 'image/gif': 15 };
const VIDEO_UPLOAD_LIMIT_MB = 512;
const VIDEO_CHUNK_BYTES = 2 * 1024 * 1024;
const PROCESSING_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_URL_REDIRECTS = 3;

export class XApiError extends Error {
  constructor(message, { status = null, code = 'X_API_ERROR', detail = null, retryAt = null } = {}) {
    super(message);
    this.name = 'XApiError';
    this.status = status;
    this.code = code;
    this.detail = detail;
    this.retryAt = retryAt;
  }
}

export function inputError(message) {
  return new XApiError(message, { code: 'INVALID_INPUT' });
}

function problemText(body, fallback) {
  if (!body || typeof body !== 'object') return fallback;
  const first = Array.isArray(body.errors) ? body.errors[0] : null;
  return body.detail || first?.detail || first?.message || body.title || body.error_description || body.reason || body.error || fallback;
}

/** Map an X error response to an XApiError with a stable code and an actionable message. */
export function classifyXError(status, body, headers) {
  const text = JSON.stringify(body || {});
  const detail = problemText(body, `HTTP ${status}`);

  if (status === 401) {
    return new XApiError(`X rejected the connection (${detail}). Reconnect X in Settings → Connections, then run this again.`, {
      status,
      code: 'RECONNECT_REQUIRED',
      detail,
    });
  }
  if (status === 402 || /credits?[\s_-]*(depleted|exhausted)|insufficient[\s_-]*credits|CreditsDepleted/i.test(text)) {
    return new XApiError(`The X developer account behind this connection is out of API credits (${detail}). Add credits at console.x.com → Billing → Credits.`, {
      status,
      code: 'X_CREDITS_EXHAUSTED',
      detail,
    });
  }
  if (status === 429 && /UsageCapExceeded|usage cap|spend cap/i.test(text)) {
    return new XApiError(`The X developer account reached its spend cap for this billing cycle (${detail}). Raise it at console.x.com → Billing → Credits → Manage spend cap.`, {
      status,
      code: 'X_SPEND_CAP_REACHED',
      detail,
    });
  }
  if (status === 403 && /client-not-enrolled|attached to a Project/i.test(text)) {
    return new XApiError(`The X developer app behind this connection is not enrolled for API access (${detail}). Its owner must attach it to a Project with pay-per-use access at console.x.com.`, {
      status,
      code: 'X_APP_NOT_ENROLLED',
      detail,
    });
  }
  if (status === 403 && /scope/i.test(text)) {
    return new XApiError(`This action needs an X permission the connection was not granted (${detail}). Reconnect X in Settings → Connections to grant it, then run this again.`, {
      status,
      code: 'X_SCOPE_MISSING',
      detail,
    });
  }
  if (status === 429) {
    const reset = Number(headers?.get?.('x-rate-limit-reset'));
    const retryAt = Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000).toISOString() : null;
    return new XApiError(`X rate limit reached (${detail}).${retryAt ? ` Try again after ${retryAt}.` : ' Try again later.'}`, {
      status,
      code: 'X_RATE_LIMITED',
      detail,
      retryAt,
    });
  }
  if (status === 404) {
    return new XApiError(`Not found on X (${detail}).`, { status, code: 'X_NOT_FOUND', detail });
  }
  return new XApiError(`X API error ${status}: ${detail}`, { status, code: status === 403 ? 'X_FORBIDDEN' : 'X_API_ERROR', detail });
}

/** Validate a caller-supplied API path: relative, under /2/, no traversal. */
export function assertApiPath(apiPath) {
  if (typeof apiPath !== 'string' || !apiPath.startsWith('/2/') || apiPath.includes('..') || apiPath.includes('//') || /[\s#]/.test(apiPath)) {
    throw inputError('path must be an X API v2 path such as /2/users/me (relative, starting with /2/).');
  }
  return apiPath;
}

export function createXClient(token, { fetchImpl = globalThis.fetch, baseUrl = X_API_BASE } = {}) {
  const origin = new URL(baseUrl).origin;

  async function request(method, apiPath, { query, json, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
    assertApiPath(apiPath.split('?')[0]);
    const url = new URL(apiPath, origin);
    if (url.origin !== origin) throw inputError('path must stay on the X API host.');
    for (const [key, value] of Object.entries(query || {})) {
      if (value === undefined || value === null || value === '') continue;
      url.searchParams.set(key, Array.isArray(value) ? value.join(',') : String(value));
    }

    const headers = { Authorization: `Bearer ${token}` };
    let body;
    if (json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(json);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchImpl(url.toString(), { method, headers, body, signal: controller.signal });
    } catch (error) {
      throw new XApiError(`Could not reach X (${error?.name === 'AbortError' ? 'timed out' : error?.message || 'network error'}).`, { code: 'X_UNREACHABLE' });
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    let data = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { raw: text.slice(0, 500) };
      }
    }
    if (!response.ok) throw classifyXError(response.status, data, response.headers);
    return data;
  }

  /**
   * Fetch up to `want` items across pages. `pageMin`/`pageMax` are the
   * endpoint's max_results bounds; X bills every item returned, so the page
   * size never exceeds what is still wanted unless the endpoint's minimum forces it.
   */
  async function paginate(apiPath, { query = {}, want = 10, pageMin = 1, pageMax = 100, maxPages = 1, paginationToken, tokenParam = 'pagination_token' } = {}) {
    const data = [];
    const includes = {};
    let next = paginationToken || undefined;
    let pages = 0;
    let resultCount = 0;
    do {
      const remaining = Math.max(1, want - data.length);
      const pageSize = Math.max(pageMin, Math.min(pageMax, remaining));
      const page = await request('GET', apiPath, { query: { ...query, max_results: pageSize, [tokenParam]: next } });
      pages++;
      for (const item of page.data || []) data.push(item);
      mergeIncludes(includes, page.includes);
      resultCount += page.meta?.result_count ?? (page.data || []).length;
      next = page.meta?.next_token;
    } while (next && data.length < want && pages < maxPages);

    return {
      data: data.slice(0, want),
      includes,
      nextToken: next || null,
      meta: { pages, result_count: resultCount },
    };
  }

  return { request, paginate };
}

export function mergeIncludes(target, incoming) {
  if (!incoming) return target;
  for (const [key, list] of Object.entries(incoming)) {
    if (!Array.isArray(list)) continue;
    const existing = (target[key] ||= []);
    const seen = new Set(existing.map((item) => item.id || item.media_key));
    for (const item of list) {
      const id = item.id || item.media_key;
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      existing.push(item);
    }
  }
  return target;
}

// ---------------------------------------------------------------------------
// Media
// ---------------------------------------------------------------------------

/** Identify an image or video by its leading bytes. Returns a MIME type or null. */
export function sniffMediaType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  const head6 = buffer.subarray(0, 6).toString('latin1');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif';
  if (buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (buffer.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return 'video/webm';
  if (buffer.subarray(4, 8).toString('latin1') === 'ftyp') {
    return buffer.subarray(8, 12).toString('latin1') === 'qt  ' ? 'video/quicktime' : 'video/mp4';
  }
  return null;
}

function isPrivateAddress(address) {
  if (net.isIPv4(address)) {
    const [a, b] = address.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (net.isIPv6(address)) {
    const lower = address.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return true;
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    return mapped ? isPrivateAddress(mapped[1]) : false;
  }
  return true;
}

/** A public https URL whose host resolves only to public addresses. */
export async function assertPublicHttpsUrl(rawUrl, { lookup = dns.lookup } = {}) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw inputError('mediaUrl is not a valid URL.');
  }
  if (url.protocol !== 'https:') throw inputError('mediaUrl must use https.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw inputError('mediaUrl must point to a public host.');
  }
  const addresses = net.isIP(host) ? [{ address: host }] : await lookup(host, { all: true }).catch(() => []);
  if (!addresses.length) throw inputError(`mediaUrl host could not be resolved: ${host}`);
  if (addresses.some(({ address }) => isPrivateAddress(address))) throw inputError('mediaUrl must point to a public host.');
  return url;
}

function maxBytesFor(mediaType) {
  if (SIMPLE_UPLOAD_LIMITS[mediaType]) return SIMPLE_UPLOAD_LIMITS[mediaType] * 1024 * 1024;
  return VIDEO_UPLOAD_LIMIT_MB * 1024 * 1024;
}

/** Load media bytes from exactly one of mediaBase64 or mediaUrl, and check they are an image or video. */
export async function loadMedia({ mediaBase64, mediaUrl }, { fetchImpl = globalThis.fetch, lookup } = {}) {
  const sources = [mediaBase64, mediaUrl].filter((value) => typeof value === 'string' && value.trim());
  if (sources.length !== 1) throw inputError('Provide exactly one of mediaUrl or mediaBase64.');
  const hardLimit = VIDEO_UPLOAD_LIMIT_MB * 1024 * 1024;

  let buffer;
  let source;
  if (mediaBase64) {
    const payload = mediaBase64.trim().replace(/^data:[^;,]+;base64,/i, '');
    buffer = Buffer.from(payload, 'base64');
    source = 'base64';
  } else {
    let url = await assertPublicHttpsUrl(mediaUrl.trim(), { lookup });
    let response;
    for (let hop = 0; hop <= MAX_URL_REDIRECTS; hop++) {
      response = await fetchImpl(url.toString(), { redirect: 'manual' });
      if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
        url = await assertPublicHttpsUrl(new URL(response.headers.get('location'), url).toString(), { lookup });
        continue;
      }
      break;
    }
    if (!response.ok) throw inputError(`Could not download mediaUrl (HTTP ${response.status}).`);
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > hardLimit) throw inputError(`mediaUrl is larger than X's ${VIDEO_UPLOAD_LIMIT_MB} MB limit.`);
    buffer = Buffer.from(await response.arrayBuffer());
    source = 'url';
  }

  if (!buffer.length) throw inputError('The media is empty.');
  const mediaType = sniffMediaType(buffer);
  if (!mediaType) throw inputError('The media is not a supported image (JPEG, PNG, GIF, WebP) or video (MP4, MOV, WebM).');
  if (buffer.length > maxBytesFor(mediaType)) {
    throw inputError(`${mediaType} is limited to ${Math.round(maxBytesFor(mediaType) / 1024 / 1024)} MB on X; this file is ${(buffer.length / 1024 / 1024).toFixed(1)} MB.`);
  }
  return { buffer, mediaType, size: buffer.length, source };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Upload media to X. Images and GIFs go in one request; video is uploaded in chunks and polled until processed. */
export async function uploadMedia(client, { buffer, mediaType }, { forDirectMessage = false, sleepImpl = sleep, now = Date.now } = {}) {
  const isVideo = mediaType.startsWith('video/');
  if (!isVideo) {
    const category = mediaType === 'image/gif' ? (forDirectMessage ? 'dm_gif' : 'tweet_gif') : forDirectMessage ? 'dm_image' : 'tweet_image';
    const response = await client.request('POST', '/2/media/upload', {
      json: { media: buffer.toString('base64'), media_category: category },
      timeoutMs: 120000,
    });
    return mediaResult(response.data, mediaType, buffer.length);
  }

  const init = await client.request('POST', '/2/media/upload/initialize', {
    json: { media_type: mediaType, total_bytes: buffer.length, media_category: forDirectMessage ? 'dm_video' : 'tweet_video' },
  });
  const mediaId = init.data?.id;
  if (!mediaId) throw new XApiError('X did not return a media id for the upload.', { code: 'X_API_ERROR' });

  for (let offset = 0, segment = 0; offset < buffer.length; offset += VIDEO_CHUNK_BYTES, segment++) {
    await client.request('POST', `/2/media/upload/${mediaId}/append`, {
      json: { media: buffer.subarray(offset, offset + VIDEO_CHUNK_BYTES).toString('base64'), segment_index: segment },
      timeoutMs: 120000,
    });
  }

  let status = (await client.request('POST', `/2/media/upload/${mediaId}/finalize`)).data || {};
  const started = now();
  while (status.processing_info && ['pending', 'in_progress'].includes(status.processing_info.state)) {
    if (now() - started > PROCESSING_TIMEOUT_MS) {
      throw new XApiError(`X is still processing the video after ${PROCESSING_TIMEOUT_MS / 60000} minutes (media id ${mediaId}).`, { code: 'X_MEDIA_PROCESSING_TIMEOUT' });
    }
    await sleepImpl(Math.max(1, Number(status.processing_info.check_after_secs) || 2) * 1000);
    status = (await client.request('GET', '/2/media/upload', { query: { media_id: mediaId, command: 'STATUS' } })).data || status;
  }
  if (status.processing_info?.state === 'failed') {
    throw new XApiError(`X could not process the video (${status.processing_info.error?.message || 'processing failed'}).`, { code: 'X_MEDIA_PROCESSING_FAILED' });
  }
  return mediaResult({ ...status, id: status.id || mediaId, media_key: status.media_key || init.data?.media_key }, mediaType, buffer.length);
}

function mediaResult(data = {}, mediaType, size) {
  return {
    mediaId: data.id,
    mediaKey: data.media_key || null,
    mediaType,
    size: data.size || size,
    expiresAfterSecs: data.expires_after_secs ?? null,
    processingState: data.processing_info?.state || 'succeeded',
  };
}
