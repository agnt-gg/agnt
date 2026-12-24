import { describe, it, expect } from 'vitest';
import { formatBytes } from './StorageUsageSection.vue';

describe('StorageUsageSection helpers', () => {
  it('formats byte counts into human-readable units', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(20 * 1024 ** 3)).toBe('20 GB');
    expect(formatBytes(1536 * 1024 ** 2)).toBe('1.5 GB');
  });
});
