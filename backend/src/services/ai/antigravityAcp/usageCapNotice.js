/**
 * agy reports a used-up allowance as ordinary message text, e.g.
 *
 *   ⚠ Third-party quota reached. Please switch to Gemini models or upgrade
 *   your subscription to increase your limits. Resets in 3h24m21s.
 *
 * The notice always opens with the warning sign, so text the model writes
 * about quotas is never mistaken for it.
 */
import { parseDurationMs } from '../usageCap.js';

const WARNING_SIGN = '⚠';
const QUOTA_REACHED = /\bquota reached\b/i;
const NOTICE_FOLLOW_UP = /\bupgrade your subscription\b|\bresets in\b/i;
const RESET = /\bresets in\s+((?:\d+\s*[dhms]\s*)+)/i;

/** True while `text` could still turn out to be the notice: blank, or opening with the warning sign. */
export function couldBeUsageCapNotice(text) {
  const lead = String(text || '').trimStart();
  return lead === '' || lead.startsWith(WARNING_SIGN);
}

export function isUsageCapNotice(text) {
  const trimmed = String(text || '').trim();
  return trimmed.startsWith(WARNING_SIGN) && QUOTA_REACHED.test(trimmed) && NOTICE_FOLLOW_UP.test(trimmed);
}

/** @returns {number|null} milliseconds until the allowance resets, when the notice says. */
export function usageCapResetMs(text) {
  const match = RESET.exec(String(text || ''));
  return match ? parseDurationMs(match[1]) : null;
}
