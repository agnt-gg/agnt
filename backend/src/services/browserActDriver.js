/**
 * Deterministic browser verbs over CDP — how the fast browser agents work.
 *
 * ---------------------------------------------------------------------------
 * WHY VERBS, NOT A NESTED AGENT AND NOT GENERATED CODE
 * ---------------------------------------------------------------------------
 * Every fast browser agent shipping today — Grok's bot, ChatGPT's Atlas/agent,
 * OpenClaw, Playwright MCP, Vercel's agent-browser — converged on the same
 * design, and it is none of the things we were doing:
 *
 *   - THE CALLING AGENT IS THE LOOP. No second model. The agent calls
 *     snapshot -> click(@e2) -> type(@e5) as ordinary tool calls, and the
 *     reasoning happens in the model that is already running.
 *
 *   - THE AGENT SEES AN ACCESSIBILITY TREE, NOT PIXELS. A page as
 *     `@e2 button "Sign In"` is 2-5KB of text with stable handles to act on.
 *
 *   - ACTIONS ARE MILLISECONDS OF CDP. Every verb here is one or two protocol
 *     commands against a browser that is already open.
 *
 * ---------------------------------------------------------------------------
 * WHAT SEPARATES "WORKS" FROM "WORKS REALLY WELL" (measured against OpenClaw)
 * ---------------------------------------------------------------------------
 * The core loop above is table stakes. The agents users praise close four
 * gaps around it, and each one is here:
 *
 *   ROUND TRIPS.   navigate returns the loaded page's snapshot; any verb that
 *                  changes the URL returns a fresh one with `navigated: true`.
 *                  The model spends one turn where it used to spend two.
 *   BLOCKERS.      A JS dialog used to hang Runtime.evaluate until the 5s
 *                  command timeout and surface as "timed out" three verbs
 *                  later. Now it is an event, every verb reports
 *                  `blockedByDialog`, and `dialog` clears it. A click that
 *                  spawns a tab reports `newTab` instead of silently acting on
 *                  the wrong one.
 *   SELF-DEBUG.    console / errors / requests ring buffers so an agent
 *                  iterating on a frontend can see WHY the page broke.
 *                  Runtime.enable is sent only when console/errors is first
 *                  asked for: bot protection (PerimeterX) detects it, and
 *                  MEASURED on zillow.com it was the difference between
 *                  blocked 3/3 and served 3/3. Chrome replays the console
 *                  messages it kept when Runtime is enabled late.
 *   LOOKS HUMAN.   Clicks travel a short eased path and hold the button for a
 *                  moment; short text is typed as keystrokes. A pointer that
 *                  teleports and text that appears whole are both bot tells.
 *   BLOCKS.        A navigation that lands on a bot-protection wall is
 *                  reloaded once (Reddit's first-hit challenge clears that
 *                  way) and otherwise reported as `blocked`, by vendor, so
 *                  the agent stops retrying a page it cannot have.
 *   LOOPS.         The same (verb, params, result) three times in a row is
 *                  refused with a "stop and report" hint — a stuck agent
 *                  otherwise burns tokens until the step ceiling.
 *
 * Everything is session-scoped CDP, so the same verbs drive the Browser
 * widget (through electron/CdpBridge.js), a launched hidden Chromium, and any
 * attached Chrome without a branch anywhere. The one browser-level family,
 * Target.*, is what tabs use; the bridge answers it for its single tab and
 * refuses createTarget with a message the agent can act on.
 *
 * ---------------------------------------------------------------------------
 * REFS ARE A CONTRACT WITH AN EXPIRY
 * ---------------------------------------------------------------------------
 * A snapshot assigns @e1..@eN to interactive nodes in the tab and in its
 * frames (browserActFrames), and remembers each one's CDP backendDOMNodeId with
 * the session it came from. Those ids belong to the DOCUMENT: after a navigation the
 * same number either dangles or names a different element, so acting on a ref
 * from a page that is gone is refused, not attempted. Because navigating verbs
 * now return an inline snapshot, the refs the agent holds are usually fresh.
 *
 * ---------------------------------------------------------------------------
 * WEB CONTENT IS DATA, NOT INSTRUCTIONS
 * ---------------------------------------------------------------------------
 * Snapshot, read, console and request text come from a page nobody here
 * controls. It is fenced so the model can tell "the page said" from "the user
 * said". The fence is text, not a guarantee — but it is the same mitigation
 * every praised agent ships, and its absence was the one security gap found
 * in the comparison.
 */

import { BLOCK_PROBE_EXPRESSION, classifyBlockPage, blockedHint } from './browserBlockDetection.js';
import { LOGIN_PROBE_EXPRESSION, classifyLoginPage, signInHint } from './browserLoginDetection.js';
import { setActiveTarget, scopeFor, visiblePages, claimTab } from './browserActiveTarget.js';
import {
  drivers, driverKey, queues, sleep, closeDriver, dropDriver, dropDriversForScope, isScopeBusy, _resetDrivers,
  NAVIGATE_TIMEOUT_MS, TREE_TIMEOUT_MS, TAB_TIMEOUT_MS, INLINE_SNAPSHOT_CHARS,
  enableObservers, ensureRuntimeObservers, driverFor, clearOrphanDialog, attachDriverTo,
  evaluate, pageState, waitForLoad,
} from './browserActSession.js';
import {
  WEB_CONTENT_OPEN, WEB_CONTENT_CLOSE, fenceWebContent,
  INTERACTIVE_ROLES, NOTED_PROPS, CHECKABLE_ROLES, describeProps, matchesQuery, fitSnapshot,
} from './browserActSnapshot.js';
import { parseKeyChord } from './browserActKeyboard.js';
import {
  frameDocuments, ensureSessionReady, frameLabel, assertFrameAlive, revealFrameOwners, frameOrigin, evaluateInFrames,
} from './browserActFrames.js';
import { formatConsole, formatErrors, formatRequests, guardLoop, BROWSER_ACTIONS } from './browserActDiagnostics.js';
export { BROWSER_ACTIONS, dropDriver, dropDriversForScope, isScopeBusy, _resetDrivers, WEB_CONTENT_OPEN, WEB_CONTENT_CLOSE, fenceWebContent, parseKeyChord };

async function takeSnapshot(driver, { query = '', maxChars = 8000 } = {}) {
  const state = await pageState(driver);
  if (state.blockedByDialog) {
    return { ...state, snapshot: `(page blocked by a ${state.blockedByDialog.type} dialog: "${state.blockedByDialog.message.slice(0, 200)}" — use action="dialog")`, stats: { refs: 0, newRefs: 0 } };
  }
  const documents = await frameDocuments(driver);

  // `[new]` is only meaningful against a previous snapshot of the SAME page.
  const sameDocument = driver.refUrl === state.url;
  const previouslySeen = sameDocument ? driver.seenNodes : new Set();
  const seenNow = new Set();

  driver.refs.clear();
  driver.refUrl = state.url;

  const tokens = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  const header = [`URL: ${state.url}`, `Title: ${state.title}`, ''];
  const entries = [];
  let counter = 0;
  let newRefs = 0;

  for (const doc of documents) {
    const isTop = doc === documents[0];
    // eslint-disable-next-line no-await-in-loop -- one tree per document, in document order.
    await ensureSessionReady(driver, doc.sessionId);
    const request = driver.connection.send('Accessibility.getFullAXTree', doc.frameId ? { frameId: doc.frameId } : {}, doc.sessionId, { timeoutMs: TREE_TIMEOUT_MS });
    // The top document failing is the snapshot failing; a frame that went away mid-walk is skipped.
    // eslint-disable-next-line no-await-in-loop
    const { nodes = [] } = isTop ? await request : await request.catch(() => ({}));
    const section = [];

    for (const node of nodes) {
      if (node.ignored) continue;
      const role = node.role?.value || '';
      const name = (node.name?.value || '').trim();
      const interactive = Boolean(INTERACTIVE_ROLES.has(role) && node.backendDOMNodeId);

      const include = tokens.length
        ? Boolean(name) && matchesQuery(role, name, tokens)
        : (interactive || (role === 'heading' && Boolean(name)));
      if (!include) continue;

      if (interactive) {
        counter += 1;
        const ref = `e${counter}`;
        // Node ids are per renderer, so a ref keeps the session it came from.
        const seenKey = `${doc.sessionId}\u0000${node.backendDOMNodeId}`;
        driver.refs.set(ref, { backendNodeId: node.backendDOMNodeId, sessionId: doc.sessionId, owners: doc.owners });
        seenNow.add(seenKey);
        const isNew = sameDocument && !previouslySeen.has(seenKey);
        if (isNew) newRefs += 1;
        const value = node.value?.value ? ` value="${String(node.value.value).slice(0, 80)}"` : '';
        section.push({
          interactive: true,
          text: `@${ref} ${role} "${name.slice(0, 120)}"${value}${describeProps(node)}${isNew ? ' [new]' : ''}`,
        });
      } else {
        section.push({ interactive: false, text: `${role} "${name.slice(0, 160)}"` });
      }
    }

    if (!isTop && section.length) entries.push({ interactive: false, text: `frame "${frameLabel(doc.url)}"` });
    entries.push(...section);
  }
  driver.seenNodes = seenNow;

  // A frame with no address yet has not loaded its document: say so, or a
  // page built from frames reads as a page with nothing on it.
  const loadingFrames = documents.filter((doc) => doc !== documents[0] && !doc.url).length;
  if (loadingFrames) {
    header.splice(2, 0, `(${loadingFrames} embedded frame(s) still loading — use action="wait" with selector or text, then snapshot again)`);
  }

  const snapshot = fitSnapshot(header, entries, maxChars, tokens.length > 0);
  return {
    ...state,
    snapshot: fenceWebContent(snapshot),
    stats: { refs: counter, newRefs: sameDocument ? newRefs : 0 },
  };
}

/**
 * Fit a snapshot into its budget WITHOUT losing the things you can act on.
 * Orientation lines are given up first; refs are only sacrificed once nothing
 * else is left — and then they are COUNTED, so "no search box" can never be
 * confused with "no search box shown".
 */

/**
 * Attach an inline snapshot to a verb result when the page moved. One tool
 * call, one turn — the agent does not have to ask "what is there now?".
 */
async function withNavigationSnapshot(driver, before, result) {
  if (result.blockedByDialog) return result;
  if (!before || result.url === before.url) return result;
  await waitForLoad(driver, 8000);
  const fresh = await takeSnapshot(driver, { maxChars: INLINE_SNAPSHOT_CHARS }).catch(() => null);
  if (!fresh) return { ...result, navigated: true };
  return { ...fresh, navigated: true, from: before.url };
}

// ─── acting on refs ─────────────────────────────────────────────────────────

/**
 * Resolve what a verb should act on: a @ref or a CSS selector.
 * Refs come from snapshots (the agent's handle). Selectors survive page loads
 * (the workflow's handle) and are resolved LIVE, so they skip the staleness guard.
 */
async function resolveActionTarget(driver, { ref, selector } = {}) {
  const css = String(selector || '').trim();
  if (css) {
    const { root } = await driver.connection.send('DOM.getDocument', { depth: 0 }, driver.sessionId);
    const { nodeIds = [] } = await driver.connection.send('DOM.querySelectorAll', {
      nodeId: root.nodeId,
      selector: css,
    }, driver.sessionId);
    if (!nodeIds.length) {
      throw new Error(`Nothing on the page matches the selector "${css}".`);
    }

    // DOCUMENT ORDER IS NOT VISUAL PRIORITY: responsive sites put a
    // display:none mobile-nav copy of a link BEFORE the visible one. Walk the
    // matches for the first with layout; capped because each is two round trips.
    const CANDIDATE_CAP = 25;
    let firstUsable = null;
    for (const nodeId of nodeIds.slice(0, CANDIDATE_CAP)) {
      // eslint-disable-next-line no-await-in-loop -- ordered by preference.
      const described = await driver.connection.send('DOM.describeNode', { nodeId }, driver.sessionId)
        .catch(() => null);
      const backendNodeId = described?.node?.backendNodeId;
      if (!backendNodeId) continue;
      if (firstUsable === null) firstUsable = backendNodeId;

      // eslint-disable-next-line no-await-in-loop
      const box = await driver.connection.send('DOM.getBoxModel', { backendNodeId }, driver.sessionId)
        .catch(() => null);
      if (box?.model) return topDocumentTarget(driver, backendNodeId);
    }

    if (firstUsable !== null) return topDocumentTarget(driver, firstUsable);
    throw new Error(`The element matching "${css}" cannot be acted on.`);
  }

  await assertFreshRefs(driver);
  return refTarget(driver, ref);
}

/** A node in the tab's top document, in the same shape a ref resolves to. */
function topDocumentTarget(driver, backendNodeId) {
  return { backendNodeId, sessionId: driver.sessionId, owners: [] };
}

function refTarget(driver, ref) {
  const clean = String(ref || '').replace(/^@/, '').trim();
  const target = driver.refs.get(clean);
  if (!target) {
    throw new Error(
      `No element @${clean} in the current snapshot. Refs only come from action="snapshot", `
      + 'and they reset when the page changes — take a snapshot first.',
    );
  }
  return target;
}

/** Refuse to act on refs from a page that is no longer there. */
async function assertFreshRefs(driver) {
  const state = await pageState(driver);
  if (state.blockedByDialog) {
    throw new Error(`The page is showing a ${state.blockedByDialog.type} dialog — handle it with action="dialog" first.`);
  }
  if (driver.refUrl && state.url !== driver.refUrl) {
    driver.refs.clear();
    throw new Error(
      `The page has navigated since that snapshot (now on ${state.url}). `
      + 'Take a new snapshot — those refs belong to the old page.',
    );
  }
  return state;
}

/**
 * Send an input event that may open a JS dialog.
 *
 * MEASURED on real Chromium: Input.dispatchMouseEvent does not return while
 * the alert() the click raised is open — the reply waits for the handler, and
 * the handler waits for a person. Awaiting it plainly turned every
 * "click a button that confirms" into a 5s timeout, a dropped driver, and a
 * page stuck behind a dialog nobody could see. So the dispatch is raced
 * against the dialog event: whichever arrives first is the answer, and the
 * late reply (it comes once the dialog is handled) is swallowed on purpose.
 */
function sendInput(driver, params, method = 'Input.dispatchMouseEvent') {
  const { connection, sessionId } = driver;
  let unsubscribe = () => {};
  const dialog = new Promise((resolve) => {
    const listener = (message) => {
      if (message.method === 'Page.javascriptDialogOpening') resolve('dialog');
    };
    connection.onEvent(listener);
    unsubscribe = () => connection.offEvent(listener);
  });
  const sent = connection.send(method, params, sessionId);
  return Promise.race([sent, dialog]).finally(unsubscribe).catch((err) => {
    // A dialog may have opened between the event and the reply; the timeout
    // is then the symptom, not the fault.
    if (driver.dialog) return 'dialog';
    throw err;
  }).then((outcome) => {
    if (outcome === 'dialog') sent.catch(() => {});
    return outcome;
  });
}

/**
 * Centre of the element's content box in the tab's coordinates, scrolled into
 * view first (its frames too). Named error when it has no layout.
 */
async function elementCentre(driver, target) {
  assertFrameAlive(driver, target);
  const { backendNodeId, sessionId } = target;
  const ownerElements = await revealFrameOwners(driver, target.owners);
  await driver.connection.send('DOM.scrollIntoViewIfNeeded', { backendNodeId }, sessionId)
    .catch(() => { /* older Chromium; the box may already be visible */ });
  const box = await driver.connection.send('DOM.getBoxModel', { backendNodeId }, sessionId)
    .catch(() => null);
  if (!box?.model) {
    throw new Error(
      'That element has no position on the page, so it cannot be acted on \u2014 it is hidden, '
      + 'collapsed, or zero-sized. Take a snapshot and use a @ref you can see, or a more specific selector.',
    );
  }
  const quad = box.model.content;
  const origin = await frameOrigin(driver, ownerElements);
  return {
    x: Math.round((quad[0] + quad[2] + quad[4] + quad[6]) / 4 + origin.x),
    y: Math.round((quad[1] + quad[3] + quad[5] + quad[7]) / 4 + origin.y),
  };
}

/** Select the focused field's contents in the element's own document, so typing replaces them. */
async function selectAllIn(driver, target) {
  const { object } = await driver.connection.send('DOM.resolveNode', { backendNodeId: target.backendNodeId }, target.sessionId)
    .catch(() => ({}));
  if (!object?.objectId) return;
  await driver.connection.send('Runtime.callFunctionOn', {
    objectId: object.objectId,
    functionDeclaration: 'function () { this.ownerDocument.execCommand("selectAll"); }',
  }, target.sessionId).catch(() => {});
}

/** Page targets right now — the tab list. */
async function listTabs(driver) {
  const { targetInfos = [] } = await driver.connection.send('Target.getTargets');
  // Only this scope's tabs: another conversation's tabs are not the agent's to
  // see, focus or close.
  return visiblePages(driver.scope, targetInfos)
    .map((t) => ({ id: t.targetId, url: t.url, title: t.title, active: t.targetId === driver.targetId }));
}

/**
 * After a click, notice a tab the page opened (target=_blank, window.open).
 * The agent would otherwise keep acting on the old tab while the thing it
 * wanted happens somewhere it cannot see.
 */
async function detectNewTab(driver, tabsBefore) {
  const after = await listTabs(driver).catch(() => null);
  if (!after || !tabsBefore) return null;
  const known = new Set(tabsBefore.map((t) => t.id));
  const fresh = after.find((t) => !known.has(t.id));
  return fresh ? { ...fresh, hint: `A new tab opened. Use action="focus" tabId="${fresh.id}" to drive it.` } : null;
}

// ─── human-shaped input ──────────────────────────────────────────────────────────

const randomBetween = (min, max) => min + Math.random() * (max - min);

/** Text at most this long is typed as keystrokes; longer text is inserted whole. */
const KEYSTROKE_MAX_CHARS = 160;

/**
 * Move the pointer to `target` along a short eased curve, from wherever it
 * last was. A pointer that appears on the element with no path is one of the
 * cheapest bot signals to read. Always ends EXACTLY on target, so the click
 * lands where elementCentre said. Costs ~100-250ms.
 */
async function movePointer(driver, target) {
  const start = driver.pointer || {
    x: Math.max(0, target.x + randomBetween(-240, 240)),
    y: Math.max(0, target.y + randomBetween(-160, 160)),
  };
  const distance = Math.hypot(target.x - start.x, target.y - start.y);
  const steps = Math.min(14, Math.max(4, Math.round(distance / 40)));
  const bend = Math.min(80, distance * 0.2);
  const c1 = { x: start.x + (target.x - start.x) * 0.3 + randomBetween(-bend, bend), y: start.y + (target.y - start.y) * 0.1 + randomBetween(-bend, bend) };
  const c2 = { x: start.x + (target.x - start.x) * 0.8 + randomBetween(-bend / 2, bend / 2), y: start.y + (target.y - start.y) * 0.9 + randomBetween(-bend / 2, bend / 2) };

  for (let i = 1; i <= steps; i += 1) {
    if (driver.dialog) return;
    const linear = i / steps;
    const t = linear < 0.5 ? 2 * linear * linear : 1 - ((-2 * linear + 2) ** 2) / 2;
    const u = 1 - t;
    const point = i === steps ? target : {
      x: Math.round(u ** 3 * start.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t ** 3 * target.x),
      y: Math.round(u ** 3 * start.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t ** 3 * target.y),
    };
    // eslint-disable-next-line no-await-in-loop -- the path is sequential by nature.
    await sendInput(driver, { type: 'mouseMoved', x: point.x, y: point.y });
    // eslint-disable-next-line no-await-in-loop
    if (i < steps) await sleep(randomBetween(6, 16));
  }
  driver.pointer = { x: target.x, y: target.y };
}

/**
 * Type text the way a keyboard does: keyDown/keyUp per character, with the
 * uneven rhythm of a person. Text that a keyboard would not produce in one
 * pass (newlines would submit forms, astral characters are not one key) or
 * that is long enough to cost seconds is inserted whole, as before.
 */
async function typeText(driver, text) {
  const value = String(text ?? '');
  const keystrokes = value.length > 0
    && value.length <= KEYSTROKE_MAX_CHARS
    && !/[\r\n\t\uD800-\uDFFF]/.test(value);
  if (!keystrokes) {
    await driver.connection.send('Input.insertText', { text: value }, driver.sessionId);
    return;
  }
  for (const character of value) {
    if (driver.dialog) return;
    // eslint-disable-next-line no-await-in-loop -- keystrokes are sequential.
    await sendInput(driver, { type: 'keyDown', key: character, text: character, unmodifiedText: character }, 'Input.dispatchKeyEvent');
    // eslint-disable-next-line no-await-in-loop
    await sendInput(driver, { type: 'keyUp', key: character }, 'Input.dispatchKeyEvent');
    // eslint-disable-next-line no-await-in-loop
    await sleep(randomBetween(8, 30) + (character === ' ' ? randomBetween(10, 40) : 0));
  }
}

async function clickRef(driver, { ref, selector } = {}) {
  const before = await assertFreshOrSelector(driver, { ref, selector });
  const target = await resolveActionTarget(driver, { ref, selector });
  const tabsBefore = await listTabs(driver).catch(() => null);
  const { x, y } = await elementCentre(driver, target);

  const base = { x, y, button: 'left', clickCount: 1 };
  await movePointer(driver, { x, y });
  if (!driver.dialog) await sleep(randomBetween(40, 110));
  await sendInput(driver, { type: 'mousePressed', ...base });
  if (!driver.dialog) await sleep(randomBetween(45, 110));
  await sendInput(driver, { type: 'mouseReleased', ...base });

  if (!driver.dialog) await sleep(300);
  const state = await pageState(driver);
  const newTab = await detectNewTab(driver, tabsBefore);
  const result = await withNavigationSnapshot(driver, before, state);
  return newTab ? { ...result, newTab } : result;
}

/** pageState for the "did the URL change" comparison; selectors skip the ref-staleness check. */
async function assertFreshOrSelector(driver, { selector } = {}) {
  return String(selector || '').trim() ? pageState(driver) : assertFreshRefs(driver);
}

async function hoverRef(driver, { ref, selector } = {}) {
  const target = await resolveActionTarget(driver, { ref, selector });
  const { x, y } = await elementCentre(driver, target);
  await movePointer(driver, { x, y });
  await sleep(150);
  return pageState(driver);
}

async function typeIntoRef(driver, { ref, selector, text, submit = false } = {}) {
  const before = await assertFreshOrSelector(driver, { ref, selector });
  const target = await resolveActionTarget(driver, { ref, selector });
  assertFrameAlive(driver, target);

  await driver.connection.send('DOM.focus', { backendNodeId: target.backendNodeId }, target.sessionId);
  // Replace, don't append: "type X into the box" means the box then holds X.
  await selectAllIn(driver, target);
  // Keys go to the tab; Chromium delivers them to the focused frame.
  await typeText(driver, text);

  if (submit) {
    const state = await dispatchKey(driver, 'Enter');
    return withNavigationSnapshot(driver, before, state);
  }
  return pageState(driver);
}

/**
 * Native <select>: set the value through the DOM and fire the events a real
 * choice fires. Synthetic mouse clicks cannot open the OS-drawn popup, which
 * is why every browser agent does it this way.
 */
async function selectOption(driver, { ref, selector, value } = {}) {
  const target = await resolveActionTarget(driver, { ref, selector });
  assertFrameAlive(driver, target);
  const { object } = await driver.connection.send('DOM.resolveNode', { backendNodeId: target.backendNodeId }, target.sessionId);
  if (!object?.objectId) throw new Error('That element could not be resolved for selection.');
  const wanted = String(value ?? '');
  const res = await driver.connection.send('Runtime.callFunctionOn', {
    objectId: object.objectId,
    returnByValue: true,
    functionDeclaration: `function (wanted) {
      const el = this.tagName === 'SELECT' ? this : this.closest('select');
      if (!el) return { ok: false, reason: 'not a <select>' };
      const opts = Array.from(el.options);
      const hit = opts.find((o) => o.value === wanted)
        || opts.find((o) => o.textContent.trim() === wanted)
        || opts.find((o) => o.textContent.trim().toLowerCase() === wanted.toLowerCase());
      if (!hit) return { ok: false, reason: 'no such option', options: opts.slice(0, 40).map((o) => o.textContent.trim() || o.value) };
      el.value = hit.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, value: hit.value, label: hit.textContent.trim() };
    }`,
    arguments: [{ value: wanted }],
  }, target.sessionId);
  const out = res?.result?.value;
  if (!out?.ok) {
    const opts = out?.options ? ` Options: ${out.options.join(' | ')}` : '';
    throw new Error(`Could not select "${wanted}": ${out?.reason || 'unknown'}.${opts}`);
  }
  await sleep(150);
  return { ...(await pageState(driver)), selected: { value: out.value, label: out.label } };
}

// ─── keyboard ───────────────────────────────────────────────────────────────

async function dispatchKey(driver, chord) {
  const spec = parseKeyChord(chord);
  const base = {
    key: spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.vk,
    nativeVirtualKeyCode: spec.vk,
    modifiers: spec.modifiers,
  };
  await sendInput(driver, {
    type: spec.text ? 'keyDown' : 'rawKeyDown',
    ...base,
    ...(spec.text ? { text: spec.text, unmodifiedText: spec.text } : {}),
  }, 'Input.dispatchKeyEvent');
  await sendInput(driver, { type: 'keyUp', ...base }, 'Input.dispatchKeyEvent');
  if (!driver.dialog) await sleep(300);
  return pageState(driver);
}

async function pressKey(driver, chord) {
  const before = await pageState(driver);
  const state = await dispatchKey(driver, chord);
  return withNavigationSnapshot(driver, before, state);
}

// ─── scrolling, reading, waiting ────────────────────────────────────────────

async function scrollPage(driver, deltaY) {
  const dims = await evaluate(driver, 'JSON.stringify({ w: innerWidth, h: innerHeight })').catch(() => null);
  const { w = 1280, h = 800 } = (() => { try { return JSON.parse(dims); } catch { return {}; } })() || {};
  // A wheel turns where the pointer IS; one that fires from a spot the
  // pointer never visited is another teleport.
  const at = driver.pointer || { x: Math.round(w / 2), y: Math.round(h / 2) };
  driver.pointer = at;
  await driver.connection.send('Input.dispatchMouseEvent', {
    type: 'mouseWheel',
    x: at.x,
    y: at.y,
    deltaX: 0,
    deltaY: Number(deltaY) || 600,
  }, driver.sessionId);
  await sleep(150);
  return pageState(driver);
}

async function readPageText(driver, selector, maxChars = 6000) {
  const text = selector ? await readSelectorText(driver, selector) : await readAllText(driver);
  const state = await pageState(driver);
  const body = text.length > maxChars
    ? `${text.slice(0, maxChars)}\n… (truncated at ${maxChars} chars — pass selector or maxChars)`
    : text;
  return { ...state, text: fenceWebContent(body) };
}

/** The first match in the top document, else in the frames, in document order. */
async function readSelectorText(driver, selector) {
  const expression = `(document.querySelector(${JSON.stringify(selector)})?.innerText) ?? null`;
  const top = await evaluate(driver, expression);
  if (top !== null && top !== undefined) return String(top);
  for (const { value } of await evaluateInFrames(driver, expression)) {
    if (value !== null && value !== undefined) return String(value);
  }
  return '(nothing matches that selector)';
}

/** The top document's text, then each frame's under its own label. */
async function readAllText(driver) {
  const sections = [String(await evaluate(driver, 'document.body.innerText') ?? '')];
  for (const { doc, value } of await evaluateInFrames(driver, 'document.body ? document.body.innerText : ""')) {
    const frameText = String(value ?? '').trim();
    if (frameText) sections.push(`--- frame "${frameLabel(doc.url)}" ---\n${frameText}`);
  }
  return sections.join('\n\n');
}

/**
 * Wait for a condition instead of a fixed sleep. SPAs render after load, and
 * "click, then snapshot 300ms later" was the source of most empty snapshots.
 */
async function waitFor(driver, { selector, text, url, ms, timeoutMs = 10000 } = {}) {
  const started = Date.now();
  const deadline = started + Math.min(Math.max(Number(timeoutMs) || 10000, 100), 60000);
  const plainSleep = ms !== undefined && ms !== null && ms !== '';
  if (plainSleep) {
    await sleep(Math.min(Math.max(Number(ms) || 0, 0), 30000));
    return { ...(await pageState(driver)), waited: Date.now() - started, satisfied: true };
  }
  const css = String(selector || '').trim();
  const needle = String(text || '').trim();
  const urlPart = String(url || '').trim();
  if (!css && !needle && !urlPart) {
    throw new Error('wait needs one of: selector (element appears), text (page contains), url (address contains), or ms.');
  }
  const check = (address) => `(() => {
    const css = ${JSON.stringify(css)}, needle = ${JSON.stringify(needle)}, urlPart = ${JSON.stringify(address)};
    if (css && !document.querySelector(css)) return false;
    if (needle && !(document.body && document.body.innerText.includes(needle))) return false;
    if (urlPart && !location.href.includes(urlPart)) return false;
    return true;
  })()`;
  const expression = check(urlPart);
  // In a frame the element or text may appear; the address is always the tab's.
  const frameExpression = check('');
  const inAFrame = async () => {
    if (!css && !needle) return false;
    if (urlPart && !String(await evaluate(driver, 'location.href').catch(() => '')).includes(urlPart)) return false;
    return (await evaluateInFrames(driver, frameExpression)).some((r) => r.value === true);
  };
  while (Date.now() < deadline) {
    if (driver.dialog) break;
    // eslint-disable-next-line no-await-in-loop -- polling is the verb.
    const ok = (await evaluate(driver, expression).catch(() => false)) === true
      // eslint-disable-next-line no-await-in-loop
      || await inAFrame().catch(() => false);
    if (ok === true) {
      return { ...(await pageState(driver)), waited: Date.now() - started, satisfied: true };
    }
    // eslint-disable-next-line no-await-in-loop
    await sleep(200);
  }
  const state = await pageState(driver);
  const what = css ? `selector "${css}"` : needle ? `text "${needle}"` : `url containing "${urlPart}"`;
  return {
    ...state,
    waited: Date.now() - started,
    satisfied: false,
    note: state.blockedByDialog ? 'a dialog opened while waiting' : `${what} did not appear within ${deadline - started}ms`,
  };
}

// ─── navigation ─────────────────────────────────────────────────────────────

/** Schemes an agent may drive the browser to. file:/javascript:/chrome: are refused by name. */
function normaliseUrl(url) {
  const target = String(url || '').trim();
  if (!target) throw new Error('navigate needs a url.');
  if (/^(file|javascript|chrome|chrome-extension|devtools|view-source):/i.test(target)) {
    throw new Error(`Refusing to navigate to a ${target.split(':')[0]}: URL.`);
  }
  if (/^https?:\/\//i.test(target) || /^about:(blank)?$/i.test(target)) return target;
  if (/^data:/i.test(target)) {
    throw new Error('Refusing to navigate to a data: URL. Use an http(s) page; inline documents can contain executable page content.');
  }
  // A bare domain is what agents type. Meeting them there beats an error.
  return `https://${target}`;
}

/** Is the page in front of us a bot-protection wall? null when it is not, or cannot be read. */
async function detectBlock(driver) {
  if (driver.dialog) return null;
  const raw = await evaluate(driver, BLOCK_PROBE_EXPRESSION).catch(() => null);
  let probe;
  try { probe = JSON.parse(raw); } catch { return null; }
  if (probe?.probe !== 'agnt-block-probe') return null;
  return classifyBlockPage({ ...probe, status: driver.documentStatus });
}

/** Does the page in front of us need the person (sign-in, refused browser, consent)? null when not, or unreadable. */
async function detectLogin(driver) {
  if (driver.dialog) return null;
  const raw = await evaluate(driver, LOGIN_PROBE_EXPRESSION).catch(() => null);
  let probe;
  try { probe = JSON.parse(raw); } catch { return null; }
  if (probe?.probe !== 'agnt-login-probe') return null;
  return classifyLoginPage(probe);
}

/**
 * Verbs after which the page in front of the agent may be a new one. A login
 * wall is reported on these (and on any verb whose result says it navigated),
 * so the agent learns it at the moment it arrives — not three clicks later.
 */
const PAGE_ARRIVAL_ACTIONS = new Set(['navigate', 'snapshot', 'back', 'focus', 'open', 'wait']);

async function withSignInCheck(driver, action, result) {
  if (result.blocked || result.blockedByDialog) return result;
  if (!PAGE_ARRIVAL_ACTIONS.has(action) && !result.navigated) return result;
  const login = await detectLogin(driver);
  if (!login) return result;
  return { ...result, signInRequired: { ...login, hint: signInHint(login) } };
}

/**
 * Where the page is and whether it still needs the person. Internal: the
 * sign-in wait polls this, so it is not a verb the model can call and it never
 * feeds the loop guard (identical answers are the point of polling).
 */
async function inspectPage(driver) {
  const state = await pageState(driver);
  return { url: state.url || null, title: state.title || null, login: await detectLogin(driver) };
}

async function navigateTo(driver, url) {
  const target = normaliseUrl(url);
  driver.refs.clear();
  driver.refUrl = null;
  driver.documentStatus = null;
  await driver.connection.send('Page.navigate', { url: target }, driver.sessionId, { timeoutMs: NAVIGATE_TIMEOUT_MS });
  await waitForLoad(driver);

  // ONE reload, never more. MEASURED: Reddit challenges the first page of a
  // fresh session and serves it on the next load; the other vendors do not
  // relent, and hammering them only hardens the block.
  let block = await detectBlock(driver);
  let recovered = null;
  if (block) {
    await sleep(randomBetween(1500, 3000));
    driver.documentStatus = null;
    await driver.connection.send('Page.reload', {}, driver.sessionId, { timeoutMs: NAVIGATE_TIMEOUT_MS }).catch(() => {});
    await waitForLoad(driver);
    const after = await detectBlock(driver);
    if (!after) recovered = block;
    block = after;
  }

  const snap = await takeSnapshot(driver, { maxChars: INLINE_SNAPSHOT_CHARS }).catch(() => null);
  const result = snap || await pageState(driver);
  if (block) return { ...result, blocked: { ...block, retried: true, hint: blockedHint(block) } };
  if (recovered) return { ...result, recoveredFromBlock: { ...recovered } };
  return result;
}

async function goBack(driver) {
  const before = await pageState(driver);
  const history = await driver.connection.send('Page.getNavigationHistory', {}, driver.sessionId);
  const { currentIndex = 0, entries = [] } = history || {};
  if (currentIndex <= 0) return { ...before, note: 'already at the start of history' };
  await driver.connection.send('Page.navigateToHistoryEntry', { entryId: entries[currentIndex - 1].id }, driver.sessionId, { timeoutMs: NAVIGATE_TIMEOUT_MS });
  await waitForLoad(driver);
  driver.refs.clear();
  driver.refUrl = null;
  return withNavigationSnapshot(driver, before, await pageState(driver));
}

// ─── tabs ───────────────────────────────────────────────────────────────────

async function openTab(driver, url) {
  const target = url ? normaliseUrl(url) : 'about:blank';
  let created;
  try {
    created = await driver.connection.send('Target.createTarget', { url: target }, undefined, { timeoutMs: TAB_TIMEOUT_MS });
  } catch (err) {
    throw new Error(`This browser surface cannot open a second tab (${err.message}). Navigate the current tab instead.`);
  }
  // A tab the agent opens belongs to its conversation (a no-op outside a lane).
  claimTab(driver.scope, created.targetId);
  await attachDriverTo(driver, created.targetId);
  await waitForLoad(driver);
  const snap = await takeSnapshot(driver, { maxChars: INLINE_SNAPSHOT_CHARS }).catch(() => null);
  return { ...(snap || await pageState(driver)), tabId: created.targetId };
}

/**
 * A tab opened by a link (target=_blank) starts life on about:blank, which is
 * already `complete`, and only then commits the real page. Focusing it in that
 * window snapshotted an empty document, so the agent read a page with no
 * title or controls. Wait until the tab holds its own document.
 *
 * The target's reported URL cannot tell the two apart (it can still read
 * about:blank before the commit), so a tab that is STILL blank after a short
 * grace is taken to be genuinely blank. Nothing waits past the deadline.
 */
const BLANK_TAB_GRACE_MS = 1500;
async function waitForTabDocument(driver, timeoutMs = 8000) {
  const started = Date.now();
  const deadline = started + timeoutMs;
  while (Date.now() < deadline) {
    if (driver.dialog) return;
    // eslint-disable-next-line no-await-in-loop -- this IS the polling loop.
    const state = await evaluate(driver, '[document.readyState, location.href]').catch(() => null);
    const [readyState, href] = Array.isArray(state) ? state : [];
    const ready = readyState === 'complete' || readyState === 'interactive';
    if (ready && (href !== 'about:blank' || Date.now() - started >= BLANK_TAB_GRACE_MS)) return;
    // eslint-disable-next-line no-await-in-loop
    await sleep(100);
  }
}

async function focusTab(driver, tabId) {
  const id = String(tabId || '').trim();
  const tabs = await listTabs(driver);
  const tab = tabs.find((t) => t.id === id) || tabs.find((t) => t.id.startsWith(id) && id.length >= 6);
  if (!tab) throw new Error(`No tab "${id}". Open tabs: ${tabs.map((t) => `${t.id} (${t.title || t.url})`).join(', ') || 'none'}`);
  if (tab.id !== driver.targetId) await attachDriverTo(driver, tab.id);
  await driver.connection.send('Target.activateTarget', { targetId: tab.id }).catch(() => {});
  await waitForTabDocument(driver);
  const snap = await takeSnapshot(driver, { maxChars: INLINE_SNAPSHOT_CHARS }).catch(() => null);
  return { ...(snap || await pageState(driver)), tabId: tab.id };
}

async function closeTab(driver, tabId) {
  const tabs = await listTabs(driver);
  const id = String(tabId || driver.targetId).trim();
  const tab = tabs.find((t) => t.id === id);
  if (!tab) throw new Error(`No tab "${id}".`);
  if (tabs.length === 1) throw new Error('Refusing to close the last tab — navigate it instead.');
  await driver.connection.send('Target.closeTarget', { targetId: tab.id });
  if (tab.id === driver.targetId) {
    const remaining = tabs.find((t) => t.id !== tab.id);
    await attachDriverTo(driver, remaining.id);
  }
  return { ...(await pageState(driver)), closed: tab.id, tabs: await listTabs(driver) };
}

// ─── dialogs & observability ────────────────────────────────────────────────

async function handleDialog(driver, { accept = true, text } = {}) {
  if (!driver.dialog) return { ...(await pageState(driver)), note: 'no dialog is open' };
  const dialog = driver.dialog;
  const params = { accept: Boolean(accept) };
  if (dialog.type === 'prompt' && text !== undefined && text !== null) params.promptText = String(text);
  await driver.connection.send('Page.handleJavaScriptDialog', params, driver.sessionId);
  driver.dialog = null;
  await sleep(200);
  return { ...(await pageState(driver)), dialog: { ...dialog, handled: params.accept ? 'accepted' : 'dismissed' } };
}


const INSPECT_ACTION = '__inspect';

/** Verbs whose params are the whole story — used by the loop guard's fingerprint. */
const PARAM_KEYS = ['url', 'ref', 'selector', 'text', 'submit', 'key', 'deltaY', 'query', 'maxChars', 'value', 'ms', 'timeoutMs', 'tabId', 'accept', 'filter'];

/**
 * Perform one verb against the user's browser.
 *
 * Transport-shaped failures drop the cached driver, so the next call
 * reconnects from scratch instead of replaying the same dead socket.
 */
async function runBrowserAction(userId, cdpUrl, action, params = {}, { retried = false, scope = cdpUrl } = {}) {
  const key = driverKey(userId, scope);
  let driver;
  let fresh = false;
  try {
    fresh = !drivers.has(key);
    driver = await driverFor(userId, cdpUrl, scope);
    let result;
    switch (action) {
      case 'navigate': result = await navigateTo(driver, params.url); break;
      case 'snapshot': result = await takeSnapshot(driver, { query: params.query, maxChars: params.maxChars }); break;
      case 'click': result = await clickRef(driver, params); break;
      case 'type': result = await typeIntoRef(driver, {
        ref: params.ref, selector: params.selector, text: params.text, submit: Boolean(params.submit),
      }); break;
      case 'press': result = await pressKey(driver, params.key); break;
      case 'scroll': result = await scrollPage(driver, params.deltaY); break;
      case 'read': result = await readPageText(driver, params.selector, params.maxChars); break;
      case 'back': result = await goBack(driver); break;
      case 'wait': result = await waitFor(driver, {
        selector: params.selector, text: params.text, url: params.url, ms: params.ms, timeoutMs: params.timeoutMs,
      }); break;
      case 'select': result = await selectOption(driver, { ref: params.ref, selector: params.selector, value: params.value ?? params.text }); break;
      case 'hover': result = await hoverRef(driver, params); break;
      case 'dialog': result = await handleDialog(driver, { accept: params.accept ?? true, text: params.text }); break;
      case 'tabs': result = { ...(await pageState(driver)), tabs: await listTabs(driver) }; break;
      case 'open': result = await openTab(driver, params.url); break;
      case 'focus': result = await focusTab(driver, params.tabId); break;
      case 'close': result = await closeTab(driver, params.tabId); break;
      case 'console': await ensureRuntimeObservers(driver); result = formatConsole(driver, { filter: params.filter, maxChars: params.maxChars }); break;
      case 'errors': await ensureRuntimeObservers(driver); result = formatErrors(driver, { maxChars: params.maxChars }); break;
      case 'requests': result = formatRequests(driver, { filter: params.filter, maxChars: params.maxChars }); break;
      case INSPECT_ACTION: return await inspectPage(driver);
      default:
        throw new Error(`Unknown browser action "${action}". One of: ${BROWSER_ACTIONS.join(', ')}`);
    }
    if (driver.dialog && !result.blockedByDialog) result = { ...result, blockedByDialog: driver.dialog };
    result = await withSignInCheck(driver, action, result);
    const picked = {};
    for (const k of PARAM_KEYS) if (params[k] !== undefined) picked[k] = params[k];
    return guardLoop(driver, action, picked, result);
  } catch (err) {
    const transport = /not open|connection closed|connection errored|timed out|ECONNREFUSED|refused/i.test(err?.message || '');
    if (transport) {
      // Drop the driver that FAILED, not whatever is in the map now. They are
      // the same object in the normal case; they are not after a reconnect,
      // and closing the live one would take down a verb that is working.
      if (driver && drivers.get(key) !== driver) {
        try { driver.connection.close(); } catch { /* already gone */ }
      } else {
        closeDriver(key);
      }
    }
    // A crashed profile can hang the first page read after reconnect. Retry
    // ONLY observation verbs: replaying click/type/press/dialog/navigation can
    // duplicate a real side effect whose acknowledgement was merely lost.
    const safeToRetry = new Set(['snapshot', 'read', 'wait', 'tabs', 'console', 'errors', 'requests']);
    if (transport && fresh && !retried && safeToRetry.has(action) && /timed out/i.test(err.message)) {
      // Inner call on purpose: the wrapper below holds this user's lock, and
      // re-entering it here would deadlock behind itself.
      return runBrowserAction(userId, cdpUrl, action, params, { retried: true, scope });
    }
    throw err;
  }
}

/**
 * (user, scope) -> tail of that scope's in-flight chain.
 *
 * ONE TAB, ONE VERB AT A TIME. (Per scope, not per user: two conversations
 * each have their own tab and their own connection, so they no longer need
 * to wait for each other — and must not share the state described below.) The driver is shared mutable state — the
 * page session, the ref map, the dialog flag, the buffers — and a user can
 * have two turns in flight at once (a chat message while an agent runs, two
 * workspace tabs, a workflow firing mid-conversation). Interleaved, `focus`
 * can swap sessionId between another verb's resolve and its dispatch, a
 * snapshot can clear the refs a click is spending, and one transport failure
 * can close the connection another verb is mid-command on. All three fail
 * SILENTLY-ish: they look like a successful action on the wrong page, which is
 * the worst failure class this driver has.
 *
 * Serialising per user costs nothing real (verbs are milliseconds) and makes
 * the invariant true instead of likely.
 */

/**
 * @param {object} [options]
 * @param {string} [options.instanceId] The surface being driven. A
 *   conversation's lane confines the verb to that conversation's tabs;
 *   anything else is scoped by endpoint, as before lanes existed.
 */
export function performBrowserAction(userId, cdpUrl, action, params = {}, { instanceId = null } = {}) {
  const scope = scopeFor(instanceId, cdpUrl);
  const key = driverKey(userId, scope);
  const tail = queues.get(key) || Promise.resolve();
  const start = () => runBrowserAction(userId, cdpUrl, action, params, { scope });
  // Run next whether the previous verb resolved or threw — a failed verb must
  // not poison every later one.
  const run = tail.then(start, start);

  const settled = run.then(() => {}, () => {});
  queues.set(key, settled);
  settled.then(() => { if (queues.get(key) === settled) queues.delete(key); });
  return run;
}

/**
 * Read where a surface's page is and whether it needs the person — through the
 * same per-tab queue as the verbs, so a poll never interleaves with one.
 * @returns {Promise<{ url: string|null, title: string|null, login: object|null }>}
 */
export function inspectBrowserPage(userId, cdpUrl, { instanceId = null } = {}) {
  return performBrowserAction(userId, cdpUrl, INSPECT_ACTION, {}, { instanceId });
}
