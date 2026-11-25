/**
 * A stand-in AGNT for tests: a real HTTP server on port 0 that answers the
 * routes a test declares and records every request it receives.
 */
import http from 'node:http';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function startFakeAgnt(routes = {}) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://fake.agnt');
    const entry = {
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      body: raw ? JSON.parse(raw) : undefined,
      authorization: req.headers.authorization,
    };
    requests.push(entry);
    const handler = routes[`${req.method} ${url.pathname}`];
    if (!handler) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: `No route ${req.method} ${url.pathname}` }));
      return;
    }
    await handler(entry, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    routes,
    sent: (method, path) => requests.filter((request) => request.method === method && request.path === path),
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}

export const json = (body, status = 200) => (request, res) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

/** Streams `[event, data]` pairs as SSE; `holdOpen` leaves the stream running. */
export const sse = (events, { delayMs = 0, holdOpen = false } = {}) => async (request, res) => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.flushHeaders();
  for (const [event, data] of events) {
    if (delayMs) await sleep(delayMs);
    if (res.destroyed) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }
  if (!holdOpen) res.end();
};
