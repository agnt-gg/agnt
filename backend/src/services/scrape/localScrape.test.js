import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import { zipSync, strToU8 } from 'fflate';
import { getBestChromePath } from '../../utils/chrome-detector.js';
import {
  scrapeUrl, normalizeScrapeInput, closeScrapeBrowser, scrapeBrowserIsOpen, resetDirectFetch, fetchedPageIsComplete,
  SCRAPE_ERROR_MESSAGES, SCRAPE_VIEWPORT, SCRAPE_CHROME_ARGS, MIN_FETCHED_TEXT, FETCH_FIRST_TIMEOUT_MS,
} from './localScrape.js';

/**
 * The desktop scraper against a local server, in real Chrome. What each case pins came out of
 * a side-by-side run against scrape.agnt.gg's pipeline (2026-10-01), where the old scraper:
 * returned no file content at all (PDF, Word, Excel, CSV, JSON...), flattened tables, lost
 * shadow-DOM code, returned 404 pages and bot walls as content, and reported failures as
 * success. The conversion itself is covered by the hosted suites (upstream.integrity.test.js).
 */
describe('the scrape browser launch', () => {
  it('regression: the window is the page\'s size; on Linux a 1x1 window stalled every screenshot to the 45s deadline', () => {
    expect(SCRAPE_CHROME_ARGS).toContain(`--window-size=${SCRAPE_VIEWPORT.width},${SCRAPE_VIEWPORT.height}`);
    expect(SCRAPE_CHROME_ARGS).toContain('--window-position=-32000,-32000');
    expect(SCRAPE_CHROME_ARGS.some((arg) => arg.startsWith('--headless'))).toBe(false);
  });
});

describe('normalizeScrapeInput', () => {
  it('defaults to markdown only, like the hosted API', () => {
    expect(normalizeScrapeInput({ url: 'example.com' })).toEqual({ url: 'https://example.com/', formats: ['markdown'], mainContentOnly: true, waitForMs: 0, allowLocal: false });
  });

  it('accepts formats as an array, a comma list or an object, in the hosted order', () => {
    for (const formats of [['links', 'markdown'], 'links,markdown', { markdown: true, links: true }]) {
      expect(normalizeScrapeInput({ url: 'https://x.test', formats }).formats).toEqual(['markdown', 'links']);
    }
  });

  it('takes the loose types editors and models send', () => {
    expect(normalizeScrapeInput({ url: 'https://x.test', formats: null, mainContentOnly: 'false', waitForMs: '250', pageRange: 5 }))
      .toMatchObject({ formats: ['markdown'], mainContentOnly: false, waitForMs: 250, pageRange: '5' });
  });

  it('allows any port: it runs as the user, not as a shared cloud worker', () => {
    expect(normalizeScrapeInput({ url: 'https://example.com:8443/app' }).url).toBe('https://example.com:8443/app');
  });

  it('reads allowLocal as editors and models send it; anything else is not a yes', () => {
    expect(normalizeScrapeInput({ url: 'http://localhost:5173/', allowLocal: true }).allowLocal).toBe(true);
    expect(normalizeScrapeInput({ url: 'http://localhost:5173/', allowLocal: 'true' }).allowLocal).toBe(true);
    expect(normalizeScrapeInput({ url: 'http://localhost:5173/', allowLocal: 'false' }).allowLocal).toBe(false);
    expect(normalizeScrapeInput({ url: 'http://localhost:5173/', allowLocal: null }).allowLocal).toBe(false);
    expect(() => normalizeScrapeInput({ url: 'http://localhost:5173/', allowLocal: 'yes' })).toThrow('invalid_request');
    expect(() => normalizeScrapeInput({ url: 'http://localhost:5173/', allowLocal: 1 })).toThrow('invalid_request');
  });

  it.each([
    [{ url: 'file:///C:/Windows/win.ini' }, 'invalid_url'],
    [{ url: 'javascript:alert(1)' }, 'invalid_url'],
    [{ url: '' }, 'invalid_url'],
    [{ url: 'https://x.test', formats: ['pdf'] }, 'invalid_formats'],
    [{ url: 'https://x.test', waitForMs: 60000 }, 'invalid_request'],
    [{ url: 'https://x.test', pageRange: '9-2' }, 'invalid_page_range'],
  ])('refuses %j with %s', (input, code) => {
    expect(() => normalizeScrapeInput(input)).toThrow(code);
  });

  it('has a sentence for every error it can return', () => {
    for (const code of ['invalid_url', 'invalid_formats', 'invalid_request', 'invalid_page_range', 'destination_not_allowed']) expect(SCRAPE_ERROR_MESSAGES[code]).toBeTruthy();
  });
});

// A minimal real PDF with a text layer (the hosted documents suite builds the same shape).
function pdf(lines) {
  const stream = 'BT /F1 12 Tf 14 TL 72 720 Td ' + lines.map((line) => `(${line}) Tj T*`).join(' ') + ' ET';
  const objects = [null,
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`];
  let out = '%PDF-1.4\n';
  const offsets = [];
  for (let i = 1; i < objects.length; i++) { offsets[i] = Buffer.byteLength(out, 'latin1'); out += `${i} 0 obj\n${objects[i]}\nendobj\n`; }
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length}\n0000000000 65535 f \n` + offsets.slice(1).map((o) => String(o).padStart(10, '0') + ' 00000 n \n').join('');
  out += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}

// A minimal real .docx: the three parts Word and mammoth require.
const docx = () => Buffer.from(zipSync({
  '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
  '_rels/.rels': strToU8('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
  'word/document.xml': strToU8('<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Quarterly report</w:t></w:r></w:p><w:p><w:r><w:t>Revenue grew.</w:t></w:r></w:p></w:body></w:document>'),
}));

const ARTICLE = `<!doctype html><html><head><title>Guide</title></head><body>
<nav><a href="/home">Home</a></nav>
<main><h1>Install</h1><p>Read the <a href="/docs/next">next step</a>.</p>
<table><tr><td>Plan</td><td>Price</td></tr><tr><td>Pro</td><td>$15</td></tr></table>
<pre><code class="language-bash">npm install agnt</code></pre>
<mdn-code-example><template shadowrootmode="open"><pre><code class="language-js">const shadow = true;</code></pre></template></mdn-code-example>
</main><footer>Copyright junk</footer></body></html>`;

const ROUTES = {
  '/article': [200, 'text/html; charset=utf-8', ARTICLE],
  '/missing': [404, 'text/html', '<html><body><h1>Not here</h1></body></html>'],
  '/forbidden': [403, 'text/html', '<html><body>Forbidden</body></html>'],
  '/challenge': [200, 'text/html', '<html><head><title>Just a moment...</title></head><body>Checking your browser</body></html>'],
  '/report.pdf': [200, 'application/pdf', pdf(['Attention is all you need', 'Page one text'])],
  '/report.docx': [200, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', docx(), { 'Content-Disposition': 'attachment; filename="report.docx"' }],
  '/data.csv': [200, 'text/csv', 'name,price\n"Pro, yearly",150\nStarter,5\n'],
  '/data.json': [200, 'application/json', '{"name":"agnt","tags":["a","b"]}'],
  '/empty': [200, 'text/html', '<html><body></body></html>'],
};

const chrome = getBestChromePath();

describe.skipIf(!chrome)('scrapeUrl in real Chrome', () => {
  let server;
  let base;
  const hits = [];

  beforeAll(async () => {
    server = http.createServer((request, response) => {
      hits.push(new URL(request.url, 'http://x').pathname);
      const route = ROUTES[new URL(request.url, 'http://x').pathname];
      if (!route) { response.writeHead(500).end(); return; }
      const [status, type, body, headers = {}] = route;
      response.writeHead(status, { 'Content-Type': type, ...headers });
      response.end(body);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    await closeScrapeBrowser();
    await new Promise((resolve) => server.close(resolve));
  });

  it('refuses this computer by default, before a single request reaches it', async () => {
    hits.length = 0;
    for (const url of [`${base}/article`, `${base}/report.pdf`, base.replace('127.0.0.1', 'localhost') + '/article']) {
      expect(await scrapeUrl({ url })).toEqual({ success: false, error: 'destination_not_allowed', message: SCRAPE_ERROR_MESSAGES.destination_not_allowed, url });
    }
    expect(hits).toEqual([]);
  });

  it('a page: markdown with its table, code and shadow-DOM code; navigation and footer dropped', async () => {
    const result = await scrapeUrl({ allowLocal: true, url: `${base}/article` });
    expect(result).toMatchObject({ success: true, statusCode: 200, title: 'Guide', isPartial: false });
    expect(Object.keys(result.formats)).toEqual(['markdown']);
    const markdown = result.formats.markdown.data;
    expect(markdown).toMatch(/^# Install/m);
    expect(markdown).toMatch(/\| Plan \| Price \|\n\| --- \| --- \|\n\| Pro \| \$15 \|/);
    expect(markdown).toContain('```bash\nnpm install agnt\n```');
    expect(markdown).toContain('```js\nconst shadow = true;\n```');
    expect(markdown).toContain(`[next step](${base}/docs/next)`);
    expect(markdown).not.toMatch(/Copyright junk|Home/);
  }, 60000);

  it('returns exactly the formats asked for, from one visit', async () => {
    const result = await scrapeUrl({ allowLocal: true, url: `${base}/article`, formats: ['links', 'code', 'screenshot', 'bytes'] });
    // A failed scrape names its error here, rather than a TypeError on `formats` below.
    expect(result).toMatchObject({ success: true });
    expect(Object.keys(result.formats).sort()).toEqual(['bytes', 'code', 'links', 'screenshot']);
    expect(result.formats.links.data).toEqual([`${base}/home`, `${base}/docs/next`]);
    expect(result.formats.screenshot.data).toMatch(/^data:image\/jpeg;base64,/);
    expect(Buffer.from(result.formats.bytes.data.split(',')[1], 'base64').toString()).toBe(ARTICLE);
  }, 60000);

  it.each([
    ['/missing', 'page_not_found'],
    ['/forbidden', 'page_blocked'],
    ['/challenge', 'page_blocked'],
    ['/empty', 'extraction_failed'],
  ])('%s is a typed failure, never content', async (path, code) => {
    const result = await scrapeUrl({ allowLocal: true, url: base + path });
    expect(result).toEqual({ success: false, error: code, message: SCRAPE_ERROR_MESSAGES[code], url: base + path });
  }, 60000);

  it('an unreachable site is destination_unavailable', async () => {
    const result = await scrapeUrl({ allowLocal: true, url: 'http://127.0.0.1:1/' });
    expect(result.error).toBe('destination_unavailable');
  }, 60000);

  it('a PDF Chrome would show in its viewer comes back as per-page markdown', async () => {
    const result = await scrapeUrl({ allowLocal: true, url: `${base}/report.pdf` });
    expect(result).toMatchObject({ success: true, document: { type: 'pdf', pages: 1 } });
    expect(result.formats.markdown.data).toContain('## Page 1');
    expect(result.formats.markdown.data).toContain('Attention is all you need');
  }, 60000);

  it('a Word file Chrome would only download is fetched and converted', async () => {
    const result = await scrapeUrl({ allowLocal: true, url: `${base}/report.docx` });
    expect(result).toMatchObject({ success: true, document: { type: 'docx' } });
    expect(result.formats.markdown.data).toMatch(/# Quarterly report\n\nRevenue grew\./);
  }, 60000);

  it('data files: CSV becomes a table, JSON a fenced block', async () => {
    const [csv, json] = await Promise.all([scrapeUrl({ allowLocal: true, url: `${base}/data.csv` }), scrapeUrl({ allowLocal: true, url: `${base}/data.json` })]);
    expect(csv.formats.markdown.data).toContain('| Pro, yearly | 150 |');
    expect(json.formats.markdown.data).toBe('```json\n{\n  "name": "agnt",\n  "tags": [\n    "a",\n    "b"\n  ]\n}\n```');
  }, 60000);

  it('runs in parallel on one shared browser, and closes it on request', async () => {
    const results = await Promise.all(Array.from({ length: 6 }, () => scrapeUrl({ allowLocal: true, url: `${base}/article`, formats: ['text'] })));
    expect(results.every((r) => r.success && r.formats.text.data.includes('Install'))).toBe(true);
    expect(scrapeBrowserIsOpen()).toBe(true);
    await closeScrapeBrowser();
    expect(scrapeBrowserIsOpen()).toBe(false);
    // ...and relaunches on demand.
    expect((await scrapeUrl({ allowLocal: true, url: `${base}/article` })).success).toBe(true);
  }, 90000);
});

describe('fetchedPageIsComplete', () => {
  it.each([
    [{ status: 200, wall: false, textLength: MIN_FETCHED_TEXT }, true],
    [{ status: 204, wall: false, textLength: MIN_FETCHED_TEXT }, true],
    [{ status: 200, wall: false, textLength: MIN_FETCHED_TEXT - 1 }, false],
    [{ status: 304, wall: false, textLength: 9999 }, false],
    [{ status: 404, wall: false, textLength: 9999 }, false],
    [{ status: 403, wall: false, textLength: 9999 }, false],
    [{ status: 500, wall: false, textLength: 9999 }, false],
    [{ status: 200, wall: true, textLength: 9999 }, false],
  ])('%j answers the call: %s', (page, expected) => {
    expect(fetchedPageIsComplete(page)).toBe(expected);
  });
});

// A server-rendered page with well over MIN_FETCHED_TEXT characters of main content.
const LONG = `<!doctype html><html><head><title>Handbook</title></head><body><nav><a href="/home">Home</a></nav>
<main><h1>Handbook</h1><p>${'Fetched without a browser. '.repeat(30)}</p></main></body></html>`;
// An app shell: the content exists only once its script has run.
const SHELL = `<!doctype html><html><head><title>App</title></head><body><div id="root"></div>
<script>document.getElementById('root').innerHTML = '<main><h1>Rendered by script</h1><p>' + 'Client text. '.repeat(60) + '</p></main>';</script></body></html>`;
// windows-1252, declared only in a meta tag: curly quotes (0x93, 0x94), an en dash (0x96), é (0xe9).
const LEGACY = Buffer.from(`<html><head><meta charset="windows-1252"><title>Caf\xe9</title></head><body><main><h1>Men\xfa</h1><p>\x93Quoted\x94 \x96 caf\xe9. ${'Plain words for length. '.repeat(30)}</p></main></body></html>`, 'latin1');

const FETCH_ROUTES = {
  '/long': [200, 'text/html; charset=utf-8', LONG],
  '/browser-only': [200, 'text/html; charset=utf-8', LONG],
  '/no-direct': [200, 'text/html; charset=utf-8', LONG],
  '/slow-direct': [200, 'text/html; charset=utf-8', LONG],
  '/shell': [200, 'text/html; charset=utf-8', SHELL],
  '/legacy': [200, 'text/html', LEGACY],
  '/report.pdf': [200, 'application/pdf', pdf(['Attention is all you need'])],
};

describe.skipIf(!chrome)('fetch-first: one plain request when it answers the call, Chrome when it does not', () => {
  // Chrome's own top-level navigation says sec-fetch-mode: navigate; Node's fetch always says cors.
  const visits = [];
  const servers = [];
  let base;
  const visitsTo = (path) => visits.filter((visit) => visit.path === path).map(({ navigation }) => ({ navigation }));

  function handle(request, response) {
    const path = new URL(request.url, 'http://x').pathname;
    const navigation = request.headers['sec-fetch-mode'] === 'navigate';
    visits.push({ path, navigation });
    if (path === '/browser-only' && !navigation) { response.writeHead(403, { 'Content-Type': 'text/html' }).end('<html><body>Forbidden</body></html>'); return; }
    if (path === '/no-direct' && !navigation) { request.socket.destroy(); return; }
    if (path === '/slow-direct' && !navigation) return; // never answers
    const route = FETCH_ROUTES[path];
    if (!route) { response.writeHead(404).end(); return; }
    const [status, type, body] = route;
    response.writeHead(status, { 'Content-Type': type }).end(body);
  }

  async function serve() {
    const server = http.createServer(handle);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const site = {
      base: `http://127.0.0.1:${server.address().port}`,
      close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
    };
    servers.push(site);
    return site;
  }

  beforeAll(async () => {
    base = (await serve()).base;
  });
  beforeEach(() => {
    visits.length = 0;
  });
  afterEach(() => resetDirectFetch());
  afterAll(async () => {
    await closeScrapeBrowser();
    await Promise.all(servers.map((site) => site.close()));
  });

  it('a complete server-rendered page is read with one request and no browser', async () => {
    await closeScrapeBrowser();
    const result = await scrapeUrl({ allowLocal: true, url: `${base}/long` });
    expect(result).toMatchObject({ success: true, url: `${base}/long`, finalUrl: `${base}/long`, statusCode: 200, title: 'Handbook', isPartial: false });
    expect(result).not.toHaveProperty('document');
    expect(result.formats.markdown.data).toMatch(/^# Handbook\n\nFetched without a browser\./);
    expect(result.formats.markdown.data).not.toContain('Home');
    expect(visitsTo('/long')).toEqual([{ navigation: false }]);
    expect(scrapeBrowserIsOpen()).toBe(false);
  }, 60000);

  it('a page its own script fills in is rendered in Chrome', async () => {
    const result = await scrapeUrl({ allowLocal: true, url: `${base}/shell` });
    expect(result).toMatchObject({ success: true, title: 'App' });
    expect(result.formats.markdown.data).toMatch(/^# Rendered by script/);
    expect(visitsTo('/shell')).toEqual([{ navigation: false }, { navigation: true }]);
    expect(scrapeBrowserIsOpen()).toBe(true);
  }, 60000);

  it('a page that refuses the plain request is rendered in Chrome', async () => {
    const result = await scrapeUrl({ allowLocal: true, url: `${base}/browser-only` });
    expect(result).toMatchObject({ success: true, statusCode: 200, title: 'Handbook' });
    expect(visitsTo('/browser-only')).toEqual([{ navigation: false }, { navigation: true }]);
  }, 60000);

  it('a screenshot, or any waitForMs, always uses Chrome', async () => {
    const shot = await scrapeUrl({ allowLocal: true, url: `${base}/long`, formats: ['markdown', 'screenshot'] });
    expect(shot.formats.screenshot.data).toMatch(/^data:image\/jpeg;base64,/);
    const waited = await scrapeUrl({ allowLocal: true, url: `${base}/long`, waitForMs: 1 });
    expect(waited.formats.markdown.data).toMatch(/^# Handbook/);
    expect(visitsTo('/long')).toEqual([{ navigation: true }, { navigation: true }]);
  }, 60000);

  it('a file is fetched and converted without a browser', async () => {
    await closeScrapeBrowser();
    const result = await scrapeUrl({ allowLocal: true, url: `${base}/report.pdf` });
    expect(result).toMatchObject({ success: true, statusCode: 200, document: { type: 'pdf', pages: 1 } });
    expect(result.formats.markdown.data).toContain('Attention is all you need');
    expect(visitsTo('/report.pdf')).toEqual([{ navigation: false }]);
    expect(scrapeBrowserIsOpen()).toBe(false);
  }, 60000);

  it('bytes are the response exactly as the server sent it', async () => {
    await closeScrapeBrowser();
    const result = await scrapeUrl({ allowLocal: true, url: `${base}/long`, formats: ['bytes', 'text'] });
    expect(result).toMatchObject({ success: true, isPartial: false });
    expect(result.formats.bytes.data.startsWith('data:text/html;base64,')).toBe(true);
    expect(Buffer.from(result.formats.bytes.data.split(',')[1], 'base64').toString()).toBe(LONG);
    expect(result.formats.text.data).toMatch(/^Handbook ?Fetched without a browser\./);
    expect(scrapeBrowserIsOpen()).toBe(false);
  }, 60000);

  it('a page that declares its charset only in a meta tag decodes as Chrome decodes it', async () => {
    await closeScrapeBrowser();
    const result = await scrapeUrl({ allowLocal: true, url: `${base}/legacy` });
    expect(result).toMatchObject({ success: true, title: 'Caf\u00e9' });
    expect(result.formats.markdown.data).toMatch(/^# Men\u00fa\n\n\u201cQuoted\u201d \u2013 caf\u00e9\./);
    expect(scrapeBrowserIsOpen()).toBe(false);
  }, 60000);

  it('a plain request that never answers goes to Chrome, inside the deadline', async () => {
    const started = Date.now();
    const result = await scrapeUrl({ allowLocal: true, url: `${base}/slow-direct` });
    const elapsed = Date.now() - started;
    expect(result).toMatchObject({ success: true, title: 'Handbook' });
    expect(elapsed).toBeGreaterThanOrEqual(FETCH_FIRST_TIMEOUT_MS - 50);
    expect(elapsed).toBeLessThan(FETCH_FIRST_TIMEOUT_MS + 15000);
    expect(visitsTo('/slow-direct')).toEqual([{ navigation: false }, { navigation: true }]);
  }, 60000);

  it('a site that drops direct connections but loads in Chrome goes straight to Chrome next time', async () => {
    expect(await scrapeUrl({ allowLocal: true, url: `${base}/no-direct` })).toMatchObject({ success: true, title: 'Handbook' });
    expect(visitsTo('/no-direct')).toEqual([{ navigation: false }, { navigation: true }]);
    expect((await scrapeUrl({ allowLocal: true, url: `${base}/long` })).success).toBe(true);
    expect(visitsTo('/long')).toEqual([{ navigation: true }]);
  }, 60000);

  it('after three sites in a row drop direct connections, every site goes to Chrome', async () => {
    const sites = [await serve(), await serve(), await serve(), await serve()];
    for (const site of sites.slice(0, 3)) expect((await scrapeUrl({ allowLocal: true, url: `${site.base}/no-direct` })).success).toBe(true);
    expect((await scrapeUrl({ allowLocal: true, url: `${sites[3].base}/long` })).success).toBe(true);
    expect(visitsTo('/long')).toEqual([{ navigation: true }]);
  }, 90000);

  it('a direct response from any site resets that count', async () => {
    const [a, b, c, d, e] = [await serve(), await serve(), await serve(), await serve(), await serve()];
    for (const site of [a, b]) expect((await scrapeUrl({ allowLocal: true, url: `${site.base}/no-direct` })).success).toBe(true);
    expect((await scrapeUrl({ allowLocal: true, url: `${c.base}/long` })).success).toBe(true);
    expect((await scrapeUrl({ allowLocal: true, url: `${d.base}/no-direct` })).success).toBe(true);
    visits.length = 0;
    expect((await scrapeUrl({ allowLocal: true, url: `${e.base}/long` })).success).toBe(true);
    expect(visitsTo('/long')).toEqual([{ navigation: false }]);
  }, 90000);
});
