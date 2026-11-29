import { ref } from 'vue';
import { API_CONFIG } from '@/tt.config.js';

export const appVersion = ref('');
let initialized = false;
let fetchPromise = null;

/**
 * Fetch and cache the app version once across the application.
 * Prefers Electron preload API when available, falling back to /api/version.
 */
export async function fetchAppVersion() {
  if (initialized && appVersion.value) {
    return appVersion.value;
  }

  if (fetchPromise) {
    return fetchPromise;
  }

  const electron = typeof window !== 'undefined' ? window.electron : null;

  fetchPromise = (async () => {
    if (electron?.getAppVersion) {
      try {
        appVersion.value = await electron.getAppVersion();
        initialized = true;
        return appVersion.value;
      } catch {
        console.log('[useAppVersion] Electron getAppVersion failed, trying API');
      }
    }

    try {
      const response = await fetch(`${API_CONFIG.BASE_URL}/version`);
      const data = await response.json();
      appVersion.value = data.version;
      initialized = true;
    } catch (e) {
      console.error('[useAppVersion] Failed to get version from API:', e);
      appVersion.value = '0.0.0';
    }

    return appVersion.value;
  })();

  const result = await fetchPromise;
  fetchPromise = null;
  return result;
}
