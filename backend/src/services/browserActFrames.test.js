import { describe, it, expect } from 'vitest';
import {
  MAX_FRAME_DOCUMENTS, enableFrameTracking, frameDocuments, frameLabel, assertFrameAlive, frameOrigin,
} from './browserActFrames.js';

/** A connection whose replies come from a table keyed by `${method}@${sessionId}`. */
function fakeConnection(replies = {}) {
  const listeners = new Set();
  const sent = [];
  return {
    sent,
    onEvent: (fn) => listeners.add(fn),
    offEvent: (fn) => listeners.delete(fn),
    emit: (message) => { for (const fn of listeners) fn(message); },
    send: async (method, params = {}, sessionId) => {
      sent.push({ method, params, sessionId });
      const reply = replies[`${method}@${sessionId}`] ?? replies[method];
      if (reply instanceof Error) throw reply;
      return typeof reply === 'function' ? reply(params) : (reply ?? {});
    },
  };
}

const node = (id, url, childFrames = []) => ({ frame: { id, url }, childFrames });

async function trackedDriver(replies) {
  const connection = fakeConnection(replies);
  const driver = { connection, sessionId: 'TOP', lastState: { url: 'https://host.example/' } };
  await enableFrameTracking(driver);
  return driver;
}

describe('frame tracking', () => {
  it('records cross-site frames of this tab and their nested frames, and forgets detached ones', async () => {
    const driver = await trackedDriver();
    const attach = (parent, child, type = 'iframe') => driver.connection.emit({
      method: 'Target.attachedToTarget',
      sessionId: parent,
      params: { sessionId: child, targetInfo: { type, targetId: `T-${child}`, url: `https://${child}.example/` } },
    });
    attach('TOP', 'A');
    attach('A', 'B');
    attach('TOP', 'W', 'worker');
    attach('ELSEWHERE', 'C');
    expect([...driver.frameSessions.keys()]).toEqual(['A', 'B']);
    expect(driver.frameSessions.get('B').parentSessionId).toBe('A');

    driver.connection.emit({ method: 'Target.detachedFromTarget', sessionId: 'TOP', params: { sessionId: 'A' } });
    expect(driver.frameSessions.has('A')).toBe(false);
  });

  it('falls back to unfiltered auto-attach when the browser refuses the filter', async () => {
    let calls = 0;
    const driver = await trackedDriver({
      'Target.setAutoAttach': (params) => {
        calls += 1;
        if (params.filter) throw new Error('Invalid parameters');
        return {};
      },
    });
    expect(calls).toBe(2);
    expect(driver.connection.sent.filter((s) => s.method === 'Target.setAutoAttach').map((s) => Boolean(s.params.filter)))
      .toEqual([true, false]);
  });
});

describe('frameDocuments', () => {
  it('walks documents in order: top, same-renderer frames, then cross-site frames with their owner chain', async () => {
    const driver = await trackedDriver({
      'Page.getFrameTree@TOP': { frameTree: node('TOP', 'https://host.example/', [node('SAME', 'https://host.example/inner'), node('T-A', 'https://form.example/')]) },
      'Page.getFrameTree@A': { frameTree: node('T-A', 'https://form.example/', [node('A-CHILD', 'https://form.example/sub')]) },
    });
    driver.frameSessions.set('A', { sessionId: 'A', targetId: 'T-A', url: 'https://form.example/', parentSessionId: 'TOP' });

    const docs = await frameDocuments(driver);
    expect(docs.map((d) => [d.sessionId, d.frameId, d.url])).toEqual([
      ['TOP', null, 'https://host.example/'],
      ['TOP', 'SAME', 'https://host.example/inner'],
      ['A', null, 'https://form.example/'],
      ['A', 'A-CHILD', 'https://form.example/sub'],
    ]);
    expect(docs[2].owners).toEqual([{ sessionId: 'TOP', frameId: 'T-A' }]);
    expect(docs[1].owners).toEqual([]);
  });

  it('keeps a cross-site frame its parent tree does not list', async () => {
    const driver = await trackedDriver({
      'Page.getFrameTree@TOP': { frameTree: node('TOP', 'https://host.example/') },
    });
    driver.frameSessions.set('A', { sessionId: 'A', targetId: 'T-A', url: 'https://form.example/', parentSessionId: 'TOP' });
    const docs = await frameDocuments(driver);
    expect(docs.map((d) => d.sessionId)).toEqual(['TOP', 'A']);
    // No frame tree in that session: its address comes from the attach event.
    expect(docs[1].url).toBe('https://form.example/');
  });

  it('is only the top document when the backend has no frame tree', async () => {
    const driver = await trackedDriver({ 'Page.getFrameTree': new Error('not supported') });
    expect(await frameDocuments(driver)).toEqual([{ sessionId: 'TOP', frameId: null, url: 'https://host.example/', owners: [] }]);
  });

  it('stops at the document cap on a page full of frames', async () => {
    const many = Array.from({ length: MAX_FRAME_DOCUMENTS * 2 }, (_, i) => node(`F${i}`, `https://ads.example/${i}`));
    const driver = await trackedDriver({ 'Page.getFrameTree@TOP': { frameTree: node('TOP', 'https://host.example/', many) } });
    expect(await frameDocuments(driver)).toHaveLength(MAX_FRAME_DOCUMENTS);
  });
});

describe('acting through frames', () => {
  it('adds each enclosing frame\u2019s content origin', async () => {
    const boxes = { 1: [10, 20], 2: [5, 7] };
    const driver = await trackedDriver({
      'DOM.getBoxModel': ({ backendNodeId }) => ({ model: { content: [...boxes[backendNodeId], 0, 0, 0, 0, 0, 0] } }),
    });
    expect(await frameOrigin(driver, [{ backendNodeId: 1, sessionId: 'TOP' }, { backendNodeId: 2, sessionId: 'A' }])).toEqual({ x: 15, y: 27 });
    expect(await frameOrigin(driver, [])).toEqual({ x: 0, y: 0 });
  });

  it('refuses a ref whose frame has gone, with a next step', async () => {
    const driver = await trackedDriver();
    expect(() => assertFrameAlive(driver, { sessionId: 'TOP' })).not.toThrow();
    expect(() => assertFrameAlive(driver, { sessionId: 'GONE' })).toThrow(/Take a new snapshot/);
  });

  it('labels a frame by origin and path, without its query string', () => {
    expect(frameLabel('https://portal.example/blade/form?token=abc&x=1')).toBe('https://portal.example/blade/form');
    expect(frameLabel('')).toBe('about:blank');
  });
});
