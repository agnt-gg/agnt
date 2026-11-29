import { normalizeReasoningValue, isReasoningEnabledValue } from '@llm/reasoningPredicates.js';
import { resolveProviderKey, PROVIDER_FETCH_ACTIONS } from '@/utils/aiProviderCatalog.js';
import { inferReasoningControl } from './aiProviderReasoning.js';
import { PROVIDER_DISPLAY_LIST, INITIAL_ALL_MODELS, INITIAL_REASONING_VALUE } from './aiProviderConstants.js';
import { aiProviderActions } from './aiProviderActions.js';
export { inferReasoningControl } from './aiProviderReasoning.js';
export { persistDefaultAi } from './aiProviderConstants.js';
export { canonicalizeProviderCase, PROVIDER_DISPLAY_NAMES, providerLabel, byProviderLabel, connectableAiProviders, SUBSCRIPTION_PROVIDER_IDS, FIRST_RUN_SUBSCRIPTION_ORDER, detectedSubscriptions, isSubscriptionProvider, PROVIDER_LANE_SIBLING, LANE_PREVIEW_COUNT, LOCAL_PROVIDER, providerLanes, listingFromResponse, describeStaleListing, resolveProviderKey, providerStoreName, providerNeedsConnecting, AI_PROVIDERS_WITH_API, PROVIDER_FETCH_ACTIONS } from '@/utils/aiProviderCatalog.js';

const aiProviderModule = {
  namespaced: true,
  state: {
    providers: [...PROVIDER_DISPLAY_LIST],
    customProviders: [],
    allModels: { ...INITIAL_ALL_MODELS },
    modelMetadata: {},
    // Where each provider's current list came from, as reported by the backend
    // (services/ai/modelListing.js): { source, stale, fetchedAt, upstreamError }.
    // `stale` means the vendor did not answer and the list is a saved or
    // built-in one — which used to be indistinguishable from a fresh list.
    modelListing: {},
    selectedProvider: localStorage.getItem('selectedProvider') || null,
    selectedModel: localStorage.getItem('selectedModel') || null,
    // True while the first-run default is being decided. Onboarding shows
    // "checking" instead of an empty choice it is about to make for the user.
    firstRunDefaultPending: false,
    reasoningValue: INITIAL_REASONING_VALUE,
    reasoningEnabled: isReasoningEnabledValue(INITIAL_REASONING_VALUE),
    customInstructions: localStorage.getItem('customInstructions') || '',
    // Per-user "Async tool execution" toggle. Default FALSE — async tool
    // execution is currently an experimental opt-in feature. Users enable
    // it in Settings → AI Provider. localStorage is the source of truth on
    // the frontend so the toggle survives reloads; loadUserSettings()
    // reconciles it with the backend value on session start.
    asyncToolsEnabled: localStorage.getItem('asyncToolsEnabled') === 'true',
    // Per-user hard cap on tool result size returned to the LLM. Default
    // 100000 matches the historical OrchestratorService MAX_TOOL_RESULT_CHARS.
    // localStorage is the source of truth on the frontend so the value
    // survives reloads; loadUserSettings() reconciles with the backend.
    toolOutputCap: (() => {
      const raw = Number(localStorage.getItem('toolOutputCap'));
      return Number.isFinite(raw) && raw > 0 ? raw : 100000;
    })(),
    // Per-user cap on tool-loop rounds per chat turn. Default 100 matches the
    // historical orchestrator/agent/tool/widget/goal cap. When set, overrides
    // every chat surface uniformly (including workflow/artifact which default
    // to 25 server-side).
    maxToolRounds: (() => {
      const raw = Number(localStorage.getItem('maxToolRounds'));
      return Number.isFinite(raw) && raw > 0 ? raw : 100;
    })(),
    // Dynamic provider routing (account-wide). 'static' | 'dynamic'.
    //
    // Mirrored into localStorage so the chat selector can render the right
    // mode on first paint instead of flickering through "static" while the
    // settings fetch lands. loadUserSettings() reconciles with the backend,
    // which remains the source of truth.
    routingMode: localStorage.getItem('routingMode') === 'dynamic' ? 'dynamic' : 'static',
    // 'save' | 'balanced' | 'quality' — one λ in the routing objective.
    routingPolicy: ['save', 'balanced', 'quality'].includes(localStorage.getItem('routingPolicy'))
      ? localStorage.getItem('routingPolicy')
      : 'balanced',
    loadingModels: {},
    modelCache: {},
  },
  mutations: {
    SET_ROUTING_MODE(state, mode) {
      // Anything unrecognised means OFF. A typo must never enable routing.
      state.routingMode = mode === 'dynamic' ? 'dynamic' : 'static';
      localStorage.setItem('routingMode', state.routingMode);
    },
    SET_FIRST_RUN_DEFAULT_PENDING(state, pending) {
      state.firstRunDefaultPending = !!pending;
    },
    SET_ROUTING_POLICY(state, policy) {
      state.routingPolicy = ['save', 'balanced', 'quality'].includes(policy) ? policy : 'balanced';
      localStorage.setItem('routingPolicy', state.routingPolicy);
    },
    SET_SELECTED_PROVIDER(state, newProvider) {
      state.selectedProvider = newProvider;

      if (!newProvider) {
        localStorage.removeItem('selectedProvider');
        state.selectedModel = null;
        localStorage.removeItem('selectedModel');
        return;
      }

      localStorage.setItem('selectedProvider', newProvider);

      const availableModels = state.allModels[newProvider] || [];
      if (availableModels.length > 0) {
        state.selectedModel = availableModels[0];
        localStorage.setItem('selectedModel', availableModels[0]);
      } else {
        state.selectedModel = null;
        localStorage.removeItem('selectedModel');
      }
    },
    SET_SELECTED_MODEL(state, newModel) {
      state.selectedModel = newModel;

      if (!newModel) {
        localStorage.removeItem('selectedModel');
        return;
      }

      localStorage.setItem('selectedModel', newModel);
    },
    SET_REASONING_ENABLED(state, enabled) {
      state.reasoningValue = enabled ? 'on' : 'off';
      state.reasoningEnabled = enabled;
      localStorage.setItem('reasoningValue', state.reasoningValue);
      if (enabled) localStorage.setItem('reasoningEnabled', 'true');
      else localStorage.removeItem('reasoningEnabled');
    },
    SET_REASONING_VALUE(state, value) {
      state.reasoningValue = normalizeReasoningValue(value);
      state.reasoningEnabled = isReasoningEnabledValue(state.reasoningValue);
      if (state.reasoningValue === 'default') {
        localStorage.removeItem('reasoningValue');
      } else {
        localStorage.setItem('reasoningValue', state.reasoningValue);
      }
      if (state.reasoningEnabled) localStorage.setItem('reasoningEnabled', 'true');
      else localStorage.removeItem('reasoningEnabled');
    },
    SET_CUSTOM_INSTRUCTIONS(state, instructions) {
      const value = typeof instructions === 'string' ? instructions : '';
      state.customInstructions = value;
      if (value) {
        localStorage.setItem('customInstructions', value);
      } else {
        localStorage.removeItem('customInstructions');
      }
    },
    SET_ASYNC_TOOLS_ENABLED(state, enabled) {
      const value = Boolean(enabled);
      state.asyncToolsEnabled = value;
      // Persist explicitly even when true, so a deliberate "leave it on"
      // setting is preserved across reloads (rather than relying on the
      // localStorage-missing-key default and tripping over future default
      // changes).
      localStorage.setItem('asyncToolsEnabled', value ? 'true' : 'false');
    },
    SET_TOOL_OUTPUT_CAP(state, value) {
      const num = Number(value);
      const clean = Number.isFinite(num) && num > 0 ? Math.round(num) : 100000;
      state.toolOutputCap = clean;
      localStorage.setItem('toolOutputCap', String(clean));
    },
    SET_MAX_TOOL_ROUNDS(state, value) {
      const num = Number(value);
      const clean = Number.isFinite(num) && num > 0 ? Math.round(num) : 100;
      state.maxToolRounds = clean;
      localStorage.setItem('maxToolRounds', String(clean));
    },
    ENSURE_VALID_MODEL(state) {
      const availableModels = state.allModels[state.selectedProvider] || [];
      if (!state.selectedModel || !availableModels.includes(state.selectedModel)) {
        const defaultModel = availableModels[0];
        if (defaultModel) {
          state.selectedModel = defaultModel;
          localStorage.setItem('selectedModel', defaultModel);
        }
      }
    },
    SET_PROVIDER_MODELS(state, { provider, models }) {
      state.allModels[provider] = models;

      // Auto-select the first (recommended) model when:
      // - This is the currently selected provider, AND
      // - No model is selected, OR the current model isn't in the new model list
      if (state.selectedProvider === provider && models.length > 0) {
        if (!state.selectedModel || !models.includes(state.selectedModel)) {
          state.selectedModel = models[0];
          localStorage.setItem('selectedModel', models[0]);
        }
      }
    },
    SET_MODEL_METADATA(state, { provider, metadata }) {
      state.modelMetadata = { ...state.modelMetadata, [provider]: metadata };
    },
    SET_MODEL_LISTING(state, { provider, listing }) {
      state.modelListing = { ...state.modelListing, [provider]: listing };
    },
    SET_LOADING_MODELS(state, { provider, loading }) {
      if (!state.loadingModels) {
        state.loadingModels = {};
      }
      state.loadingModels[provider] = loading;
    },
    SET_CUSTOM_PROVIDERS(state, providers) {
      state.customProviders = providers;
    },
    ADD_CUSTOM_PROVIDER(state, provider) {
      state.customProviders.push(provider);
      state.allModels[provider.id] = [];
    },
    UPDATE_CUSTOM_PROVIDER(state, { id, updates }) {
      const index = state.customProviders.findIndex((p) => p.id === id);
      if (index !== -1) {
        state.customProviders[index] = { ...state.customProviders[index], ...updates };
      }
    },
    REMOVE_CUSTOM_PROVIDER(state, id) {
      state.customProviders = state.customProviders.filter((p) => p.id !== id);
      delete state.allModels[id];
    },
  },
  getters: {
    filteredModels(state) {
      return state.allModels[state.selectedProvider] || [];
    },
    modelListingFor: (state) => (provider) => state.modelListing[provider] || null,
    selectedModelMetadata(state) {
      if (!state.selectedProvider || !state.selectedModel) return null;
      const providerKey = resolveProviderKey(state.selectedProvider);
      const metadata = state.modelMetadata[state.selectedProvider]?.[state.selectedModel] || null;
      const inferredControl = inferReasoningControl(providerKey, state.selectedModel);
      if (metadata || inferredControl) {
        return inferredControl && !metadata?.reasoningControl
          ? { ...(metadata || {}), reasoningControl: inferredControl }
          : metadata;
      }
      return null;
    },
    selectedReasoningControl(state, getters) {
      return getters.selectedModelMetadata?.reasoningControl || null;
    },
    inferReasoningControl: () => (provider, model) => inferReasoningControl(resolveProviderKey(provider), model),
    filteredProviders(state) {
      return state.providers;
    },
    allProviders(state) {
      const customProviderNames = state.customProviders.map((p) => ({
        id: p.id,
        name: p.provider_name,
        isCustom: true,
      }));

      const builtInProviders = state.providers.map((p) => ({
        id: p,
        name: p,
        isCustom: false,
      }));

      return [...builtInProviders, ...customProviderNames];
    },
  },
  actions: aiProviderActions,
};

// One fetch<Name>Models per built-in provider, delegating to the generic
// fetcher. Local keeps its hand-written action (it talks to LM Studio
// directly), so a hand-written action always wins over a generated one.
for (const [displayName, actionFullName] of Object.entries(PROVIDER_FETCH_ACTIONS)) {
  const actionName = actionFullName.replace('aiProvider/', '');
  if (aiProviderModule.actions[actionName]) continue;
  aiProviderModule.actions[actionName] = ({ dispatch }, { forceRefresh = false } = {}) =>
    dispatch('fetchProviderModels', { provider: displayName, forceRefresh });
}

export default aiProviderModule;

