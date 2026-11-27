/**
 * A provider's usage allowance is used up until a known time.
 *
 * Clients that learn this from something other than an HTTP status (a local
 * model app that prints a notice, say) raise `usageCapError`, so the adapters
 * report a failed turn instead of an answer and the cooldown can follow the
 * provider's own reset time.
 */

export const USAGE_CAP_ERROR_CODE = 'PROVIDER_USAGE_CAP';

const UNIT_MS = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };

/**
 * Milliseconds in a duration such as "3h24m21s", "2d 4h" or "45s".
 * @returns {number|null} null when the text is not such a duration.
 */
export function parseDurationMs(text) {
  const source = String(text || '').trim();
  if (!/^(\d+\s*[dhms]\s*)+$/i.test(source)) return null;
  let total = 0;
  for (const [, amount, unit] of source.matchAll(/(\d+)\s*([dhms])/gi)) total += Number(amount) * UNIT_MS[unit.toLowerCase()];
  return total > 0 ? total : null;
}

/** @param {number|null} [retryAfterMs] when the allowance comes back, if known. */
export function usageCapError(message, retryAfterMs = null) {
  const error = new Error(message);
  error.code = USAGE_CAP_ERROR_CODE;
  if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) error.retryAfterMs = retryAfterMs;
  return error;
}

export function isUsageCapError(error) {
  return error?.code === USAGE_CAP_ERROR_CODE;
}
