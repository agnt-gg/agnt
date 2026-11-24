/**
 * The desktop scraper: scrape.agnt.gg's pipeline, run in the user's own Chrome.
 *
 * Same input, same output, same errors as the hosted API (POST /scrape/v1/scrape): one URL,
 * the formats the caller asks for (markdown by default), and a body of
 * { success, url, finalUrl, statusCode, title, formats: {<name>: {requested, success, data}},
 * isPartial, document? } or { success: false, error: <code>, message }.
 *
 * The conversion code is NOT reimplemented here: extract.js (pages) and documents.js (files)
 * are the hosted files byte for byte, vendored under ./upstream by
 * scripts/sync-scrape-upstream.mjs. This file is only the part that has to differ on a
 * desktop: no egress proxy (it runs as the user, from the user's own IP, which is why
 * scraping is local at all), one Chrome shared by every call instead of one per call, and
 * fetch-first: a page that one plain request answers in full is converted without Chrome.
 * Without the proxy, its address rule is enforced here instead (destinationGuard.js): this
 * computer and private networks are refused unless the caller passes allowLocal.
 *
 * Fetch-first (scrapeWithoutBrowser) sends one request and converts the response with the
 * same extract() / runConversion() the browser path uses. It answers the call when the response
 * is a file, or a 2xx page that is not a bot wall and has at least MIN_FETCHED_TEXT characters
 * of main-content text. Anything else, and every call asking for a screenshot or a waitForMs,
 * goes to Chrome. The browser path (scrapeInBrowser) mirrors upstream scrape-worker.mjs
 * handleScrape step for step; keep it that way.
 *
 * Heavy modules (puppeteer-core, jsdom, turndown, unpdf, mammoth) load on the first scrape,
 * never at boot: backend/boot.importBudget.test.js.
 */
import { SCRAPE_FORMATS, SCRAPE_LIMITS, normalizeOperation } from './upstream/src/services/ScrapePolicy.js';
import { getBestChromePath, getChromeNotFoundMessage } from '../../utils/chrome-detector.js';
import { sandboxFlags } from '../browserRuntime.js';
import { createDestinationGuard } from './destinationGuard.js';

export { SCRAPE_FORMATS };

/** One sentence per error code, for the agent or the workflow user reading the failure. */
export const SCRAPE_ERROR_MESSAGES = Object.freeze({
  invalid_url: 'The URL is not a valid http(s) address.',
  invalid_formats: `formats must be one or more of: ${SCRAPE_FORMATS.join(', ')}.`,
  invalid_request: `mainContentOnly and allowLocal must be true or false, and waitForMs a whole number from 0 to ${SCRAPE_LIMITS.maxWaitForMs}.`,
  destination_not_allowed:
    'The URL (or a redirect from it) points at this computer or a private network: localhost, 127.x, 10.x, 172.16-31.x, 192.168.x, 169.254.x and the like. Pass allowLocal: true to scrape it on purpose.',
  invalid_page_range: 'pageRange must be a page number or a range such as "2-9" that starts inside the document.',
  page_blocked: 'The site refused automated access (401, 403, 429 or a bot check).',
  page_not_found: 'The page does not exist (404 or 410).',
  destination_unavailable: 'The site could not be reached, or it returned a server error.',
  scrape_timeout: `The page or file was not loaded and converted within ${SCRAPE_LIMITS.deadlineMs / 1000} seconds.`,
  extraction_failed: 'The page or file loaded but contained no readable content.',
  result_too_large: 'The page or file is over the size limit (20 MB per file, 10 MB of page HTML).',
  unsupported_file_type: 'The URL returned a kind of file that cannot be converted.',
  pdf_images_only: 'The PDF has no text layer (a scan or pictures of text); OCR is not offered.',
  worker_unavailable: 'The file converter could not start.',
  browser_not_found: 'Chrome was not found on this computer.',
  scrape_failed: 'The scrape failed unexpectedly.',
});
const KNOWN = new Set(Object.keys(SCRAPE_ERROR_MESSAGES));

/** A fetched page answers the call only with at least this much main-content text. */
export const MIN_FETCHED_TEXT = 500;
/** How long the plain request may take before the page goes to Chrome instead. */
export const FETCH_FIRST_TIMEOUT_MS = 8000;

// The browser outlives a single scrape so parallel and back-to-back calls share one Chrome,
// each in its own incognito context (no cookie, cache or storage crosses between calls).
// It closes itself after this long with nothing running.
export const BROWSER_IDLE_CLOSE_MS = 60_000;

// ---------------------------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------------------------

// Workflow editors and models send "true", "0", null; the hosted validator wants real types.
const absentIfNull = (value) => (value === null ? undefined : value);
const asBoolean = (value) => (value === 'true' ? true : value === 'false' ? false : absentIfNull(value));
const asInteger = (value) => (typeof value === 'string' && /^\s*\d+\s*$/.test(value) ? Number(value) : absentIfNull(value));
const asPageRange = (value) => (typeof value === 'number' ? String(value) : absentIfNull(value));

/**
 * Validates a scrape request and returns
 * { url, formats, mainContentOnly, waitForMs, pageRange?, allowLocal }.
 * Throws Error(<hosted error code>).
 */
export function normalizeScrapeInput({ url, formats, mainContentOnly, waitForMs, pageRange, allowLocal } = {}) {
  if (typeof url !== 'string' || !url.trim() || url.length > 4096) throw new Error('invalid_url');
  const trimmed = url.trim();
  let parsed;
  try {
    parsed = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(trimmed) ? trimmed : 'https://' + trimmed);
  } catch {
    throw new Error('invalid_url');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('invalid_url');
  // The options go through the hosted validator itself, so they can never mean something
  // different here. Its URL rules (ports 80/443 only, no credentials) exist to keep a shared
  // cloud worker off internal services; this scraper runs as the user, so the URL is checked
  // above instead and the placeholder below is never fetched.
  const options = normalizeOperation('scrape', {
    url: 'https://options.invalid/',
    formats: absentIfNull(formats),
    mainContentOnly: asBoolean(mainContentOnly),
    waitForMs: asInteger(waitForMs),
    pageRange: asPageRange(pageRange),
  });
  // Desktop only: the hosted API has no such option because its proxy never reaches inside.
  const local = asBoolean(allowLocal);
  if (local !== undefined && typeof local !== 'boolean') throw new Error('invalid_request');
  return { ...options, url: parsed.href, allowLocal: local === true };
}

// ---------------------------------------------------------------------------------------------
// Shared browser
// ---------------------------------------------------------------------------------------------

let browserPromise = null;
let activeScrapes = 0;
let idleTimer = null;

/**
 * The page size, and the browser window's size with it. On Linux a 1x1 window stops producing
 * frames about a second after a page goes idle, and a screenshot waits for a frame: every
 * screenshot scrape there ran to the 45s deadline (cloud tenants, Linux CI). Measured in the
 * tenant image, Chromium 149: 1x1 hung after a 1.5s idle; a window the page's size never did.
 * The window is off-screen and headless either way.
 */
export const SCRAPE_VIEWPORT = Object.freeze({ width: 1366, height: 900 });
export const SCRAPE_CHROME_ARGS = Object.freeze([
  '--window-position=-32000,-32000',
  `--window-size=${SCRAPE_VIEWPORT.width},${SCRAPE_VIEWPORT.height}`,
  '--lang=en-US',
]);

async function launchBrowser() {
  const executablePath = getBestChromePath();
  if (!executablePath) throw Object.assign(new Error('browser_not_found'), { detail: getChromeNotFoundMessage() });
  const puppeteer = (await import('puppeteer-core')).default;
  return puppeteer.launch({
    executablePath,
    // 'shell' is Chrome's classic invisible headless mode. headless:true is --headless=new,
    // which flashes a visible window on Windows with Chrome 132+ (0a3ff17b).
    headless: 'shell',
    // A pipe, not a websocket: if this process dies the pipe closes and Chrome exits with it,
    // so the shared browser can never outlive the app.
    pipe: true,
    timeout: 15000,
    // The sandbox stays ON except where Chrome cannot run with it (a container, or root on
    // Linux): this browser opens pages an agent chose, which is what the sandbox is for.
    args: [...sandboxFlags(), ...SCRAPE_CHROME_ARGS],
  });
}

function sharedBrowser() {
  if (!browserPromise) {
    const launching = launchBrowser().then((browser) => {
      browser.once('disconnected', () => {
        if (browserPromise === launching) browserPromise = null;
      });
      return browser;
    });
    launching.catch(() => {
      if (browserPromise === launching) browserPromise = null;
    });
    browserPromise = launching;
  }
  return browserPromise;
}

/** A fresh incognito context; relaunches once if Chrome died since the last call. */
async function openContext() {
  for (let attempt = 0; ; attempt++) {
    const launched = sharedBrowser();
    const browser = await launched;
    try {
      return { browser, context: await browser.createBrowserContext() };
    } catch (error) {
      if (attempt > 0 || browser.connected) throw error;
      // Forget only the browser that died. Another call may already have launched its
      // replacement, and dropping THAT reference would orphan a live Chrome.
      if (browserPromise === launched) browserPromise = null;
    }
  }
}

async function closeBrowser() {
  const closing = browserPromise;
  browserPromise = null;
  const browser = await closing?.catch(() => null);
  if (!browser) return;
  // close() can hang on a wedged renderer; the kill is the backstop.
  const kill = setTimeout(() => browser.process()?.kill('SIGKILL'), 3000);
  try {
    await browser.close();
  } catch {
    browser.process()?.kill('SIGKILL');
  } finally {
    clearTimeout(kill);
  }
}

function scrapeStarted() {
  activeScrapes++;
  clearTimeout(idleTimer);
  idleTimer = null;
}

function scrapeFinished() {
  activeScrapes--;
  if (activeScrapes > 0) return;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (activeScrapes === 0) closeBrowser();
  }, BROWSER_IDLE_CLOSE_MS);
  idleTimer.unref?.();
}

/** Closes the shared browser now. For shutdown and tests; scrapes relaunch it on demand. */
export async function closeScrapeBrowser() {
  clearTimeout(idleTimer);
  idleTimer = null;
  await closeBrowser();
}

/** For tests: is a browser running or launching? */
export const scrapeBrowserIsOpen = () => browserPromise !== null;

// ---------------------------------------------------------------------------------------------
// Direct requests
// ---------------------------------------------------------------------------------------------

// Chrome follows the system's proxy settings and Node's fetch does not, so on a network that
// only a proxy can leave every plain request fails while Chrome loads the page. A site that
// failed directly but loaded in Chrome goes straight to Chrome from then on; after this many
// such sites in a row, with no direct response in between, every site does, for this run.
const DIRECT_FAILURES_TO_STOP = 3;
const MAX_BROWSER_ONLY_ORIGINS = 500;
const browserOnlyOrigins = new Set();
const directFailureStreak = new Set();
let directRequestsStopped = false;

const directFetchAllowed = (url) => !directRequestsStopped && !browserOnlyOrigins.has(new URL(url).origin);

function directFailedButBrowserLoaded(url) {
  const { origin } = new URL(url);
  if (browserOnlyOrigins.size >= MAX_BROWSER_ONLY_ORIGINS) browserOnlyOrigins.clear();
  browserOnlyOrigins.add(origin);
  directFailureStreak.add(origin);
  if (directFailureStreak.size >= DIRECT_FAILURES_TO_STOP && !directRequestsStopped) {
    directRequestsStopped = true;
    console.log('[Web Scrape] direct requests fail on this network; pages load in Chrome for the rest of this run');
  }
}

/** For tests: forget what direct requests have learned about this network. */
export function resetDirectFetch() {
  browserOnlyOrigins.clear();
  directFailureStreak.clear();
  directRequestsStopped = false;
}

/** Chrome's version when Chrome is not installed, so the request still names a current browser. */
const FALLBACK_CHROME_VERSION = '150.0.0.0';
let directUserAgentPromise = null;

// The User-Agent the installed Chrome sends when it is not headless, read from its install
// without launching it.
function directUserAgent() {
  directUserAgentPromise ??= import('../../tools/library/browserEngines/browserStealth.js').then(({ detectChromiumVersion, headedUserAgent }) =>
    headedUserAgent({ key: 'chrome', version: detectChromiumVersion(getBestChromePath()) || FALLBACK_CHROME_VERSION }),
  );
  return directUserAgentPromise;
}

/** Whether a fetched page answers the call, or it goes to Chrome. */
export const fetchedPageIsComplete = ({ status, wall, textLength }) =>
  status >= 200 && status <= 299 && !wall && textLength >= MIN_FETCHED_TEXT;

// ---------------------------------------------------------------------------------------------
// The pipeline (upstream modules, loaded on first use)
// ---------------------------------------------------------------------------------------------

let pipelinePromise = null;
function pipeline() {
  pipelinePromise ??= Promise.all([
    import('./upstream/src/services/scrape/extract.js'),
    import('./upstream/src/services/scrape/documents.js'),
    import('./upstream/src/services/scrape/convert.js'),
  ]).then(([extractModule, documentsModule, convertModule]) => ({
    extract: extractModule.extract,
    blocked: extractModule.blocked,
    visibleTextLength: extractModule.visibleTextLength,
    isHtmlContentType: documentsModule.isHtmlContentType,
    decodeHtml: documentsModule.decodeHtml,
    detectKind: documentsModule.detectKind,
    runConversion: convertModule.runConversion,
  }));
  pipelinePromise.catch(() => {
    pipelinePromise = null;
  });
  return pipelinePromise;
}

// Upstream scrape-worker.mjs failureFor().
const failureFor = (status) =>
  status === 404 || status === 410 ? 'page_not_found'
    : [401, 403, 429].includes(status) ? 'page_blocked'
      : status >= 500 ? 'destination_unavailable'
        : status >= 400 ? 'page_blocked'
          : null;

// Upstream scrape-worker.mjs renderedHTML(): the page INCLUDING open and closed shadow roots, as
// declarative templates. page.content() omits shadow DOM, where component sites put real
// content (every MDN code example). Falls back to page.content() if the protocol call fails.
async function renderedHTML(page) {
  try {
    const cdp = await page.createCDPSession();
    try {
      const { root } = await cdp.send('DOM.getDocument', { depth: 0 });
      const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: 'html' });
      const { outerHTML } = await cdp.send('DOM.getOuterHTML', { nodeId, includeShadowDOM: true });
      if (outerHTML) return '<!DOCTYPE html>' + outerHTML;
    } finally {
      await cdp.detach().catch(() => {});
    }
  } catch {
    /* fall through */
  }
  return page.content();
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 10;

// One request, following redirects one hop at a time and checking each destination.
// Returns { response, finalUrl }. A failure to get any response carries `network: true`.
async function fetchThroughGuard(url, { headers, signal, guard }) {
  let current = url;
  for (let hop = 0; ; hop++) {
    if (guard) {
      const verdict = await guard.verdict(current);
      if (verdict === 'deny') throw new Error('destination_not_allowed');
      if (verdict === 'unresolved') throw new Error('destination_unavailable');
    }
    let response;
    try {
      response = await fetch(current, { headers, redirect: 'manual', signal });
    } catch (error) {
      const text = String(error?.cause?.message || error?.message || '');
      const code = error?.name === 'TimeoutError' || /timeout|aborted/i.test(text) ? 'scrape_timeout' : 'destination_unavailable';
      throw Object.assign(new Error(code), { network: true });
    }
    const location = REDIRECTS.has(response.status) ? response.headers.get('location') : null;
    if (!location) return { response, finalUrl: current };
    await response.body?.cancel().catch(() => {});
    if (hop >= MAX_REDIRECTS) throw new Error('destination_unavailable');
    try {
      current = new URL(location, current).href;
    } catch {
      throw new Error('destination_unavailable');
    }
  }
}

// The response body, refused past `limit` bytes.
async function readBounded(response, limit) {
  if (Number(response.headers.get('content-length') || 0) > limit) {
    await response.body?.cancel().catch(() => {});
    throw new Error('result_too_large');
  }
  const chunks = [];
  let size = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > limit) throw new Error('result_too_large');
      chunks.push(chunk);
    }
  }
  return Buffer.concat(chunks);
}

// Upstream scrape-worker.mjs download(), minus the egress proxy: a file Chrome will not display
// (Word, Excel...) or whose body it did not keep, fetched once more, bounded in bytes and time.
async function download(url, userAgent, remainingMs, guard) {
  const signal = AbortSignal.timeout(Math.max(1000, remainingMs));
  const headers = { 'User-Agent': userAgent, Accept: '*/*', 'Accept-Language': 'en-US,en;q=0.9' };
  const { response, finalUrl } = await fetchThroughGuard(url, { headers, signal, guard });
  const refused = failureFor(response.status);
  if (refused) {
    await response.body?.cancel().catch(() => {});
    throw new Error(refused);
  }
  const bytes = await readBounded(response, SCRAPE_LIMITS.fileBytes);
  return { bytes, contentType: response.headers.get('content-type') || '', finalUrl, status: response.status };
}

function codeFor(error, deadline) {
  if (deadline || error?.name === 'TimeoutError') return 'scrape_timeout';
  if (KNOWN.has(error?.message)) return error.message;
  // Chrome's own network failures: DNS, refused, reset, certificate...
  if (/net::ERR_/.test(String(error?.message))) return 'destination_unavailable';
  return 'scrape_failed';
}

function failure(code, url, started, error) {
  const detail = code === 'scrape_failed' ? ` (${error?.message || error})` : '';
  console.log(`[Web Scrape] ${code} in ${Date.now() - started}ms: ${url}${detail}`);
  const message = code === 'browser_not_found' && error?.detail ? error.detail : SCRAPE_ERROR_MESSAGES[code];
  return { success: false, error: code, message, ...(url ? { url } : {}) };
}

// ---------------------------------------------------------------------------------------------
// Scrape
// ---------------------------------------------------------------------------------------------

/**
 * Scrapes one URL. Never throws: every failure is a { success: false, error, message } body.
 * @param {{url: string, formats?: string[]|string|object, mainContentOnly?: boolean,
 *          waitForMs?: number, pageRange?: string, allowLocal?: boolean}} request
 */
export async function scrapeUrl(request = {}) {
  const started = Date.now();
  const remaining = () => Math.max(1, SCRAPE_LIMITS.deadlineMs - (Date.now() - started));
  let input;
  try {
    input = normalizeScrapeInput(request);
  } catch (error) {
    return failure(KNOWN.has(error.message) ? error.message : 'invalid_request', request?.url, started, error);
  }
  const { url, formats, waitForMs, allowLocal } = input;

  // Refused before Chrome is even involved, so a refused URL costs no browser and no request.
  const guard = allowLocal ? null : createDestinationGuard();
  if (guard) {
    const verdict = await guard.verdict(url);
    if (verdict === 'deny') return failure('destination_not_allowed', url, started);
    if (verdict === 'unresolved') return failure('destination_unavailable', url, started);
  }

  // A screenshot needs a rendered page, and waitForMs is a request for one.
  let directNetworkFailed = false;
  if (!formats.includes('screenshot') && !waitForMs && directFetchAllowed(url)) {
    const direct = await scrapeWithoutBrowser(input, guard, started, remaining);
    if (direct.body) return direct.body;
    directNetworkFailed = direct.networkFailed;
  }
  const rendered = await scrapeInBrowser(input, guard, started, remaining);
  if (directNetworkFailed && rendered.success) directFailedButBrowserLoaded(url);
  return rendered;
}

/**
 * The page or file from one plain request, converted exactly as the browser path converts it.
 * Returns { body } when that answers the call: a success, or a failure Chrome would only repeat.
 * Returns { body: null, networkFailed } when the page goes to Chrome. Never throws.
 */
async function scrapeWithoutBrowser({ url, formats, mainContentOnly, pageRange }, guard, started, remaining) {
  const controller = new AbortController();
  const timeoutAfter = (ms) => setTimeout(() => controller.abort(Object.assign(new Error('scrape_timeout'), { name: 'TimeoutError' })), ms);
  let timer = null;
  try {
    // Loaded before the clock starts: the first call also loads the converter.
    const { extract, blocked, decodeHtml, isHtmlContentType, runConversion } = await pipeline();
    const headers = {
      'User-Agent': await directUserAgent(),
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
    };
    timer = timeoutAfter(Math.min(FETCH_FIRST_TIMEOUT_MS, remaining()));
    let fetched;
    try {
      fetched = await fetchThroughGuard(url, { headers, signal: controller.signal, guard });
    } catch (error) {
      if (error.message === 'destination_not_allowed') return { body: failure('destination_not_allowed', url, started) };
      return { body: null, networkFailed: error.network === true };
    }
    // Any response at all shows this network reaches sites directly.
    directFailureStreak.clear();
    const { response, finalUrl } = fetched;
    const status = response.status;
    if (status < 200 || status > 299) {
      await response.body?.cancel().catch(() => {});
      return { body: null };
    }
    const contentType = response.headers.get('content-type') || '';

    if (!isHtmlContentType(contentType)) {
      // A file. Chrome would hand over these same bytes, so the answer is final either way.
      clearTimeout(timer);
      timer = timeoutAfter(remaining());
      let bytes;
      try {
        bytes = await readBounded(response, SCRAPE_LIMITS.fileBytes);
      } catch (error) {
        if (error.message === 'result_too_large') return { body: failure('result_too_large', url, started) };
        return { body: null };
      }
      clearTimeout(timer);
      try {
        const converted = await runConversion(bytes, { contentType, url: finalUrl, formats, pageRange, mainContentOnly }, { timeoutMs: remaining() });
        return { body: logged({ success: true, url, finalUrl, statusCode: status, title: converted.title, formats: converted.formats, isPartial: converted.isPartial, document: converted.document }, started, 'fetched') };
      } catch (error) {
        return { body: failure(codeFor(error, false), url, started, error) };
      }
    }

    let bytes;
    try {
      bytes = await readBounded(response, SCRAPE_LIMITS.documentBytes);
    } catch {
      return { body: null };
    }
    clearTimeout(timer);
    const html = decodeHtml(bytes, contentType);
    const textual = formats.filter((name) => name !== 'bytes');
    let output;
    try {
      // text is always extracted: it decides whether this response is the whole page.
      output = extract(html, finalUrl, { formats: [...new Set([...textual, 'text'])], mainContentOnly });
    } catch {
      return { body: null };
    }
    const textLength = output.text.length;
    const wall = blocked({ status, title: output.title, html, textLength });
    if (!fetchedPageIsComplete({ status, wall, textLength })) return { body: null };
    const outputs = {};
    for (const name of textual) outputs[name] = { requested: true, success: output[name] !== undefined, data: output[name] ?? null };
    if (formats.includes('bytes')) {
      const data = bytes.length <= SCRAPE_LIMITS.bytesFormatBytes ? 'data:' + (contentType.split(';')[0].trim() || 'text/html') + ';base64,' + bytes.toString('base64') : null;
      outputs.bytes = { requested: true, success: data !== null, data };
    }
    return { body: logged({ success: true, url, finalUrl, statusCode: status, title: output.title, formats: outputs, isPartial: Object.values(outputs).some((entry) => !entry.success) }, started, 'fetched') };
  } catch (error) {
    console.log(`[Web Scrape] direct request failed, rendering instead: ${url} (${error?.message || error})`);
    return { body: null };
  } finally {
    clearTimeout(timer);
  }
}

/** The page or file through the shared Chrome: upstream scrape-worker.mjs handleScrape. */
async function scrapeInBrowser({ url, formats, mainContentOnly, waitForMs, pageRange }, guard, started, remaining) {
  scrapeStarted();
  // Set when the guard stops the page itself from going inside (a redirect, or a script
  // navigating the top frame), which Chrome reports only as a generic blocked load.
  let navigationRefused = false;
  let context = null;
  let deadline = false;
  // Closing the context aborts whatever it is doing; the shared browser carries on.
  const timer = setTimeout(() => {
    deadline = true;
    context?.close().catch(() => {});
  }, remaining());
  timer.unref?.();
  try {
    const { extract, blocked, visibleTextLength, isHtmlContentType, detectKind, runConversion } = await pipeline();
    const opened = await openContext();
    context = opened.context;
    if (deadline) throw new Error('scrape_timeout');
    const page = await context.newPage();
    await page.setViewport(SCRAPE_VIEWPORT);
    // Report the browser we actually are. A fixed, years-old version string next to a current
    // engine is one of the cheapest bot signals there is.
    const userAgent = (await opened.browser.userAgent()).replace('HeadlessChrome', 'Chrome');
    await page.setUserAgent(userAgent);
    await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });
    if (guard) {
      // Every request the page makes, not only the first: redirects, frames, images, scripts
      // and fetches. Held until the guard has an answer, so nothing reaches inside first.
      await page.setRequestInterception(true);
      page.on('request', (request) => {
        guard.verdict(request.url()).then(
          (verdict) => {
            if (verdict === 'allow') return request.continue();
            if (verdict === 'deny' && request.isNavigationRequest() && request.frame() === page.mainFrame()) navigationRefused = true;
            return request.abort(verdict === 'deny' ? 'blockedbyclient' : 'namenotresolved');
          },
          () => request.abort('failed'),
        ).catch(() => {}); // the context closed while the answer was pending
      });
    }

    // DOM first, then a bounded settle: waiting for total network silence times out on pages
    // with analytics or long-polling.
    let navigation = null;
    let downloaded = false;
    try {
      navigation = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: Math.min(SCRAPE_LIMITS.navigationMs, remaining()) });
    } catch (error) {
      // Chrome aborts a navigation it hands to its download manager (Word, Excel, zips...).
      if (!/net::ERR_ABORTED/.test(error.message)) throw error;
      downloaded = true;
    }
    const contentType = navigation?.headers()['content-type'] || '';

    if (downloaded || !isHtmlContentType(contentType)) {
      // A file, not a page: convert its bytes instead of rendering them.
      const status = navigation?.status() ?? 0;
      const refused = status ? failureFor(status) : null;
      if (refused) throw new Error(refused);
      let file = null;
      // Chrome keeps the body of files it displays, but may hand back a viewer instead of the
      // file. Use its copy only when it really is the file; otherwise fetch the original.
      if (navigation) {
        try {
          const body = await navigation.buffer();
          if (body?.length && detectKind({ contentType, url: navigation.url(), bytes: body })) {
            file = { bytes: body, contentType, finalUrl: navigation.url(), status };
          }
        } catch {
          /* fetched below */
        }
      }
      file ??= await download(navigation?.url() || url, userAgent, remaining(), guard);
      // The conversion may need the memory more than this page needs the context.
      await context.close().catch(() => {});
      context = null;
      const converted = await runConversion(file.bytes, { contentType: file.contentType, url: file.finalUrl, formats, pageRange, mainContentOnly }, { timeoutMs: remaining() });
      if (deadline) throw new Error('scrape_timeout');
      return logged({ success: true, url, finalUrl: file.finalUrl, statusCode: file.status || status || 200, title: converted.title, formats: converted.formats, isPartial: converted.isPartial, document: converted.document }, started, 'rendered');
    }

    await page.waitForNetworkIdle({ idleTime: 500, timeout: Math.min(6000, remaining()) }).catch(() => {});
    if (waitForMs) await new Promise((resolve) => setTimeout(resolve, Math.min(waitForMs, remaining())));
    const status = navigation?.status() ?? 0;
    if (status === 404 || status === 410) throw new Error('page_not_found');
    const html = await renderedHTML(page);
    const title = await page.title();
    if (Buffer.byteLength(html) > SCRAPE_LIMITS.documentBytes) throw new Error('result_too_large');
    // blocked() reads the visible text length only to clear a captcha marker on a page that
    // has real content. A second full DOM parse is skipped unless that is the question:
    // no marker means the answer cannot depend on the length.
    const wall = { status, title, html };
    const markerDecides = blocked({ ...wall, textLength: 0 }) && !blocked({ ...wall, textLength: Infinity });
    if (blocked({ ...wall, textLength: markerDecides ? visibleTextLength(html) : 0 })) throw new Error('page_blocked');
    if (status >= 500) throw new Error('destination_unavailable');
    if (status >= 400) throw new Error('page_blocked');

    const textual = formats.filter((name) => name !== 'screenshot' && name !== 'bytes');
    const output = textual.length ? extract(html, page.url(), { formats: textual, mainContentOnly }) : { title };
    const outputs = {};
    for (const name of textual) outputs[name] = { requested: true, success: output[name] !== undefined, data: output[name] ?? null };
    if (formats.includes('bytes')) {
      // The page exactly as the server sent it, before any script ran.
      let data = null;
      try {
        const body = await navigation.buffer();
        if (body.length <= SCRAPE_LIMITS.bytesFormatBytes) data = 'data:' + (contentType.split(';')[0].trim() || 'text/html') + ';base64,' + body.toString('base64');
      } catch {
        /* reported as unsuccessful */
      }
      outputs.bytes = { requested: true, success: data !== null, data };
    }
    if (formats.includes('screenshot')) {
      try {
        outputs.screenshot = { requested: true, success: true, data: 'data:image/jpeg;base64,' + (await page.screenshot({ type: 'jpeg', quality: 70, encoding: 'base64' })) };
      } catch {
        outputs.screenshot = { requested: true, success: false, data: null };
      }
    }
    if (deadline) throw new Error('scrape_timeout');
    if (!Object.values(outputs).some((entry) => entry.success)) throw new Error('extraction_failed');
    return logged({ success: true, url, finalUrl: page.url(), statusCode: status, title: output.title || title, formats: outputs, isPartial: Object.values(outputs).some((entry) => !entry.success) }, started, 'rendered');
  } catch (error) {
    return failure(navigationRefused ? 'destination_not_allowed' : codeFor(error, deadline), url, started, error);
  } finally {
    clearTimeout(timer);
    await context?.close().catch(() => {});
    scrapeFinished();
  }
}

function logged(body, started, via) {
  console.log(`[Web Scrape] ok in ${Date.now() - started}ms (${via}): ${body.url}${body.document ? ` (${body.document.type})` : ''}`);
  return body;
}
