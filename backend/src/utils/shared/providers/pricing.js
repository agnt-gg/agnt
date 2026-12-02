import { OPENAI_GPT56_OR_LATER as GPT_56_OR_LATER } from '../promptCacheTtl.js';
import {
  PROVIDER_CONFIGS,
  PROVIDER_METADATA_FALLBACK,
  getProviderConfig,
} from './catalog.js';

function inferVariantModelMetadata(providerKey, modelId) {
  const lowerProvider = String(providerKey || '').toLowerCase();
  const lowerModel = String(modelId || '').toLowerCase();

  if (lowerProvider === 'openai-codex') {
    if (lowerModel.endsWith('-codex')) {
      const stripped = modelId.slice(0, -6);
      const direct = getModelMetadata('openai', stripped);
      if (direct) return direct;
      // gpt-5.3-codex → no gpt-5.3 entry yet; fall through to generic gpt-5.x below
      return inferGenericGpt5Metadata(stripped);
    }
    if (lowerModel.endsWith('-codex-max')) {
      const stripped = modelId.slice(0, -10);
      const direct = getModelMetadata('openai', stripped);
      if (direct) return direct;
      return inferGenericGpt5Metadata(stripped);
    }
    // Plain Codex models like 'gpt-5.5' (no -codex suffix) — handled by next branch.
  }

  // Generic gpt-5.x inference for OpenAI / Codex when an exact metadata
  // entry isn't present. New OpenAI gpt-5.x releases (5.3, 5.4, 5.5, …) all
  // ship with vision + tools per OpenAI's docs; without this, supportsVision
  // returns false and the orchestrator silently force-routes to analyze_image
  // instead of letting the model see the image directly.
  if (lowerProvider === 'openai' || lowerProvider === 'openai-codex') {
    const generic = inferGenericGpt5Metadata(modelId);
    if (generic) return generic;
  }

  // Pattern-based inference for Anthropic, Gemini, Grok, Llama, Qwen, etc.
  const norm = normalizeModelKey(modelId);

  // Anthropic / Claude date-suffixed or alias matching
  if (/^claude-3-5-sonnet(-\d+)?$/.test(norm) || /^claude-sonnet-3-5$/.test(norm) || /^claude-3-7-sonnet(-\d+)?$/.test(norm) || /^claude-3-7$/.test(norm)) {
    return getModelMetadata('anthropic', 'claude-sonnet-5') || getModelMetadata('anthropic', 'claude-sonnet-4-6');
  }
  if (/^claude-3-5-haiku(-\d+)?$/.test(norm) || /^claude-3-haiku(-\d+)?$/.test(norm)) {
    return getModelMetadata('anthropic', 'claude-haiku-4-5-20251001');
  }
  if (/^claude-3-opus(-\d+)?$/.test(norm)) {
    return getModelMetadata('anthropic', 'claude-opus-5');
  }
  if (/^claude-3-sonnet(-\d+)?$/.test(norm)) {
    return getModelMetadata('anthropic', 'claude-sonnet-4-6');
  }

  // Gemini pattern matching
  if (/^gemini-1-5-flash(-\d+)?$/.test(norm) || /^gemini-2-0-flash(-exp)?$/.test(norm)) {
    return getModelMetadata('gemini', 'gemini-2.5-flash-lite');
  }
  if (/^gemini-1-5-pro(-\d+)?$/.test(norm) || /^gemini-pro(-agent)?$/.test(norm)) {
    return getModelMetadata('gemini', 'gemini-2.5-pro');
  }
  if (/^gemini-3-flash(-agent)?$/.test(norm) || /^gemini-3-5-flash(-low|-extra-low)?$/.test(norm) || /^gemini-3-6-flash-(high|medium|low)$/.test(norm)) {
    return getModelMetadata('gemini', 'gemini-2.5-flash');
  }

  // Grok pattern matching
  if (/^grok-4-3(-fast)?$/.test(norm) || /^grok-4-0709$/.test(norm) || /^grok-4-1-fast-(reasoning|non-reasoning)$/.test(norm) || /^grok-code-fast-1$/.test(norm)) {
    return getModelMetadata('grokai', 'grok-4-1-fast-reasoning');
  }
  if (/^grok-4-20(-0309)?(-reasoning|-non-reasoning|-multi-agent)?$/.test(norm)) {
    return getModelMetadata('grokai', 'grok-4-0709');
  }

  // Llama pattern matching
  if (/^llama-3-[13]-(70|8)b(-versatile|-instruct|-instant)?$/.test(norm)) {
    return getModelMetadata('groq', 'llama-3.3-70b-versatile') || getModelMetadata('groq', 'llama-3.1-8b-instant');
  }

  return null;
}

function inferGenericGpt5Metadata(modelId) {
  const m = String(modelId || '').toLowerCase();
  // Match gpt-5, gpt-5.x, gpt-5.x.y — but NOT gpt-50, gpt-500, etc.
  if (!/^gpt-5(?:\.\d+)*(?:-[a-z0-9]+)*$/.test(m)) return null;
  // Suffixed minis/nanos already exist in metadata; only fill the gap for
  // un-suffixed versioned models we haven't enumerated yet.
  const isMini = m.endsWith('-mini') || m.endsWith('-nano');
  return {
    contextWindow: 400000,
    maxOutputTokens: 128000,
    inputCostPer1M: isMini ? 0.25 : 1.25,
    outputCostPer1M: isMini ? 2.0 : 10.0,
    supportsVision: true,
    supportsTools: true,
    reasoning: true,
    inferred: true,
  };
}

/**
 * Dynamic pricing cache — populated at runtime from provider API responses.
 * Keyed by "providerKey:modelId", values are metadata objects with inputCostPer1M/outputCostPer1M.
 * Used for providers like OpenRouter that return per-model pricing in their API.
 */
export const dynamicPricingCache = new Map();

/**
 * Register dynamic metadata for a model (from provider API response).
 *
 * Merges field-by-field with any prior cache entry. Accepts any value that is
 * not strictly `undefined` — including `false` and `0`. This is load-bearing:
 * capability fields like `supportsTools: false` would be silently dropped by
 * truthy gates (`?? null`, `metadata.x ? {...} : {}`), regressing the
 * undefined-vs-false fix that lets unknown capability stay unknown rather
 * than getting coerced to "explicitly unsupported."
 *
 * @param {string} providerKey - Provider key (e.g., 'openrouter')
 * @param {string} modelId - Model ID
 * @param {Object} metadata - { contextWindow, inputCostPer1M, supportsTools, ... }
 */
export function registerDynamicPricing(providerKey, modelId, metadata) {
  if (!metadata) return;
  const key = `${providerKey}:${modelId}`;
  const prior = dynamicPricingCache.get(key) || {};
  const merged = { ...prior };
  for (const [k, v] of Object.entries(metadata)) {
    if (v !== undefined) merged[k] = v; // accept false / 0; reject only undefined
  }
  merged.dynamic = true;
  dynamicPricingCache.set(key, merged);

  // Durability hook (PRD-122). This cache used to be memory-only and
  // picker-triggered, which meant every restart forgot every price a provider
  // had ever reported — so the boot-time repricer, which runs before any
  // client opens a model list, could never use it. The hook is injected by
  // modelMetadataPersistence rather than imported, so this module stays free
  // of a database dependency (unit tests import it constantly). Fire-and-
  // forget: pricing metadata must never block or fail a model-list fetch.
  if (dynamicPricingPersistHook) {
    try {
      dynamicPricingPersistHook(providerKey, modelId, merged);
    } catch { /* persistence is best-effort by contract */ }
  }
}

let dynamicPricingPersistHook = null;

/** Injected by modelMetadataPersistence at boot. */
export function setDynamicPricingPersistence(fn) {
  dynamicPricingPersistHook = typeof fn === 'function' ? fn : null;
}

/**
 * Bulk-load persisted entries into the in-memory cache WITHOUT re-firing the
 * persistence hook (they came from the store; writing them back would be a
 * loop). Used once per process at boot.
 */
export function hydrateDynamicPricing(rows) {
  let n = 0;
  for (const row of rows || []) {
    if (!row?.provider || !row?.model || !row?.metadata) continue;
    const key = `${row.provider}:${row.model}`;
    // In-memory (fresher) wins over persisted (older) on conflict.
    const prior = dynamicPricingCache.get(key);
    dynamicPricingCache.set(key, prior ? { ...row.metadata, ...prior } : { ...row.metadata });
    n += 1;
  }
  return n;
}

/**
 * The same model arrives under many spellings — grokai/grok-4.3,
 * <custom-uuid>/xai/grok-4.3, openrouter/x-ai/grok-4.3 — and catalogs disagree
 * about dots vs dashes (claude-sonnet-4.5 vs claude-sonnet-4-5). Normalising
 * to the final path segment with dots flattened lets one catalog entry answer
 * for all of them.
 */
export function normalizeModelKey(modelId) {
  const parts = String(modelId || '').toLowerCase().trim().split('/');
  return (parts[parts.length - 1] || '').replace(/\./g, '-');
}

/**
 * Register dynamic metadata from an array of fetched model objects.
 *
 * Provider-agnostic: handles every provider's `/models` response shape that
 * exposes a context window (under any of the known field aliases) and/or
 * pricing (either pre-parsed numeric or OpenRouter's per-token strings).
 * Capability fields are persisted only when strictly boolean — unknown stays
 * unknown. Provider-specific extras (Chutes' chuteId/root/ownedBy/etc.) flow
 * through verbatim.
 *
 * @param {string} providerKey - Provider key
 * @param {Object[]} models - Array of model objects from fetchModels()
 */
export function registerDynamicPricingFromModels(providerKey, models) {
  if (!models?.length) return;
  let registered = 0;
  for (const model of models) {
    const ctx =
      model.contextWindow ??
      model.contextLength ??
      model.context_window ??
      model.context_length ??
      model.inputTokenLimit ??
      null;

    // Capability fields: preserve undefined for unknown.
    const cap = {};
    if (typeof model.supportsTools === 'boolean') cap.supportsTools = model.supportsTools;
    if (typeof model.reasoning === 'boolean') cap.reasoning = model.reasoning;
    if (typeof model.supportsVision === 'boolean') cap.supportsVision = model.supportsVision;

    // A catalog may publish reasoning as an OBJECT rather than a boolean —
    // OpenRouter sends { mandatory, default_enabled, supported_efforts,
    // default_effort }. The boolean test above sees an object and drops it,
    // which is how a model whose card says `mandatory: true` came to be
    // reported as `reasoning: false` with no effort control.
    //
    // Only `supported_efforts` is load-bearing. 289 of 422 live models carry
    // the object but only 141 carry an effort list; the rest are
    // `{ mandatory: false }`, which says nothing about controllability. The
    // absent case must stay UNKNOWN rather than become `reasoning: false` —
    // Anthropic's models on OpenRouter publish no efforts because they are
    // budget-controlled (`supports_max_tokens`), and they reason regardless.
    if (model.reasoning && typeof model.reasoning === 'object') {
      // `mandatory` is recorded on its own, NOT gated behind an effort list.
      // It is the answer to a different question — "can thinking be turned
      // off at all" — and it is meaningful for models that publish no efforts
      // (gemini image models, x-ai/grok-build-0.1). Verified live against
      // OpenRouter: sending effort 'none' to one of these returns
      // HTTP 400 "Reasoning is mandatory for this endpoint and cannot be
      // disabled."
      if (typeof model.reasoning.mandatory === 'boolean') {
        cap.reasoningMandatory = model.reasoning.mandatory;
      }

      const efforts = (Array.isArray(model.reasoning.supported_efforts) ? model.reasoning.supported_efforts : [])
        .filter((e) => typeof e === 'string' && e.trim())
        .map((e) => e.trim().toLowerCase());

      if (efforts.length) {
        cap.reasoning = true;
        cap.reasoningEfforts = efforts;
        if (typeof model.reasoning.default_effort === 'string' && model.reasoning.default_effort.trim()) {
          cap.reasoningDefaultEffort = model.reasoning.default_effort.trim().toLowerCase();
        }
      }
    }

    // Pricing — present for OpenRouter (per-token strings, post-parse) and for
    // providers like Chutes that pre-parse via their own modelTransform.
    const pricing = {};
    if (model.pricing?.prompt != null && model.pricing?.completion != null) {
      pricing.inputCostPer1M = parseFloat(model.pricing.prompt) * 1_000_000;
      pricing.outputCostPer1M = parseFloat(model.pricing.completion) * 1_000_000;
    }
    // Together AI and several OpenAI-compatible hosts publish pricing as
    // { input, output } ALREADY in dollars per million tokens, rather than
    // OpenRouter's { prompt, completion } in dollars per token. Same data,
    // different spelling — parsing only one shape silently discards the other
    // provider's published prices and every one of its models reads as
    // "unknown cost" despite the price arriving in the same response.
    if (pricing.inputCostPer1M == null && model.pricing?.input != null) {
      const v = parseFloat(model.pricing.input);
      if (Number.isFinite(v) && v >= 0) pricing.inputCostPer1M = v;
    }
    if (pricing.outputCostPer1M == null && model.pricing?.output != null) {
      const v = parseFloat(model.pricing.output);
      if (Number.isFinite(v) && v >= 0) pricing.outputCostPer1M = v;
    }

    // xAI's spelling: FLAT top-level integers in units of 1e-10 dollars per
    // token, i.e. divide by 10,000 for dollars per million. Verified live
    // 2026-08-10 against api.x.ai/v1/models — grok-4.20 returns
    // prompt_text_token_price 12500 and cached_prompt_text_token_price 2000,
    // which convert to $1.25/M and $0.20/M and match this catalog's hand-
    // maintained entry for that model exactly.
    //
    // This matters more for xAI than for most providers because its cached
    // rates differ PER MODEL (grok-4.3 is 0.1x of input, grok-4.20 is 0.16x),
    // so no family multiplier can be correct for it. Reading the vendor's own
    // numbers is the only approach that stays right when they add a model.
    const xaiPerMillion = (v) => {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return null;
      return v / 10_000;
    };
    const xaiInput = xaiPerMillion(model.prompt_text_token_price);
    if (pricing.inputCostPer1M == null && xaiInput != null) pricing.inputCostPer1M = xaiInput;
    const xaiOutput = xaiPerMillion(model.completion_text_token_price);
    if (pricing.outputCostPer1M == null && xaiOutput != null) pricing.outputCostPer1M = xaiOutput;
    const xaiCached = xaiPerMillion(model.cached_prompt_text_token_price);
    if (xaiCached != null) pricing.inputCacheReadCostPer1M = xaiCached;

    // Published cache rates (OpenRouter's per-token spelling). A provider that
    // states its own cached-read/write price is authoritative; the multiplier
    // table in getModelCost is only a fallback for providers that publish a
    // base rate and nothing else.
    const perToken = (v) => {
      if (v == null) return null;
      const n = parseFloat(v);
      return Number.isFinite(n) && n >= 0 ? n * 1_000_000 : null;
    };
    const cacheReadRate = perToken(model.pricing?.input_cache_read);
    if (cacheReadRate != null) pricing.inputCacheReadCostPer1M = cacheReadRate;
    const cacheWriteRate = perToken(model.pricing?.input_cache_write);
    if (cacheWriteRate != null) pricing.inputCacheWriteCostPer1M = cacheWriteRate;
    const cacheWrite1hRate = perToken(model.pricing?.input_cache_write_1h);
    if (cacheWrite1hRate != null) pricing.inputCacheWrite1hCostPer1M = cacheWrite1hRate;

    if (model.inputCostPer1M != null) pricing.inputCostPer1M = model.inputCostPer1M;
    if (model.outputCostPer1M != null) pricing.outputCostPer1M = model.outputCostPer1M;
    if (model.inputCacheReadCostPer1M != null) {
      pricing.inputCacheReadCostPer1M = model.inputCacheReadCostPer1M;
    }
    if (model.inputCacheWriteCostPer1M != null) {
      pricing.inputCacheWriteCostPer1M = model.inputCacheWriteCostPer1M;
    }
    if (model.inputCacheWrite1hCostPer1M != null) {
      pricing.inputCacheWrite1hCostPer1M = model.inputCacheWrite1hCostPer1M;
    }

    // Provider-specific extras (Chutes' chuteId/root/ownedBy/etc.).
    const extras = {};
    for (const k of ['chuteId', 'root', 'ownedBy', 'quantization', 'confidentialCompute']) {
      if (model[k] != null) extras[k] = model[k];
    }

    const hasAnything =
      ctx ||
      Object.keys(pricing).length ||
      Object.keys(cap).length ||
      Object.keys(extras).length;

    if (hasAnything) {
      registerDynamicPricing(providerKey, model.id, {
        contextWindow: ctx || undefined,
        maxOutputTokens: model.maxOutputLength || model.outputTokenLimit || undefined,
        ...pricing,
        ...cap,
        ...extras,
      });
      registered++;
    }
  }
  if (registered > 0) {
    console.log(`[Dynamic Metadata] Registered ${registered} ${providerKey} models`);
  }
}

/**
 * Get metadata for a specific model.
 * Lookup order:
 *   1. Static modelMetadata on the requested provider
 *   2. Parent provider metadata (for known variants like claude-code → anthropic)
 *   3. Dynamic pricing cache (from provider API responses, e.g. OpenRouter)
 *   4. Cross-provider search (same model ID on a different provider)
 * Returns null if no metadata found (graceful degradation).
 */
/** A metadata record is only useful for costing if it carries BOTH rates. */
function canPrice(meta) {
  return !!meta && meta.inputCostPer1M != null && meta.outputCostPer1M != null;
}

export function getModelMetadata(providerKey, modelId) {
  // Every step below yields a CANDIDATE. The first candidate that can actually
  // price wins; if none can, the first candidate found at all is returned.
  //
  // The chain used to return the first candidate outright, and that is a real
  // defect rather than a nicety: ~250 of the persisted catalog rows are
  // context-window-only entries captured from providers that publish no
  // prices, and boot hydrates them BEFORE the priced catalog sync. So the
  // exact-key hit at step 3 returned `{contextWindow}` with no rates and the
  // search stopped — leaving minimax-m2, glm-4.5-air, deepseek-v4-pro and
  // every dated gpt-4o snapshot unpriced even though the price was already in
  // memory one step further down.
  //
  // Ordering within the chain is unchanged, so an exact match still beats a
  // normalised one whenever both can price.
  let firstSeen = null;
  const consider = (meta) => {
    if (!meta) return null;
    if (canPrice(meta)) return meta;
    firstSeen ||= meta;
    return null;
  };

  // 1. Direct lookup on the requested provider
  const config = getProviderConfig(providerKey);
  let hit = consider(config?.modelMetadata?.[modelId]);
  if (hit) return hit;

  // 2. Fallback to parent provider for known variants
  const fallbackKey = PROVIDER_METADATA_FALLBACK[providerKey];
  if (fallbackKey) {
    const fallbackConfig = getProviderConfig(fallbackKey);
    hit = consider(fallbackConfig?.modelMetadata?.[modelId]);
    if (hit) return hit;
  }

  // 2b. Variant-specific inference (e.g. gpt-5.2-codex -> gpt-5.2)
  hit = consider(inferVariantModelMetadata(providerKey, modelId));
  if (hit) return hit;

  // 3. Dynamic pricing cache (populated from provider API responses)
  hit = consider(dynamicPricingCache.get(`${providerKey}:${modelId}`));
  if (hit) return hit;

  // 4. Search all providers for this exact model ID
  for (const p of PROVIDER_CONFIGS) {
    if (p.key === providerKey || p.key === fallbackKey) continue;
    hit = consider(p.modelMetadata?.[modelId]);
    if (hit) return hit;
  }

  // 4b. Strip a trailing release stamp and retry (PRD-122).
  //
  // Providers publish the same model under a pinned alias: OpenAI serves
  // gpt-4o AND gpt-4o-2024-08-06, gpt-4.1 AND gpt-4.1-2025-04-14; Gemini
  // serves gemini-2.0-flash AND gemini-2.0-flash-001. The pinned form is the
  // SAME model at the SAME price, so enumerating every snapshot by hand is
  // busywork that silently falls behind each new release. One rule covers
  // every provider, past and future.
  const destamped = stripReleaseStamp(modelId);
  if (destamped) {
    hit = consider(getModelMetadata(providerKey, destamped));
    if (hit) return hit;
  }

  // 4c. Family-prefix inference (PRD-122).
  //
  // Providers ship endless variants of one priced family: -latest aliases,
  // -preview stamps, -lite/-thinking/-highspeed tiers, IDE-specific builds.
  // Enumerating them is a treadmill — every release adds more and the list is
  // always one launch behind. Dropping trailing segments until a priced
  // ancestor is found covers all of them with one rule, and it is bounded:
  // same provider (or its declared parent), longest prefix first, and only
  // after every exact path above has already missed.
  const familyMeta = inferByFamilyPrefix(providerKey, modelId, fallbackKey);
  hit = consider(familyMeta);
  if (hit) return hit;

  // 5. Normalised-name search (PRD-122).
  //
  // Custom providers store a UUID as their key and often prefix the model
  // with a vendor path (<uuid> + xai/grok-4.3), and routers spell first-party
  // models with the vendor attached (openrouter + anthropic/claude-haiku-4-5-
  // 20251001) — so steps 1-4 miss even when the model is perfectly known.
  // Dynamic cache first (catalog data is usually fresher), then static tables.
  const wanted = normalizeModelKey(modelId);
  if (wanted) {
    for (const [cacheKey, meta] of dynamicPricingCache.entries()) {
      const cachedModel = cacheKey.slice(cacheKey.indexOf(':') + 1);
      if (normalizeModelKey(cachedModel) !== wanted) continue;
      hit = consider(meta);
      if (hit) return hit;
    }
    for (const p of PROVIDER_CONFIGS) {
      for (const [staticId, meta] of Object.entries(p.modelMetadata || {})) {
        if (normalizeModelKey(staticId) !== wanted) continue;
        hit = consider(meta);
        if (hit) return hit;
      }
    }
  }

  // 6. Provider-level default.
  //
  // A flat-rate seat (Cursor) exposes hundreds of routing aliases and meters
  // none of them. $0 charged is the TRUTHFUL figure there, and it is already
  // the documented convention for the handful of Cursor models enumerated by
  // hand — this just stops that list from having to be exhaustive.
  const defaults = config?.defaultModelMetadata || (fallbackKey ? getProviderConfig(fallbackKey)?.defaultModelMetadata : null);
  hit = consider(defaults);
  if (hit) return hit;

  // Nothing could price it. Return whatever was found first — it still carries
  // a real contextWindow, which callers other than the ledger depend on.
  return firstSeen;
}

/**
 * Walk up the model-name family tree looking for a priced ancestor.
 *
 *   gemini-2.0-flash-lite-001 -> gemini-2.0-flash-lite -> gemini-2.0-flash ✓
 *   gpt-5.6-sol-xhigh         -> gpt-5.6-sol ✓
 *
 * Longest prefix wins, so a specific tier is always preferred over a generic
 * ancestor. Stops at two segments so a bare vendor word ('gemini', 'claude')
 * can never become the match.
 */
function inferByFamilyPrefix(providerKey, modelId, fallbackKey) {
  const base = String(modelId || '').split('/').pop();
  const parts = base.split('-');
  if (parts.length < 3) return null;

  const providers = [getProviderConfig(providerKey), fallbackKey ? getProviderConfig(fallbackKey) : null].filter(Boolean);

  for (let end = parts.length - 1; end >= 2; end -= 1) {
    const candidate = parts.slice(0, end).join('-');
    if (candidate === base) continue;
    for (const p of providers) {
      const meta = p.modelMetadata?.[candidate];
      if (canPrice(meta)) return meta;
    }
    const dyn = dynamicPricingCache.get(`${providerKey}:${candidate}`);
    if (canPrice(dyn)) return dyn;
  }
  return null;
}

/**
 * Strip a trailing release stamp from a model id, or null when there is none.
 *
 *   gpt-4o-2024-08-06      -> gpt-4o
 *   gpt-4.1-mini-2025-04-14 -> gpt-4.1-mini
 *   gemini-2.0-flash-001    -> gemini-2.0-flash
 *
 * Deliberately narrow. A bare 3-digit group is only treated as a stamp when
 * something remains that still looks like a model name, so `grok-3` and
 * `llama-4` survive untouched.
 */
function stripReleaseStamp(modelId) {
  const id = String(modelId || '');
  const patterns = [
    /-\d{4}-\d{2}-\d{2}$/,   // -2024-08-06
    /-\d{8}$/,               // -20241022
    /-\d{4}$/,               // -0125  (OpenAI legacy point releases)
    /-\d{3}$/,               // -001   (Gemini pinned revisions)
  ];
  for (const re of patterns) {
    if (!re.test(id)) continue;
    const base = id.replace(re, '');
    // Require a residue that still contains a letter, so we never reduce a
    // version-bearing name like "grok-3" to "grok".
    // 'o3-2025-04-16' -> 'o3'. A 2-character base is legitimate (the whole
    // o-series), so the guard only rejects an empty or digit-only residue.
    if (/[a-z]/i.test(base) && base.length >= 2 && base !== id) return base;
  }
  return null;
}

/**
 * Resolve the right `max_tokens` value to send for a (provider, model) request.
 *
 * Looks up the model's documented max output from the metadata table. If the
 * model is unknown (a brand-new release we haven't catalogued yet), falls back
 * to a provider-specific ceiling that won't silently truncate long responses.
 * The defaults are deliberately high — a clear API error on an oversize value
 * is always better than a 4k/8k silent cut-off.
 *
 * Anthropic's API REQUIRES `max_tokens`, so callers should always pass the
 * result through. OpenAI-compatible providers may pass it or omit it; passing
 * the documented max is fine.
 *
 * @param {string} providerKey - e.g. 'anthropic', 'openai', 'gemini'
 * @param {string} modelId
 * @param {number} [fallback] - explicit fallback for truly unknown providers
 * @returns {number}
 */
export function resolveMaxOutputTokens(providerKey, modelId, fallback) {
  const meta = getModelMetadata(providerKey, modelId);
  if (meta?.maxOutputTokens) return meta.maxOutputTokens;

  const key = (providerKey || '').toLowerCase();
  // Anthropic — current flagship ceiling (Fable 5 / Opus 4.6-4.8 = 128k)
  if (key === 'anthropic' || key === 'claude-code') return 128000;
  // OpenAI — gpt-5.x flagship ceiling
  if (key === 'openai' || key === 'openai-codex') return 128000;
  // Gemini — current 2.5/3.x ceiling
  if (key === 'gemini') return 65536;
  // xAI Grok 4.x — 131k
  if (key === 'grokai' || key === 'xai') return 131072;
  // Groq / Cerebras / TogetherAI / OpenRouter — varies widely; 64k is a sane ceiling
  if (['groq', 'cerebras', 'togetherai', 'openrouter', 'deepseek'].includes(key)) return 65536;

  return fallback ?? 65536;
}

/**
 * Estimate cost for a given number of input/output tokens, accounting for
 * prompt cache discounts where applicable.
 *
 * Cache pricing multipliers (applied to base input cost):
 *   - Anthropic cache read       : 0.1×  (90% discount, same for 5m & 1h)
 *   - Anthropic 5-min cache write: 1.25×
 *   - Anthropic 1-hour cache write: 2.0×  (extended-cache-ttl-2025-04-11)
 *   - OpenAI cache read          : 0.5×  (auto-applied, 50% discount)
 *   - OpenAI cache write         : 1.0×  (no write premium)
 *
 * `inputTokens` is the TRUE TOTAL input (uncached + cache_read + cache_creation_5m + cache_creation_1h).
 *
 * Back-compat: if only `cacheCreationTokens` is passed (no 5m/1h split), it is
 * treated as 5-minute creation (the historical default).
 *
 * @param {string} providerKey
 * @param {string} modelId
 * @param {number} inputTokens - total input tokens (includes cached)
 * @param {number} outputTokens - total output tokens
 * @param {object} [cache] - { cacheReadTokens, cacheCreation5mTokens, cacheCreation1hTokens, cacheCreationTokens }
 * @returns {{inputCost:number, outputCost:number, totalCost:number}|null}
 */
export function getModelCost(providerKey, modelId, inputTokens, outputTokens, cache = {}) {
  const meta = getModelMetadata(providerKey, modelId);
  if (!meta || meta.inputCostPer1M == null || meta.outputCostPer1M == null) return null;

  const cacheRead = cache.cacheReadTokens || 0;
  const cacheWrite5m = cache.cacheCreation5mTokens != null
    ? cache.cacheCreation5mTokens
    : (cache.cacheCreationTokens || 0); // back-compat: legacy field treated as 5m
  const cacheWrite1h = cache.cacheCreation1hTokens || 0;
  const cacheWriteTotal = cacheWrite5m + cacheWrite1h;
  const uncached = Math.max(0, inputTokens - cacheRead - cacheWriteTotal);

  // Family multipliers — including the OpenRouter vendor remap, which lives
  // there now so the router's economics are resolved in exactly one place —
  // live in getCacheEconomics so the DISPLAY layer can ask
  // "is this rate actually known?" without re-deriving the table. Billing math
  // here is unchanged: an unknown family still bills conservatively at 1.0x —
  // we never invent a discount — but the panel no longer presents that 1.0x as
  // a fact about the provider.
  const { readMult, write5mMult, write1hMult } = getCacheEconomics(providerKey, modelId);

  const baseIn = meta.inputCostPer1M / 1_000_000;
  // A provider-published cached-read price (catalogs report one per model)
  // beats the family multiplier — the multiplier is a house approximation for
  // providers that only publish a base rate.
  const readRate = meta.inputCacheReadCostPer1M != null
    ? meta.inputCacheReadCostPer1M / 1_000_000
    : baseIn * readMult;
  // Same precedence for WRITES. Without this, a routed provider whose write
  // premium differs from the family default (or whose family isn't in the
  // table at all) is billed at 1.0x — i.e. a cache write looks free, and the
  // savings figure derived from it is wrong in the user's favour, which is the
  // dangerous direction for a number attached to money.
  const write5mRate = meta.inputCacheWriteCostPer1M != null
    ? meta.inputCacheWriteCostPer1M / 1_000_000
    : baseIn * write5mMult;
  // A model can publish a 5m write rate without a 1h one. Falling back to the
  // 5m PUBLISHED rate before the multiplier keeps the two consistent.
  const write1hRate = meta.inputCacheWrite1hCostPer1M != null
    ? meta.inputCacheWrite1hCostPer1M / 1_000_000
    : (meta.inputCacheWriteCostPer1M != null
      ? meta.inputCacheWriteCostPer1M / 1_000_000
      : baseIn * write1hMult);
  const inputCost =
    uncached * baseIn +
    cacheRead * readRate +
    cacheWrite5m * write5mRate +
    cacheWrite1h * write1hRate;
  const outputCost = (outputTokens / 1_000_000) * meta.outputCostPer1M;

  return {
    inputCost,
    outputCost,
    totalCost: inputCost + outputCost,
  };
}

/**
 * Providers billed by a flat subscription rather than per token.
 *
 * These authenticate with a CLI/OAuth session (a seat you already pay for),
 * not a metered API key, so per-token cost is NOT money the user is charged.
 * They still carry per-token metadata because "what this would have cost on
 * the metered API" is genuinely useful — but the UI must label it as notional
 * rather than presenting it as a bill.
 *
 * Evidence per entry:
 *   claude-code  - authScheme 'claude-code', sends the oauth-2025-04-20 beta
 *                  header; inherits anthropic's metered prices via
 *                  PROVIDER_METADATA_FALLBACK.
 *   openai-codex - authScheme 'codex', ChatGPT session; inherits openai's.
 *   antigravity  - Google AI plan via the local agy CLI; models carry the
 *                  vendor's metered rate (Gemini or Anthropic).
 *   kimi-code    - subscription CLI (already priced null).
 *   grok-build   - authScheme 'grok-build', local `grok` CLI OIDC session
 *                  (xAI subscription); models priced at 0.
 *   cursor-cli   - authScheme 'cursor-cli', local `cursor-agent login`
 *                  session (Cursor subscription); models priced at 0.
 */
/**
 * Cache pricing multipliers, with `known` as a first-class answer.
 *
 * This used to be an if/else ladder inside getModelCost whose `else` assigned
 * 1.0x. That 1.0x was never "unknown" — it was a confident assertion that the
 * provider gives no cache discount, made about providers that demonstrably do.
 * Measured 2026-08-08: 109 of 206 priced models fell through it, so the
 * savings panel read $0.00 forever.
 *
 * promptCacheTtl.js already states the house rule for this exact situation —
 * "silence is safer than a confident false claim about money" — and this table
 * now follows it (invariant I2):
 *
 *   known: true   traceable to vendor documentation, whatever the value.
 *                 Cerebras is the instructive case: its documented multiplier
 *                 IS 1.0x, and that is a FACT, not a fallback. `known` must
 *                 therefore be independent of the number.
 *   known: false  the multipliers are a conservative BILLING stance, and the
 *                 display layer must render the rate as unknown rather than as
 *                 "no discount".
 *
 * Sources for the non-obvious rows (all retrieved 2026-08-09):
 *   groq     0.5x  "There is a 50% discount for cached input tokens."
 *                  console.groq.com/docs/prompt-caching. SCOPED to the gpt-oss
 *                  family because the same page's "Supported models" section
 *                  lists only gpt-oss-120b / -20b / -safeguard-20b; every other
 *                  Groq model has no cache at all, so it must stay unknown
 *                  rather than inherit a discount for reads that cannot occur.
 *   gemini   0.1x  "Customers pay only 10% of standard input token cost for
 *                  cached tokens for all supported Gemini 2.5 and above
 *                  models." cloud.google.com/blog/products/ai-machine-learning/
 *                  vertex-ai-context-caching. Scoped to 2.5+ ids because the
 *                  citation is; older ids stay unknown.
 *   cerebras 1.0x  "cached tokens ... billed at the standard input token rate"
 *                  inference-docs.cerebras.ai/capabilities/prompt-caching — the
 *                  discount is latency, not money.
 *
 * NOT xai/grokai: its cached rates differ PER MODEL (grok-4.3 is 0.1x,
 * grok-4.20 is 0.16x), so a family constant would be wrong by construction.
 * Those models carry published per-model catalog rates instead, which always
 * win over this table — see getModelCost.
 *
 * @param {string} providerKey
 * @param {string} modelId
 * @returns {{readMult:number, write5mMult:number, write1hMult:number, known:boolean}}
 */
export function getCacheEconomics(providerKey, modelId) {
  let key = String(providerKey || '').toLowerCase();
  const model = String(modelId || '').toLowerCase();

  // OpenRouter is a router, not a vendor: the family that decides cache
  // economics is named in the model slug, not the provider key.
  if (key === 'openrouter') {
    const vendor = model.split('/')[0];
    if (vendor === 'anthropic') key = 'anthropic';
    else if (vendor === 'openai') key = 'openai';
  }
  // Antigravity serves other vendors' models; their cache economics apply.
  if (key === 'antigravity') {
    if (model.startsWith('gemini-')) key = 'gemini';
    else if (model.startsWith('claude-')) key = 'anthropic';
  }

  if (key === 'anthropic' || key === 'claude-code') {
    return { readMult: 0.1, write5mMult: 1.25, write1hMult: 2.0, known: true };
  }
  if (key === 'openai' || key === 'openai-codex') {
    // "Cache writes have no additional fee on models before the GPT-5.6
    // family. For GPT-5.6 models and later model families, cache writes cost
    // 1.25x the uncached input token rate."
    // developers.openai.com/api/docs/guides/prompt-caching (retrieved
    // 2026-08-10).
    //
    // This matters most on openai-codex, whose model list LEADS with the 5.6
    // family (gpt-5.6-sol/terra/luna) — so the provider people use most was
    // the one being under-billed. It also changes the economics of a cache
    // MISS on these models: a miss is no longer neutral, it writes at 1.25x,
    // which is why prefix stability is worth real money here and not just
    // latency.
    const writeMult = GPT_56_OR_LATER.test(model) ? 1.25 : 1.0;
    return { readMult: 0.5, write5mMult: writeMult, write1hMult: writeMult, known: true };
  }
  if (key === 'groq' && /^openai\/gpt-oss/.test(model)) {
    return { readMult: 0.5, write5mMult: 1.0, write1hMult: 1.0, known: true };
  }
  if (key === 'gemini' && /^gemini-(2\.5|[3-9])/.test(model)) {
    return { readMult: 0.1, write5mMult: 1.0, write1hMult: 1.0, known: true };
  }
  if (key === 'cerebras') {
    return { readMult: 1.0, write5mMult: 1.0, write1hMult: 1.0, known: true };
  }

  return { readMult: 1.0, write5mMult: 1.0, write1hMult: 1.0, known: false };
}

/**
 * Whether the cached-input price for this model is a fact or a fallback.
 *
 * True when the model publishes a cached-read rate in its catalog metadata, or
 * its family has a sourced multiplier above. Consumers that DISPLAY a cached
 * rate must check this; consumers that BILL may keep calling getModelCost
 * unconditionally, since its unknown path is deliberately conservative.
 */
export function isCachedRateKnown(providerKey, modelId) {
  const meta = getModelMetadata(providerKey, modelId);
  if (meta && meta.inputCacheReadCostPer1M != null) return true;
  return getCacheEconomics(providerKey, modelId).known;
}


export function getAllModelMetadata(providerKey) {
  const config = getProviderConfig(providerKey);
  if (!config) return {};

  const metadata = { ...(config.modelMetadata || {}) };
  const fallbackKey = PROVIDER_METADATA_FALLBACK[providerKey];
  if (fallbackKey) {
    const fallbackConfig = getProviderConfig(fallbackKey);
    if (fallbackConfig?.modelMetadata) {
      for (const [modelId, meta] of Object.entries(fallbackConfig.modelMetadata)) {
        if (!(modelId in metadata)) {
          metadata[modelId] = meta;
        }
      }
    }
  }

  for (const modelId of config.fallbackModels || []) {
    if (metadata[modelId]) continue;
    const inferredMeta = inferVariantModelMetadata(providerKey, modelId);
    if (inferredMeta) {
      metadata[modelId] = inferredMeta;
    }
  }

  const prefix = `${providerKey}:`;
  for (const [cacheKey, meta] of dynamicPricingCache.entries()) {
    if (!cacheKey.startsWith(prefix)) continue;
    const modelId = cacheKey.slice(prefix.length);
    metadata[modelId] = meta;
  }

  return metadata;
}

/**
 * Build a reasoning control from what the PROVIDER published, for models no
 * hand-written predicate recognises.
 *
 * Read the dynamic cache by EXACT key, never through getModelMetadata. That
 * accessor exists to find a usable PRICE and will happily fall back to a
 * family-prefix ancestor or a normalised name — correct for pricing, wrong
 * here. Which efforts a model accepts is model-exact; inheriting a sibling's
 * list would offer an option the endpoint rejects.
 *
 * @returns {Object|null} control, or null when nothing was published.
 */
/**
 * The hand-written OpenRouter controls, matched by the vendor named in the
 * slug. Authoritative for the families listed here — several of them are
 * controlled by a token budget rather than an effort list, so the published
 * catalog cannot describe them (see the note at the call site).
 */
