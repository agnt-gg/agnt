export const queues = new Map();
import { CdpConnection, attachToPage } from './cdpConnection.js';
import { BLOCK_PROBE_EXPRESSION, classifyBlockPage, blockedHint } from './browserBlockDetection.js';
import { LOGIN_PROBE_EXPRESSION, classifyLoginPage, signInHint } from './browserLoginDetection.js';
import { enableFrameTracking } from './browserActFrames.js';
import {
  setActiveTarget, getActiveTarget, scopeFor, visiblePages, claimTab,
} from './browserActiveTarget.js';

/**
 * (user, scope) -> live driver session. The ref map is the agent's working
 * memory, so it belongs to ONE conversation's tab: keyed by user alone, a
 * second conversation's snapshot replaced the first's refs mid-task and both
 * drove whichever tab was attached last. The scope is the conversation's lane
 * for the launched browser, or the endpoint for anything else
 * (browserActiveTarget.scopeFor), which is exactly the old behaviour there.
 */
const drivers = new Map();
const driverKey = (userId, scope) => `${userId}\u0000${scope}`;

function closeDriver(key) {
  const driver = drivers.get(key);
  if (!driver) return;
  drivers.delete(key);
  try { driver.connection.close(); } catch { /* already gone */ }
}

/**
 * Forget a user's driver(s); the next verb reconnects from scratch.
 * With a scope, only that one; without, every driver the user holds.
 */
export function dropDriver(userId, scope = undefined) {
  if (scope !== undefined) { closeDriver(driverKey(userId, scope)); return; }
  for (const [key, driver] of [...drivers]) {
    if (driver.userId === userId) closeDriver(key);
  }
}

/** A conversation's lane closed: drop whatever driver was working in it. */
export function dropDriversForScope(scope) {
  for (const [key, driver] of [...drivers]) {
    if (driver.scope === scope) closeDriver(key);
  }
}

/** Is a verb running or queued in this scope? A lane is never closed under one. */
export function isScopeBusy(scope) {
  for (const key of queues.keys()) {
    if (key.endsWith(`\u0000${scope}`)) return true;
  }
  return false;
}

/** Test seam, and the shutdown path. */
export function _resetDrivers() {
  for (const key of [...drivers.keys()]) closeDriver(key);
  queues.clear();
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Commands that make the browser DO something, with the budget each needs.
 *
 * The connection's default is five seconds, which is right for reading a
 * property and wrong for anything that loads a page or walks a whole DOM. A
 * cold first navigation, a big accessibility tree, opening a tab — all of them
 * routinely exceed it on a machine that is also running a build, and the
 * failure reads as "timed out", drops the session, and looks like a broken
 * browser instead of a slow one.
 */
// DevToolsActivePort can appear before a cold browser services WebSocket
// upgrades promptly. CI reproduced a four-second first-connect timeout while
// later connections succeeded. Budget connection startup separately: no action
// has been sent, and no failed navigation or click is retried.
const CONNECT_TIMEOUT_MS = 15000;
const NAVIGATE_TIMEOUT_MS = 30000;
const TREE_TIMEOUT_MS = 20000;
const TAB_TIMEOUT_MS = 15000;

/** Ring-buffer size for console / errors / requests. Enough to debug, bounded so a chatty page cannot grow memory. */
const LOG_CAP = 200;
/** Snapshot budget when one is returned as a side effect of another verb. */
const INLINE_SNAPSHOT_CHARS = 4000;
/** Identical (verb, params, result) this many times in a row → refuse. */
const LOOP_REPEATS = 3;

function pushCapped(list, item) {
  list.push(item);
  if (list.length > LOG_CAP) list.splice(0, list.length - LOG_CAP);
}

/**
 * Subscribe to the page-side events that make the driver self-debuggable and
 * dialog-safe. All best-effort: a backend that lacks a domain (the Electron
 * bridge forwards whatever webContents.debugger supports) still gets verbs.
 */
async function enableObservers(driver) {
  const { connection, sessionId } = driver;
  // NOT Runtime.enable — see ensureRuntimeObservers. The listener below still
  // handles Runtime events; they simply do not flow until it is enabled.
  driver.runtimeEnabled = false;
  await connection.send('Network.enable', {}, sessionId).catch(() => {});

  // Tab switches re-enable observers for a new session. Remove the old
  // listener first or each event is recorded once per tab visited.
  if (driver.observerListener) connection.offEvent(driver.observerListener);
  const observerListener = (message) => {
    // Flattened CDP events carry sessionId; Electron bridge events do not.
    if (message.sessionId && message.sessionId !== driver.sessionId) return;
    const p = message.params || {};
    switch (message.method) {
      case 'Runtime.consoleAPICalled':
        pushCapped(driver.console, {
          level: p.type || 'log',
          text: (p.args || []).map((a) => (a.value !== undefined ? String(a.value) : (a.description || a.type || ''))).join(' ').slice(0, 500),
          at: Date.now(),
        });
        if (p.type === 'error') {
          pushCapped(driver.errors, { text: driver.console[driver.console.length - 1].text, source: 'console', at: Date.now() });
        }
        break;
      case 'Runtime.exceptionThrown': {
        const d = p.exceptionDetails || {};
        pushCapped(driver.errors, {
          text: (d.exception?.description || d.text || 'uncaught exception').slice(0, 500),
          source: 'exception',
          url: d.url || null,
          line: d.lineNumber ?? null,
          at: Date.now(),
        });
        break;
      }
      case 'Network.requestWillBeSent':
        pushCapped(driver.requests, {
          id: p.requestId,
          method: p.request?.method || 'GET',
          url: (p.request?.url || '').slice(0, 300),
          type: p.type || null,
          status: null,
          failed: null,
          at: Date.now(),
        });
        break;
      case 'Network.responseReceived': {
        const r = driver.requests.find((x) => x.id === p.requestId);
        if (r) { r.status = p.response?.status ?? null; r.mimeType = p.response?.mimeType || null; }
        // The main frame's document status, for block detection. The main
        // frame's id is the target id; the Electron bridge sends no frameId.
        if (p.type === 'Document' && (!p.frameId || p.frameId === driver.targetId)) {
          driver.documentStatus = p.response?.status ?? null;
        }
        break;
      }
      case 'Network.loadingFailed': {
        const r = driver.requests.find((x) => x.id === p.requestId);
        if (r) r.failed = p.errorText || 'failed';
        break;
      }
      case 'Page.javascriptDialogOpening':
        driver.dialog = { type: p.type || 'alert', message: p.message || '', defaultPrompt: p.defaultPrompt ?? null, url: p.url || null };
        break;
      case 'Page.javascriptDialogClosed':
        driver.dialog = null;
        break;
      default:
    }
  };
  driver.observerListener = observerListener;
  connection.onEvent(observerListener);
}

/**
 * Turn on console/exception capture for the current tab, on first need.
 *
 * Runtime.enable is a known automation fingerprint, so it is not sent at
 * connect. Enabling late loses little: Chrome replays the console messages
 * and exceptions it stored for the page. Once on, it stays on for that tab.
 */
async function ensureRuntimeObservers(driver) {
  if (driver.runtimeEnabled) return;
  await driver.connection.send('Runtime.enable', {}, driver.sessionId).catch(() => {});
  driver.runtimeEnabled = true;
}

async function driverFor(userId, cdpUrl, scope) {
  const key = driverKey(userId, scope);
  const existing = drivers.get(key);
  if (existing && existing.cdpUrl === cdpUrl && !existing.connection.closed) return existing;
  closeDriver(key);

  const connection = await new CdpConnection(cdpUrl).connect({ timeoutMs: CONNECT_TIMEOUT_MS });
  // Resume the tab the agent was last in, if a reconnect lost the driver —
  // and only ever a tab this scope may see.
  const { sessionId, targetId } = await attachToPage(connection, getActiveTarget(scope), { scope });
  setActiveTarget(scope, targetId);
  const driver = {
    userId,
    scope,
    cdpUrl,
    connection,
    sessionId,
    targetId,
    refs: new Map(),
    refUrl: null,
    /** backendDOMNodeIds seen by the previous snapshot of the same URL — for `[new]` marks. */
    seenNodes: new Set(),
    /** Cross-site frame sessions of this tab, and per-session setup (browserActFrames). */
    frameSessions: new Map(),
    preparedSessions: new Set(),
    isolatedContexts: new Map(),
    frameListener: null,
    console: [],
    errors: [],
    requests: [],
    dialog: null,
    lastState: { url: null, title: null },
    /** Rolling (verb, params, result) fingerprints for the loop guard. */
    history: [],
    observerListener: null,
    runtimeEnabled: false,
    /** HTTP status of the main frame's last document response. */
    documentStatus: null,
    /** Where the synthetic pointer last was; a real mouse moves from there. */
    pointer: null,
  };
  connection.onEvent((message) => {
    if (message.method === '__closed' && drivers.get(key) === driver) drivers.delete(key);
  });
  drivers.set(key, driver);

  await connection.send('Page.enable', {}, sessionId);
  await clearOrphanDialog(driver);
  await connection.send('DOM.enable', {}, sessionId);
  await connection.send('DOM.getDocument', { depth: 0 }, sessionId).catch(() => {});
  await enableObservers(driver);
  await enableFrameTracking(driver);
  return driver;
}

/**
 * A dialog opened BEFORE this driver connected is invisible to it — CDP does
 * not replay javascriptDialogOpening — and it blocks Page.navigate, Runtime
 * and DOM until a person dismisses a box nobody can see. MEASURED: a re-adopted
 * hidden Chromium with an alert() left over from a previous session timed out
 * on the very first navigate. Dismissing blindly is safe: with no dialog open
 * Chromium answers "No dialog is showing" and nothing happens.
 */
async function clearOrphanDialog(driver) {
  const cleared = await driver.connection
    .send('Page.handleJavaScriptDialog', { accept: false }, driver.sessionId)
    .then(() => true, () => false);
  if (cleared) driver.clearedOrphanDialog = true;
}

/** Re-point an existing driver at another target (tab). Refs and buffers belong to the old page. */
async function attachDriverTo(driver, targetId) {
  const { sessionId } = await driver.connection.send('Target.attachToTarget', { targetId, flatten: true });
  if (!sessionId) throw new Error('the browser refused a page session for that tab');
  driver.sessionId = sessionId;
  driver.targetId = targetId;
  setActiveTarget(driver.scope, targetId);
  driver.refs.clear();
  driver.refUrl = null;
  driver.seenNodes = new Set();
  driver.dialog = null;
  driver.console = [];
  driver.errors = [];
  driver.requests = [];
  driver.documentStatus = null;
  driver.pointer = null;
  await driver.connection.send('Page.enable', {}, sessionId).catch(() => {});
  await driver.connection.send('DOM.enable', {}, sessionId).catch(() => {});
  await driver.connection.send('DOM.getDocument', { depth: 0 }, sessionId).catch(() => {});
  await enableObservers(driver);
  await enableFrameTracking(driver);
}

async function evaluate(driver, expression) {
  if (driver.dialog) {
    // Runtime.evaluate blocks for the life of a JS dialog. Refusing here turns
    // a 5s timeout three verbs later into an immediate, named blocker.
    throw new Error(`The page is showing a ${driver.dialog.type} dialog ("${driver.dialog.message.slice(0, 120)}"). `
      + 'Nothing can run until it is handled — use action="dialog" with accept=true or false.');
  }
  const res = await driver.connection.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
  }, driver.sessionId);
  if (res?.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description || 'the page threw while reading state');
  }
  return res?.result?.value;
}

/** Where the page is right now — returned by every verb so the agent never guesses. */
async function pageState(driver) {
  if (driver.dialog) return { ...driver.lastState, blockedByDialog: driver.dialog };
  const raw = await evaluate(driver, 'JSON.stringify({ url: location.href, title: document.title })')
    .catch(() => null);
  try {
    const state = JSON.parse(raw);
    driver.lastState = state;
    return state;
  } catch {
    return { url: null, title: null };
  }
}

/**
 * Wait for a navigation to settle, by polling rather than by event.
 *
 * The initial pause is load-bearing: for the first moments after Page.navigate
 * returns, `document.readyState` still answers for the page being LEFT.
 * A page that never finishes is not a failed action — the caller gets
 * whatever exists at the deadline and can snapshot it.
 */
async function waitForLoad(driver, timeoutMs = 12000) {
  await sleep(300);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (driver.dialog) return;
    // eslint-disable-next-line no-await-in-loop -- this IS the polling loop.
    const state = await evaluate(driver, 'document.readyState').catch(() => null);
    if (state === 'complete' || state === 'interactive') return;
    // eslint-disable-next-line no-await-in-loop
    await sleep(250);
  }
}


export { sleep, drivers, driverKey, closeDriver, CONNECT_TIMEOUT_MS, NAVIGATE_TIMEOUT_MS, TREE_TIMEOUT_MS, TAB_TIMEOUT_MS, LOG_CAP, INLINE_SNAPSHOT_CHARS, LOOP_REPEATS, pushCapped, enableObservers, ensureRuntimeObservers, driverFor, clearOrphanDialog, attachDriverTo, evaluate, pageState, waitForLoad };
