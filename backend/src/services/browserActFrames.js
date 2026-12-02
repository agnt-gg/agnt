/**
 * The documents inside the attached tab, and how to reach each one.
 *
 * Chromium answers Accessibility.getFullAXTree for ONE document. An <iframe>
 * from the same site is another document in the same renderer, reached with a
 * frameId on the tab's own session. An <iframe> from another site runs in its
 * own renderer as a separate target with its own session. A snapshot that
 * asked only the tab saw neither, so a hosted form (a cloud console blade, an
 * embedded checkout, a sign-up widget) read as a page with no controls at all.
 *
 * Cross-site frames are found with Target.setAutoAttach (flattened). It reports
 * the frames that exist now and every one created later, and it is repeated
 * inside each frame so nested ones are found too.
 *
 * Input stays on the tab: Chromium routes a mouse event to the frame under the
 * point and a key event to the focused frame. Only DOM work (box, focus,
 * resolve) goes to a frame's own session, and a cross-site frame's boxes are
 * relative to that frame, so each enclosing <iframe>'s position is added.
 * Same-renderer frames already report boxes in the tab's coordinates.
 */

/** Documents walked per snapshot, read or wait: a page full of ad frames stays bounded. */
export const MAX_FRAME_DOCUMENTS = 25;

const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true };
/** Only frames: without a filter Chromium also attaches workers nobody reads. */
const FRAME_FILTER = [{ type: 'iframe' }, { exclude: true }];

function autoAttach(driver, sessionId) {
  const { connection } = driver;
  return connection.send('Target.setAutoAttach', { ...AUTO_ATTACH, filter: FRAME_FILTER }, sessionId)
    // Chromium before the filter parameter refuses the whole call; attach unfiltered.
    .catch(() => connection.send('Target.setAutoAttach', AUTO_ATTACH, sessionId))
    .catch(() => { /* a backend without Target auto-attach still drives the top document */ });
}

/**
 * Start following the tab's cross-site frames. Called on every attach; a tab
 * switch starts over, since the frames belong to the old tab.
 */
export async function enableFrameTracking(driver) {
  if (driver.frameListener) driver.connection.offEvent(driver.frameListener);
  driver.frameSessions = new Map();
  driver.preparedSessions = new Set();
  driver.isolatedContexts = new Map();

  const listener = (message) => {
    const p = message.params || {};
    if (message.method === 'Target.attachedToTarget') {
      const parentSessionId = message.sessionId;
      if (p.targetInfo?.type !== 'iframe' || !p.sessionId) return;
      if (parentSessionId !== driver.sessionId && !driver.frameSessions.has(parentSessionId)) return;
      driver.frameSessions.set(p.sessionId, {
        sessionId: p.sessionId,
        targetId: p.targetInfo.targetId,
        url: p.targetInfo.url || '',
        parentSessionId,
      });
      autoAttach(driver, p.sessionId);
    } else if (message.method === 'Target.detachedFromTarget' && p.sessionId) {
      driver.frameSessions.delete(p.sessionId);
      driver.preparedSessions.delete(p.sessionId);
      for (const key of [...driver.isolatedContexts.keys()]) {
        if (key.startsWith(`${p.sessionId}\u0000`)) driver.isolatedContexts.delete(key);
      }
    }
  };
  driver.frameListener = listener;
  driver.connection.onEvent(listener);
  await autoAttach(driver, driver.sessionId);
}

/** DOM and accessibility on for a session, once. */
export async function ensureSessionReady(driver, sessionId) {
  if (driver.preparedSessions?.has(sessionId)) return;
  await driver.connection.send('Accessibility.enable', {}, sessionId).catch(() => {});
  await driver.connection.send('DOM.enable', {}, sessionId).catch(() => {});
  driver.preparedSessions?.add(sessionId);
}

/**
 * Every document in the tab, top document first, then frames in document
 * order. Each is `{ sessionId, frameId, url, owners }`: frameId is null for the
 * root document of its session; owners are the cross-site <iframe> elements
 * enclosing it, outermost first, as `{ sessionId, frameId }` of the parent.
 */
export async function frameDocuments(driver) {
  const documents = [];
  await walkSession(driver, driver.sessionId, [], documents, driver.lastState?.url || '');
  return documents;
}

async function walkSession(driver, sessionId, owners, documents, fallbackUrl) {
  if (documents.length >= MAX_FRAME_DOCUMENTS) return;
  const tree = await driver.connection.send('Page.getFrameTree', {}, sessionId)
    .then((reply) => reply?.frameTree || null, () => null);
  const remoteChildren = [...(driver.frameSessions?.values() || [])].filter((f) => f.parentSessionId === sessionId);
  const remoteByFrameId = new Map(remoteChildren.map((f) => [f.targetId, f]));
  const walked = new Set();

  const walkFrame = async (node, isRoot) => {
    if (documents.length >= MAX_FRAME_DOCUMENTS || !node?.frame) return;
    const remote = isRoot ? null : remoteByFrameId.get(node.frame.id);
    if (remote) {
      walked.add(remote.sessionId);
      await walkSession(driver, remote.sessionId, [...owners, { sessionId, frameId: node.frame.id }], documents, remote.url);
      return;
    }
    documents.push({ sessionId, frameId: isRoot ? null : node.frame.id, url: node.frame.url || '', owners });
    for (const child of node.childFrames || []) {
      // eslint-disable-next-line no-await-in-loop -- document order is the snapshot order.
      await walkFrame(child, false);
    }
  };

  if (tree) await walkFrame(tree, true);
  else documents.push({ sessionId, frameId: null, url: fallbackUrl, owners });

  // A cross-site frame missing from its parent's tree is still the parent's.
  for (const remote of remoteChildren) {
    if (walked.has(remote.sessionId)) continue;
    // eslint-disable-next-line no-await-in-loop
    await walkSession(driver, remote.sessionId, [...owners, { sessionId, frameId: remote.targetId }], documents, remote.url);
  }
}

/** A short, readable label for a frame: origin and path, no query string. */
export function frameLabel(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`.slice(0, 120);
  } catch {
    return String(url || 'about:blank').slice(0, 120);
  }
}

/** A ref's frame must still be attached; a frame that navigated away or closed took its nodes with it. */
export function assertFrameAlive(driver, target) {
  if (target.sessionId === driver.sessionId || driver.frameSessions?.has(target.sessionId)) return;
  throw new Error('That element was inside a frame that has since navigated or closed. Take a new snapshot.');
}

/**
 * Scroll each enclosing cross-site <iframe> into view, outermost first, and
 * return the owner elements so their positions can be read once scrolling
 * has settled.
 */
export async function revealFrameOwners(driver, owners = []) {
  const elements = [];
  for (const owner of owners) {
    // eslint-disable-next-line no-await-in-loop -- each frame sits inside the previous one.
    const reply = await driver.connection.send('DOM.getFrameOwner', { frameId: owner.frameId }, owner.sessionId)
      .catch(() => null);
    if (!reply?.backendNodeId) {
      throw new Error('The frame holding that element is no longer on the page. Take a new snapshot.');
    }
    // eslint-disable-next-line no-await-in-loop
    await driver.connection.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: reply.backendNodeId }, owner.sessionId)
      .catch(() => { /* already visible, or an older Chromium */ });
    elements.push({ backendNodeId: reply.backendNodeId, sessionId: owner.sessionId });
  }
  return elements;
}

/** Where the innermost frame's content starts, in the tab's coordinates. */
export async function frameOrigin(driver, ownerElements = []) {
  let x = 0;
  let y = 0;
  for (const element of ownerElements) {
    // eslint-disable-next-line no-await-in-loop
    const box = await driver.connection.send('DOM.getBoxModel', { backendNodeId: element.backendNodeId }, element.sessionId)
      .catch(() => null);
    if (!box?.model) {
      throw new Error('The frame holding that element is hidden or zero-sized, so it cannot be acted on.');
    }
    x += box.model.content[0];
    y += box.model.content[1];
  }
  return { x, y };
}

/**
 * Evaluate an expression in one document. A session's root document uses the
 * session's default context; a same-renderer child frame gets an isolated
 * world, which reads the same DOM without Runtime.enable.
 */
export async function evaluateInDocument(driver, doc, expression) {
  const run = (contextId) => driver.connection.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    ...(contextId ? { contextId } : {}),
  }, doc.sessionId);

  if (!doc.frameId) {
    const res = await run(null);
    return res?.exceptionDetails ? undefined : res?.result?.value;
  }
  const key = `${doc.sessionId}\u0000${doc.frameId}`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let contextId = driver.isolatedContexts?.get(key);
    if (!contextId) {
      // eslint-disable-next-line no-await-in-loop
      const world = await driver.connection.send('Page.createIsolatedWorld', { frameId: doc.frameId, worldName: 'agnt-browser-read' }, doc.sessionId);
      contextId = world?.executionContextId;
      if (!contextId) return undefined;
      driver.isolatedContexts?.set(key, contextId);
    }
    try {
      // eslint-disable-next-line no-await-in-loop
      const res = await run(contextId);
      return res?.exceptionDetails ? undefined : res?.result?.value;
    } catch (err) {
      // The frame navigated and its world went with it: make a new one, once.
      driver.isolatedContexts?.delete(key);
      if (attempt === 1) throw err;
    }
  }
  return undefined;
}

/** The frames below the top document, each with what the expression returned there. */
export async function evaluateInFrames(driver, expression) {
  const documents = (await frameDocuments(driver)).slice(1);
  const results = [];
  for (const doc of documents) {
    // eslint-disable-next-line no-await-in-loop -- bounded by MAX_FRAME_DOCUMENTS.
    const value = await evaluateInDocument(driver, doc, expression).catch(() => undefined);
    results.push({ doc, value });
  }
  return results;
}
