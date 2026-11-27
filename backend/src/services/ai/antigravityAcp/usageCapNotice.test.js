import { describe, it, expect } from 'vitest';
import { couldBeUsageCapNotice, isUsageCapNotice, usageCapResetMs } from './usageCapNotice.js';
import { parseDurationMs } from '../usageCap.js';

const NOTICE = '⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 3h24m21s.';

describe('agy usage notice', () => {
  it('recognises the notice with or without surrounding blank lines', () => {
    expect(isUsageCapNotice(NOTICE)).toBe(true);
    expect(isUsageCapNotice(`\n${NOTICE}\n`)).toBe(true);
    expect(isUsageCapNotice('⚠ Quota reached. Resets in 12m.')).toBe(true);
  });

  it('does not mistake model text for it', () => {
    expect(isUsageCapNotice('The team quota reached its limit. Upgrade your subscription.')).toBe(false);
    expect(isUsageCapNotice('⚠ Note: the API quota is per project.')).toBe(false);
    expect(isUsageCapNotice('⚠ Upgrade your subscription if you need more seats.')).toBe(false);
    expect(isUsageCapNotice(`Here is what agy said: ${NOTICE}`)).toBe(false);
  });

  it('holds only text that could still become the notice', () => {
    expect(couldBeUsageCapNotice('\n')).toBe(true);
    expect(couldBeUsageCapNotice('⚠ Third')).toBe(true);
    expect(couldBeUsageCapNotice('Checking. ')).toBe(false);
  });

  it('reads the reset time', () => {
    expect(usageCapResetMs(NOTICE)).toBe((3 * 3600 + 24 * 60 + 21) * 1000);
    expect(usageCapResetMs('⚠ Quota reached. Resets in 2d 4h.')).toBe((2 * 24 + 4) * 3_600_000);
    expect(usageCapResetMs('⚠ Quota reached. Upgrade your subscription.')).toBeNull();
    expect(parseDurationMs('soon')).toBeNull();
    expect(parseDurationMs('0s')).toBeNull();
  });
});
