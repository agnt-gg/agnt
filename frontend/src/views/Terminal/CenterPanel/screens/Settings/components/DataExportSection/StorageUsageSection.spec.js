import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import StorageUsageSection, { formatBytes } from './StorageUsageSection.vue';

describe('StorageUsageSection', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    global.fetch = vi.fn(async (url) => {
      if (url.endsWith('/system/storage')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            database: { fileBytes: 512 * 1024 ** 2, freeBytes: 64 * 1024 ** 2, autoVacuum: 2 },
            volume: { totalBytes: 40 * 1024 ** 3, usedBytes: 20 * 1024 ** 3, availableBytes: 20 * 1024 ** 3, usedPct: 50, warningLevel: 'ok' },
          }),
        };
      }
      if (url.endsWith('/system/storage/cleanup')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            cleanup: { filesRemoved: 2, bytesFreed: 4 * 1024 ** 2 },
            volume: { totalBytes: 40 * 1024 ** 3, usedBytes: 19 * 1024 ** 3, availableBytes: 21 * 1024 ** 3, usedPct: 48, warningLevel: 'ok' },
          }),
        };
      }
      if (url.endsWith('/system/storage/compact')) {
        return { ok: true, status: 202, json: async () => ({ success: true }) };
      }
      return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
    });
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('formats byte counts into human-readable units', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(20 * 1024 ** 3)).toBe('20 GB');
    expect(formatBytes(1536 * 1024 ** 2)).toBe('1.5 GB');
  });

  it('calls /system/storage endpoints without doubling /api', async () => {
    const wrapper = mount(StorageUsageSection);
    await flushPromises();

    expect(global.fetch).toHaveBeenCalledTimes(1);
    const loadUrl = global.fetch.mock.calls[0][0];
    expect(loadUrl).toMatch(/\/api\/system\/storage$/);
    expect(loadUrl).not.toContain('/api/api/');
    expect(wrapper.text()).toContain('50%');

    const buttons = wrapper.findAll('.button-row button');
    await buttons[0].trigger('click');
    await flushPromises();
    expect(global.fetch.mock.calls[1][0]).toMatch(/\/api\/system\/storage\/cleanup$/);
    expect(global.fetch.mock.calls[1][0]).not.toContain('/api/api/');

    await buttons[1].trigger('click');
    await flushPromises();
    expect(global.fetch.mock.calls[2][0]).toMatch(/\/api\/system\/storage\/compact$/);
    expect(global.fetch.mock.calls[2][0]).not.toContain('/api/api/');
  });
});
