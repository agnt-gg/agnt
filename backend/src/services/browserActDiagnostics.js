import { fenceWebContent } from './browserActSnapshot.js';
const LOOP_REPEATS = 3;

export function formatConsole(driver, { filter, maxChars = 6000 } = {}) {
  const f = String(filter || '').toLowerCase();
  const lines = driver.console
    .filter((e) => !f || e.level.includes(f) || e.text.toLowerCase().includes(f))
    .map((e) => `[${e.level}] ${e.text}`);
  return { ...driver.lastState, count: lines.length, console: fenceWebContent(lines.join('\n').slice(0, maxChars) || '(no console output captured since the last navigation)') };
}

export function formatErrors(driver, { maxChars = 6000 } = {}) {
  const lines = driver.errors.map((e) => `[${e.source}] ${e.text}${e.url ? ` (${e.url}:${e.line})` : ''}`);
  return { ...driver.lastState, count: lines.length, errors: fenceWebContent(lines.join('\n').slice(0, maxChars) || '(no page errors captured)') };
}

export function formatRequests(driver, { filter, maxChars = 6000 } = {}) {
  const f = String(filter || '').toLowerCase();
  const rows = driver.requests.filter((r) => {
    if (!f) return true;
    if (f === 'failed') return Boolean(r.failed) || (r.status !== null && r.status >= 400);
    return r.url.toLowerCase().includes(f) || String(r.status).includes(f) || r.method.toLowerCase() === f;
  });
  const lines = rows.map((r) => `${r.method} ${r.status ?? (r.failed ? 'FAILED' : '…')} ${r.url}${r.failed ? ` — ${r.failed}` : ''}`);
  return { ...driver.lastState, count: rows.length, requests: fenceWebContent(lines.join('\n').slice(0, maxChars) || '(no requests captured)') };
}

// ─── loop guard ─────────────────────────────────────────────────────────────

export function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function fingerprint(action, params, result) {
  return `${action}|${stableJson(params)}|${stableJson(result)}`;
}

/** Same verb, same args, same answer, LOOP_REPEATS times → the page is not moving. Say so. */
export function guardLoop(driver, action, params, result) {
  const fp = fingerprint(action, params, result);
  driver.history.push(fp);
  if (driver.history.length > LOOP_REPEATS * 2) driver.history.splice(0, driver.history.length - LOOP_REPEATS * 2);
  const tail = driver.history.slice(-LOOP_REPEATS);
  if (tail.length === LOOP_REPEATS && tail.every((x) => x === fp)) {
    driver.history = [];
    return {
      ...result,
      loopDetected: true,
      warning: `This exact browser action returned the same result ${LOOP_REPEATS} times in a row. The page is not changing. `
        + 'Do not repeat it: try a different element or approach, or tell the user what is blocking you (login, captcha, missing element).',
    };
  }
  return result;
}

// ─── the dispatcher ─────────────────────────────────────────────────────────

export const BROWSER_ACTIONS = [
  'navigate', 'snapshot', 'click', 'type', 'press', 'scroll', 'read', 'back',
  'wait', 'select', 'hover', 'dialog',
  'tabs', 'open', 'focus', 'close',
  'console', 'errors', 'requests',
];

/** Internal, never in BROWSER_ACTIONS: the model cannot call it. See inspectPage. */
