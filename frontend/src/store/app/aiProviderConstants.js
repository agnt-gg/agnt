import { API_CONFIG } from '@/tt.config.js';
import { saveUserSettings } from '@/services/settingsOutbox.js';
import { normalizeReasoningValue } from '@llm/reasoningPredicates.js';
import { BUILT_IN_PROVIDERS } from '@/utils/aiProviderCatalog.js';

export const MODEL_CACHE_VERSION_FALLBACK = 12;

(() => {
  const storedVersion = localStorage.getItem('model_cache_version');
  if (storedVersion !== String(MODEL_CACHE_VERSION_FALLBACK)) {
    for (const key of Object.keys(localStorage)) {
      if (key.endsWith('_models') || key.endsWith('_metadata')) {
        localStorage.removeItem(key);
      }
    }
    localStorage.setItem('model_cache_version', String(MODEL_CACHE_VERSION_FALLBACK));
    console.log('[aiProvider] Cleared stale model caches (fallback version upgrade)');
  }
})();

(async () => {
  try {
    const res = await fetch(`${API_CONFIG.BASE_URL}/models/schema-version`);
    if (!res.ok) return;
    const data = await res.json();
    if (!data?.success || !data.version) return;
    const stored = localStorage.getItem('model_schema_hash');
    if (stored !== data.version) {
      for (const key of Object.keys(localStorage)) {
        if (key.endsWith('_models') || key.endsWith('_metadata')) {
          localStorage.removeItem(key);
        }
      }
      localStorage.setItem('model_schema_hash', data.version);
      console.log(`[aiProvider] Cleared stale model caches (backend schema hash changed to ${data.version})`);
    }
  } catch {
    // Backend not reachable on module load — fine, fallback version handles it.
  }
})();

export const PROVIDER_DISPLAY_LIST = BUILT_IN_PROVIDERS.map((p) => p.displayName);

export const INITIAL_ALL_MODELS = {};
for (const p of BUILT_IN_PROVIDERS) {
  INITIAL_ALL_MODELS[p.displayName] = [];
}


/**
 * The ONE write path for the account default provider/model.
 *
 * Rules, each of which a past bug violated:
 *   - Never an empty model. { provider, null } read back server-side as a
 *     hardcoded retired model, so every turn failed before falling over.
 *   - Never a null provider. The server used to take that as an erasure; a
 *     model-only write is sent instead and keeps the stored provider.
 *   - Always say who wrote it (`source`), so the server's change log can
 *     attribute the next unexpected switch.
 *
 * Returns true when a write was sent.
 */
export async function persistDefaultAi({ provider, model, source }) {
  if (typeof model !== 'string' || !model.trim()) {
    console.warn(`[aiProvider] Not saving default AI without a model (provider: ${provider || 'none'}, source: ${source}).`);
    return false;
  }
  const token = localStorage.getItem('token');
  if (!token) return false;
  const body = provider
    ? { selectedProvider: provider, selectedModel: model, changeSource: source }
    : { selectedModel: model, changeSource: source };
  // Kept until the server accepts it (settingsOutbox), so a failed save is retried, not overwritten.
  await saveUserSettings(body, token);
  return true;
}

export const STORED_REASONING_VALUE = normalizeReasoningValue(localStorage.getItem('reasoningValue'));
export const INITIAL_REASONING_VALUE = STORED_REASONING_VALUE !== 'default'
  ? STORED_REASONING_VALUE
  : (localStorage.getItem('reasoningEnabled') === 'true' ? 'on' : 'default');

