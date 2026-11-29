import { appVersion, fetchAppVersion } from '@/services/appVersionService.js';

/**
 * Composable wrapper around the shared app version service.
 *
 * @returns {Object} - { appVersion: Ref<string>, fetchVersion: Function }
 */
export function useAppVersion() {
  return {
    appVersion,
    fetchVersion: fetchAppVersion,
  };
}
