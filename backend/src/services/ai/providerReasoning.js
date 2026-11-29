import {
  isOpenAIResponsesReasoningModel,
  isOpenAIGen5OrLater,
  isOpenAIGen6OrLater,
  isAnthropicAdaptiveThinkingModel,
  anthropicReasoningEfforts,
  effortOptionsFromList,
  isGemini3ReasoningModel,
  isGemini25ReasoningModel,
  isGemini4OrLaterModel,
  geminiBaselineThinkingLevels,
  GEMINI_THINKING_LEVELS,
  supportsDeepSeekThinkingToggle,
  isGroqGptOssReasoningModel,
  isGroqQwenReasoningModel,
  isCerebrasGptOssReasoningModel,
  isCerebrasGlmReasoningModel,
  isCerebrasQwenReasoningModel,
  supportsZaiThinkingToggle,
  supportsZaiReasoningEffort,
  supportsKimiReasoningToggle,
  isOpenRouterOpenAIReasoningModel,
  isOpenRouterAnthropicReasoningModel,
  isOpenRouterGeminiReasoningModel,
  isOpenRouterXaiReasoningModel,
  isTogetherGptOssReasoningModel,
  isChutesKimiReasoningModel,
  isChutesGlmReasoningModel,
  isChutesQwenReasoningModel,
} from './descriptor/reasoningPredicates.js';
import { dynamicPricingCache, getAllModelMetadata, getModelMetadata, normalizeModelKey } from '../../utils/shared/providers/pricing.js';
import { getProviderConfig } from '../../utils/shared/providers/catalog.js';

function buildReasoningControl(kind, options, defaultValue = 'default') {
  return {
    kind,
    defaultValue,
    options,
  };
}


export function isReasoningModel(providerKey, modelId) {
  const meta = getModelMetadata(providerKey, modelId);
  return meta?.reasoning === true;
}

function buildOpenRouterPrefixReasoningControl(modelId) {
  if (isOpenRouterOpenAIReasoningModel(modelId)) {
    return buildReasoningControl('effort', [
      { value: 'default', label: 'Default' },
      { value: 'off', label: 'Off' },
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
      { value: 'xhigh', label: 'Max' },
    ]);
  }

  if (isOpenRouterAnthropicReasoningModel(modelId) || isOpenRouterGeminiReasoningModel(modelId)) {
    return buildReasoningControl('effort', [
      { value: 'default', label: 'Default' },
      { value: 'off', label: 'Off' },
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
    ]);
  }

  if (isOpenRouterXaiReasoningModel(modelId)) {
    return buildReasoningControl('effort', [
      { value: 'default', label: 'Default' },
      { value: 'off', label: 'Off' },
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
      { value: 'xhigh', label: 'Max' },
    ]);
  }

  return null;
}

/**
 * Remove an "Off" option the provider will refuse.
 *
 * A hand-written control cannot know that a model mandates reasoning — that
 * fact lives in the catalog and changes without a release. Measured live
 * 2026-08-23: 45 models matched by the vendor-prefix predicates are marked
 * `reasoning.mandatory: true`, and every one of them answers
 *
 *   HTTP 400 "Reasoning is mandatory for this endpoint and cannot be disabled."
 *
 * when sent `reasoning: { effort: 'none' }` — confirmed against
 * google/gemini-2.5-pro (one of OUR recommended models), gemini-3.5-flash-lite
 * and o4-mini-high. So picking "Off" on them was a guaranteed failed request.
 *
 * Fails safe: with no catalog entry (offline, cold cache) the control is
 * returned untouched, which is exactly today's behaviour.
 */
function pruneUnsupportedOff(providerKey, modelId, control) {
  if (!control) return control;
  const published = dynamicPricingCache.get(`${providerKey}:${modelId}`);
  if (published?.reasoningMandatory !== true) return control;

  const options = (control.options || []).filter((o) => o.value !== 'off');
  if (options.length === (control.options || []).length) return control;
  return buildReasoningControl(control.kind, options, control.defaultValue);
}

function buildPublishedReasoningControl(providerKey, modelId) {
  const published = dynamicPricingCache.get(`${providerKey}:${modelId}`);
  // "Off" is offered only when the vendor lists `none`, so every option shown
  // is one the endpoint documented. Models with `mandatory: true` never list
  // it — e.g. stealth/ox-alpha, whose thinking can only be turned down.
  const options = effortOptionsFromList(published?.reasoningEfforts);
  return options ? buildReasoningControl('effort', options) : null;
}

/**
 * The effort levels a direct Anthropic model accepts, in catalog vocabulary
 * (`none` = thinking may be turned off), or null when it has no effort
 * control. The ONE answer read by both the selector (getReasoningControl) and
 * the request builder (buildAnthropicReasoningConfig), so the UI can never
 * offer a level the wire then drops.
 *
 * Graded levels come from Anthropic's own catalog when it has been fetched —
 * under either key, since `anthropic` and `claude-code` serve the same models
 * from the same /v1/models — so a new model is controllable the day Anthropic
 * lists it. Before that, the descriptor's generation rule answers. Whether
 * thinking can be turned off is not in the catalog, so that always comes from
 * the rule.
 */
export function getAnthropicReasoningEfforts(modelId) {
  const derived = anthropicReasoningEfforts(modelId);
  const published =
    dynamicPricingCache.get(`anthropic:${modelId}`)?.reasoningEfforts ||
    dynamicPricingCache.get(`claude-code:${modelId}`)?.reasoningEfforts;
  if (!Array.isArray(published) || !published.length) return derived;

  const efforts = published.filter((e) => e !== 'none');
  if (derived?.includes('none')) efforts.push('none');
  return efforts;
}

/**
 * The `thinkingLevel` values a Gemini 4+ model accepts, weakest first, or null
 * for models outside that contract. The ONE answer read by both the selector
 * (getReasoningControl) and the request builder (buildGeminiThinkingConfig).
 *
 * The model's published list wins: Google's own catalog entry when present,
 * else OpenRouter's entry for the same Google model, which is where the
 * per-model grades (xhigh on neon/hydrogen only) are published. Read by exact
 * key — a sibling's list would offer a level this model rejects. With neither
 * loaded, the levels common to the whole generation answer.
 */
export function getGeminiThinkingLevels(modelId) {
  if (!isGemini4OrLaterModel(modelId)) return null;
  const id = String(modelId).trim().replace(/^models\//i, '');

  const published = [`gemini:${id}`, `openrouter:google/${id}`]
    .map((key) => dynamicPricingCache.get(key)?.reasoningEfforts)
    .find((efforts) => Array.isArray(efforts) && efforts.length);

  const source = published || geminiBaselineThinkingLevels(id);
  const accepted = new Set(source.map((level) => String(level).toLowerCase()));
  const levels = GEMINI_THINKING_LEVELS.filter((level) => accepted.has(level));
  return levels.length ? levels : geminiBaselineThinkingLevels(id);
}


const DEFAULT_OFF_TOGGLE = [
  { value: 'default', label: 'Default' },
  { value: 'off', label: 'Off' },
];
const LOW_MED_HIGH_EFFORT = [
  { value: 'default', label: 'Default' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
];

function getOpenAIReasoningControl(lowerProvider, modelId, lowerModel) {
  if (!isOpenAIResponsesReasoningModel(modelId)) return null;
  if (lowerProvider === 'openai-codex' && (lowerModel.startsWith('gpt-5.3') || lowerModel.startsWith('gpt-5.2'))) {
    return buildReasoningControl('effort', [...LOW_MED_HIGH_EFFORT, { value: 'xhigh', label: 'Max' }]);
  }
  if (isOpenAIGen6OrLater(lowerModel)) {
    return buildReasoningControl('effort', [
      ...LOW_MED_HIGH_EFFORT,
      { value: 'xhigh', label: 'Extra High' },
      { value: 'max', label: 'Max' },
    ]);
  }
  if (
    lowerModel.startsWith('gpt-5.1') ||
    lowerModel.startsWith('gpt-5.2') ||
    /^gpt-5\.([4-9]|\d{2,})/.test(lowerModel)
  ) {
    return buildReasoningControl('effort', [
      { value: 'default', label: 'Default' },
      { value: 'off', label: 'Off' },
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
      { value: 'xhigh', label: 'Max' },
    ]);
  }
  if (lowerModel.startsWith('gpt-5')) {
    return buildReasoningControl('effort', [
      { value: 'default', label: 'Default' },
      { value: 'minimal', label: 'Minimal' },
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
    ]);
  }
  if (/^o\d/.test(lowerModel)) return buildReasoningControl('effort', LOW_MED_HIGH_EFFORT);
  return null;
}

function getGeminiReasoningControl(lowerProvider, modelId, lowerModel) {
  if (lowerProvider === 'antigravity' && lowerModel.includes('claude')) return null;
  const thinkingLevels = getGeminiThinkingLevels(modelId);
  if (thinkingLevels) {
    const options = effortOptionsFromList(thinkingLevels);
    return options ? buildReasoningControl('effort', options) : null;
  }
  if (isGemini3ReasoningModel(modelId) || isGemini25ReasoningModel(modelId)) {
    const options = [{ value: 'default', label: 'Default' }];
    if (lowerModel.includes('flash')) options.push({ value: 'off', label: 'Off' });
    options.push(
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
    );
    return buildReasoningControl('effort', options);
  }
  return null;
}

const REASONING_HANDLERS = {
  openai: (p, m, lm) => getOpenAIReasoningControl(p, m, lm),
  'openai-codex': (p, m, lm) => getOpenAIReasoningControl(p, m, lm),
  anthropic: (_p, m) => {
    const options = effortOptionsFromList(getAnthropicReasoningEfforts(m));
    return options ? buildReasoningControl('effort', options) : null;
  },
  'claude-code': (_p, m) => {
    const options = effortOptionsFromList(getAnthropicReasoningEfforts(m));
    return options ? buildReasoningControl('effort', options) : null;
  },
  gemini: (p, m, lm) => getGeminiReasoningControl(p, m, lm),
  antigravity: (p, m, lm) => getGeminiReasoningControl(p, m, lm),
  deepseek: (_p, m) => (supportsDeepSeekThinkingToggle(m)
    ? buildReasoningControl('effort', [
        { value: 'default', label: 'Default' },
        { value: 'off', label: 'Off' },
        { value: 'high', label: 'High' },
        { value: 'max', label: 'Max' },
      ])
    : null),
  groq: (_p, m) => {
    if (isGroqGptOssReasoningModel(m)) return buildReasoningControl('effort', LOW_MED_HIGH_EFFORT);
    if (isGroqQwenReasoningModel(m)) return buildReasoningControl('toggle', DEFAULT_OFF_TOGGLE);
    return null;
  },
  cerebras: (_p, m) => {
    if (isCerebrasGptOssReasoningModel(m)) return buildReasoningControl('effort', LOW_MED_HIGH_EFFORT);
    if (isCerebrasGlmReasoningModel(m) || isCerebrasQwenReasoningModel(m)) {
      return buildReasoningControl('toggle', DEFAULT_OFF_TOGGLE);
    }
    return null;
  },
  openrouter: (p, m) => pruneUnsupportedOff(
    p,
    m,
    buildOpenRouterPrefixReasoningControl(m) || buildPublishedReasoningControl(p, m),
  ),
  togetherai: (_p, m) => (isTogetherGptOssReasoningModel(m)
    ? buildReasoningControl('effort', LOW_MED_HIGH_EFFORT)
    : null),
  zai: (_p, m) => {
    if (supportsZaiReasoningEffort(m)) {
      return buildReasoningControl('effort', [
        { value: 'default', label: 'Default' },
        { value: 'high', label: 'High' },
        { value: 'max', label: 'Max' },
      ]);
    }
    return supportsZaiThinkingToggle(m) ? buildReasoningControl('toggle', DEFAULT_OFF_TOGGLE) : null;
  },
  kimi: (p, m) => (supportsKimiReasoningToggle(p, m) ? buildReasoningControl('toggle', DEFAULT_OFF_TOGGLE) : null),
  'kimi-code': (p, m) => (supportsKimiReasoningToggle(p, m) ? buildReasoningControl('toggle', DEFAULT_OFF_TOGGLE) : null),
  chutes: (_p, m) => (
    isChutesKimiReasoningModel(m) || isChutesGlmReasoningModel(m) || isChutesQwenReasoningModel(m)
      ? buildReasoningControl('toggle', DEFAULT_OFF_TOGGLE)
      : null
  ),
};

export function getReasoningControl(providerKey, modelId) {
  const lowerProvider = String(providerKey || '').toLowerCase();
  const handler = REASONING_HANDLERS[lowerProvider];
  return handler ? handler(lowerProvider, modelId, String(modelId || '').toLowerCase()) : null;
}


export function getModelMetadataForClient(providerKey, modelId) {
  const meta = getModelMetadata(providerKey, modelId);
  const reasoningControl = getReasoningControl(providerKey, modelId);
  if (!meta && !reasoningControl) return null;
  return reasoningControl ? { ...(meta || {}), reasoningControl } : { ...meta };
}

export function getAllModelMetadataForClient(providerKey) {
  const metadata = getAllModelMetadata(providerKey);
  const decorated = {};

  for (const [modelId, meta] of Object.entries(metadata)) {
    const reasoningControl = getReasoningControl(providerKey, modelId);
    decorated[modelId] = reasoningControl ? { ...meta, reasoningControl } : { ...meta };
  }

  const config = getProviderConfig(providerKey);
  for (const modelId of config?.fallbackModels || []) {
    if (decorated[modelId]) continue;
    const reasoningControl = getReasoningControl(providerKey, modelId);
    if (reasoningControl) {
      decorated[modelId] = { reasoningControl };
    }
  }

  return decorated;
}

