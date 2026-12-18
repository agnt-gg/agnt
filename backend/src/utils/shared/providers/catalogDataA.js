function anthropicCapabilitiesOf(raw) {
  const capabilities = raw?.capabilities;
  if (!capabilities || typeof capabilities !== 'object') return {};
  if (capabilities.thinking?.types?.adaptive?.supported !== true) return {};

  const effort = capabilities.effort;
  if (!effort || effort.supported !== true) return {};
  const supportedEfforts = Object.entries(effort)
    .filter(([level, entry]) => level !== 'supported' && entry?.supported === true)
    .map(([level]) => level);
  return supportedEfforts.length ? { reasoning: { supported_efforts: supportedEfforts } } : {};
}

// Metered API list prices ($/1M tokens) for models that more than one row
// serves, kept in one place so the rows cannot drift apart. Sources, read
// 2026-11-29: aistudio.google.com/docs/pricing (Standard, paid tier) and
// platform.claude.com/docs/en/about-claude/pricing.
const LIST_PRICE = {
  gemini4Carbon: { inputCostPer1M: 4.0, outputCostPer1M: 20.0, inputCacheReadCostPer1M: 0.2 },
  gemini4Argon: { inputCostPer1M: 4.0, outputCostPer1M: 20.0, inputCacheReadCostPer1M: 0.2 },
  gemini4Neon: { inputCostPer1M: 3.0, outputCostPer1M: 15.0, inputCacheReadCostPer1M: 0.15 },
  gemini4Hydrogen: { inputCostPer1M: 1.5, outputCostPer1M: 7.5, inputCacheReadCostPer1M: 0.075 },
  // Introductory price through 2026-12-31; from 2027-01-01 it is $1.50 in /
  // $7.50 out / $0.15 cached — update then.
  gemini38Flash: { inputCostPer1M: 0.75, outputCostPer1M: 3.75, inputCacheReadCostPer1M: 0.075 },
  // Cache reads on the 5.5 pair are 0.05x, not the family's usual 0.1x, so
  // every cache rate is spelled out rather than left to the multiplier.
  claudeOpus55: { inputCostPer1M: 4.0, outputCostPer1M: 20.0, inputCacheWriteCostPer1M: 5.0, inputCacheWrite1hCostPer1M: 8.0, inputCacheReadCostPer1M: 0.2 },
  claudeSonnet55: { inputCostPer1M: 2.0, outputCostPer1M: 10.0, inputCacheWriteCostPer1M: 2.5, inputCacheWrite1hCostPer1M: 4.0, inputCacheReadCostPer1M: 0.1 },
};

export const PROVIDER_CONFIGS_PART_A = [
  // ─────────────────────────── OPENAI ───────────────────────────
  {
    key: 'openai',
    name: 'OpenAI',
    baseURL: 'https://api.openai.com/v1',
    sdkType: 'openai',
    authScheme: 'bearer',
    capabilities: {
      text: { supportsStreaming: true, supportsTools: true },
      vision: { supportsStreaming: true },
      // DALL-E IS GONE. Verified live 2026-08-11 against the account's own
      // /v1/models: `dall-e-3` returns 400 "The model 'dall-e-3' does not
      // exist", and the image models actually served are the gpt-image family.
      // Image generation was therefore failing outright for every OpenAI user,
      // with a misleading "Unknown parameter: 'response_format'" because that
      // error surfaces before the model is validated.
      //
      // chatgpt-image-latest is deliberately omitted: it exists but returns
      // 403 "your organization must be verified", so advertising it would
      // offer a choice that cannot work.
      imageGen: {
        models: ['gpt-image-1.5', 'gpt-image-1', 'gpt-image-1-mini', 'gpt-image-2'],
        operations: ['generate', 'edit'],
        defaultModel: 'gpt-image-1',
        supportedSizes: {
          'gpt-image-1': ['1024x1024', '1536x1024', '1024x1536', 'auto'],
          'gpt-image-1-mini': ['1024x1024', '1536x1024', '1024x1536', 'auto'],
          'gpt-image-1.5': ['1024x1024', '1536x1024', '1024x1536', 'auto'],
          'gpt-image-2': ['1024x1024', '1536x1024', '1024x1536', 'auto'],
        },
        // The gpt-image family ALWAYS returns base64 and rejects an explicit
        // response_format, so there is no format to choose.
        supportedFormats: ['b64_json'],
        maxImages: 10,
        supportsQuality: true,
        supportsStyle: false,
      },
    },
    recommendedModels: ['gpt-6.3-astra', 'gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.5', 'o4-mini', 'gpt-4.1'],
    fallbackModels: ['gpt-6.3-astra', 'gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.2', 'gpt-5.2-codex', 'gpt-5.1', 'gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'o4-mini', 'o3', 'o3-mini', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-4.1-nano', 'gpt-4o', 'gpt-4o-mini'],
    fallbackVisionModels: ['gpt-6.3-astra', 'gpt-6-astra', 'gpt-5.2', 'gpt-4.1'],    modelMetadata: {
      'gpt-6.3-astra': { contextWindow: 272000, maxOutputTokens: 128000, inputCostPer1M: 8.0, outputCostPer1M: 40.0, inputCacheReadCostPer1M: 0.4, supportsVision: true, supportsTools: true, reasoning: true },
      // gpt-6-astra: the true window is 1,050,000, but this entry is capped at
      // the 272k pricing cliff for the SAME reason as gpt-5.6-sol below —
      // "Prompts with more than 272K input tokens are priced at 2x input and
      // cache rates and 1.5x output for the full request."
      // (developers.openai.com/api/docs/models/gpt-6-astra, retrieved
      // 2026-09-04). Crossing the cliff re-prices the ENTIRE request, so a
      // single token over quietly doubles the bill on everything before it.
      //
      // openai-codex declares its OWN 1,050,000 entry, because the ChatGPT
      // rate card exempts Codex from this multiplier by name. Same model, two
      // billing contracts — which is exactly why that provider needs its own
      // row rather than inheriting this one through PROVIDER_METADATA_FALLBACK.
      'gpt-6-astra': { contextWindow: 272000, maxOutputTokens: 128000, inputCostPer1M: 10.0, outputCostPer1M: 50.0, inputCacheReadCostPer1M: 1.0, supportsVision: true, supportsTools: true, reasoning: true },
      // gpt-5.6-sol: capped at 272k (not the true 400k window) because OpenAI
      // bills 2x input / 1.5x output on the ENTIRE request once tokenized input
      // exceeds 272,000. Keeping contextWindow at the cliff makes compression
      // trigger well below it ((272k - 32k reasoning buffer) * 0.93 ≈ 223k),
      // so requests never enter the long-context pricing tier.
      'gpt-5.6-sol': { contextWindow: 272000, maxOutputTokens: 128000, inputCostPer1M: 1.25, outputCostPer1M: 10.0, supportsVision: true, supportsTools: true, reasoning: true },
      'gpt-5.2': { contextWindow: 400000, maxOutputTokens: 128000, inputCostPer1M: 1.75, outputCostPer1M: 14.0, supportsVision: true, supportsTools: true, reasoning: true },
      'gpt-5.1': { contextWindow: 400000, maxOutputTokens: 128000, inputCostPer1M: 1.25, outputCostPer1M: 10.0, supportsVision: true, supportsTools: true, reasoning: false },
      'gpt-5': { contextWindow: 400000, maxOutputTokens: 128000, inputCostPer1M: 1.25, outputCostPer1M: 10.0, supportsVision: true, supportsTools: true, reasoning: false },
      'gpt-5-mini': { contextWindow: 400000, maxOutputTokens: 128000, inputCostPer1M: 0.25, outputCostPer1M: 2.0, supportsVision: true, supportsTools: true, reasoning: false },
      'gpt-5-nano': { contextWindow: 400000, maxOutputTokens: 128000, inputCostPer1M: 0.05, outputCostPer1M: 0.4, supportsVision: true, supportsTools: true, reasoning: false },
      'o4-mini': { contextWindow: 200000, maxOutputTokens: 100000, inputCostPer1M: 1.1, outputCostPer1M: 4.4, supportsVision: true, supportsTools: true, reasoning: true },
      'o3': { contextWindow: 200000, maxOutputTokens: 100000, inputCostPer1M: 2.0, outputCostPer1M: 8.0, supportsVision: true, supportsTools: true, reasoning: true },
      'o3-mini': { contextWindow: 200000, maxOutputTokens: 100000, inputCostPer1M: 1.1, outputCostPer1M: 4.4, supportsVision: true, supportsTools: true, reasoning: true },
      'gpt-4.1': { contextWindow: 1000000, maxOutputTokens: 32768, inputCostPer1M: 2.0, outputCostPer1M: 8.0, supportsVision: true, supportsTools: true, reasoning: false },
      'gpt-4.1-mini': { contextWindow: 1000000, maxOutputTokens: 32768, inputCostPer1M: 0.4, outputCostPer1M: 1.6, supportsVision: true, supportsTools: true, reasoning: false },
      'gpt-4.1-nano': { contextWindow: 1000000, maxOutputTokens: 32768, inputCostPer1M: 0.1, outputCostPer1M: 0.4, supportsVision: true, supportsTools: true, reasoning: false },
      'gpt-4o': { contextWindow: 128000, maxOutputTokens: 16384, inputCostPer1M: 2.5, outputCostPer1M: 10.0, supportsVision: true, supportsTools: true, reasoning: false },
      'gpt-4o-mini': { contextWindow: 128000, maxOutputTokens: 16384, inputCostPer1M: 0.15, outputCostPer1M: 0.6, supportsVision: true, supportsTools: true, reasoning: false },
      'gpt-4': { contextWindow: 128000, maxOutputTokens: 4096, inputCostPer1M: 30.0, outputCostPer1M: 60.0, supportsVision: false, supportsTools: true, reasoning: false },
      'gpt-3.5-turbo': { contextWindow: 16385, maxOutputTokens: 4096, inputCostPer1M: 0.5, outputCostPer1M: 1.5, supportsVision: false, supportsTools: true, reasoning: false },
      'dall-e-3': { contextWindow: 4096, maxOutputTokens: 4096, inputCostPer1M: 40.0, outputCostPer1M: 80.0, supportsVision: false, supportsTools: false },
      'dall-e-2': { contextWindow: 4096, maxOutputTokens: 4096, inputCostPer1M: 20.0, outputCostPer1M: 40.0, supportsVision: false, supportsTools: false },
      'dall-e': { contextWindow: 4096, maxOutputTokens: 4096, inputCostPer1M: 20.0, outputCostPer1M: 40.0, supportsVision: false, supportsTools: false },
      'gpt-image': { contextWindow: 4096, maxOutputTokens: 4096, inputCostPer1M: 40.0, outputCostPer1M: 80.0, supportsVision: false, supportsTools: false },
      'gpt-image-1': { contextWindow: 4096, maxOutputTokens: 4096, inputCostPer1M: 40.0, outputCostPer1M: 80.0, supportsVision: false, supportsTools: false },
      'gpt-5.6-luna': { contextWindow: 400000, maxOutputTokens: 128000, inputCostPer1M: 1.75, outputCostPer1M: 14.0, supportsVision: true, supportsTools: true, reasoning: true },
      'gpt-5.6-terra': { contextWindow: 400000, maxOutputTokens: 128000, inputCostPer1M: 1.75, outputCostPer1M: 14.0, supportsVision: true, supportsTools: true, reasoning: true },
      'gpt-5.4': { contextWindow: 400000, maxOutputTokens: 128000, inputCostPer1M: 1.0, outputCostPer1M: 5.0, supportsVision: true, supportsTools: true, reasoning: false },
      'gpt-5.4-mini': { contextWindow: 400000, maxOutputTokens: 128000, inputCostPer1M: 0.15, outputCostPer1M: 0.6, supportsVision: true, supportsTools: true, reasoning: false },
      'gpt-5.3-codex-spark': { contextWindow: 200000, maxOutputTokens: 64000, inputCostPer1M: 0.5, outputCostPer1M: 2.0, supportsVision: true, supportsTools: true, reasoning: true },
      // Deep Research: OpenAI publishes these as their own SKUs — $10/$40 and
      // $2/$8 per million (platform.openai.com/docs/pricing).
      'o3-deep-research': { contextWindow: 200000, maxOutputTokens: 100000, inputCostPer1M: 10.0, outputCostPer1M: 40.0, supportsVision: true, supportsTools: true, reasoning: true },
      'o4-mini-deep-research': { contextWindow: 200000, maxOutputTokens: 100000, inputCostPer1M: 2.0, outputCostPer1M: 8.0, supportsVision: true, supportsTools: true, reasoning: true },
      // 'chat-latest' is OpenAI's rolling alias for the current ChatGPT model,
      // billed at the flagship rate it currently points at.
      'chat-latest': { contextWindow: 400000, maxOutputTokens: 128000, inputCostPer1M: 1.25, outputCostPer1M: 10.0, supportsVision: true, supportsTools: true, reasoning: false },
    },
    compat: {},
    sdkOptions: {},
  },

  // ─────────────────────────── OPENAI CODEX ───────────────────────────
  {
    key: 'openai-codex',
    name: 'OpenAI Codex',
    baseURL: 'https://chatgpt.com/backend-api/codex',
    sdkType: 'openai',
    authScheme: 'codex',
    codexModelFetch: true,
    capabilities: {
      text: { supportsStreaming: true, supportsTools: true },
      // gpt-5.2-codex / 5.3-codex / 5.5 accept input_image via the Codex
      // backend's Responses endpoint. Without this declaration the orchestrator
      // and adapter would silently drop uploaded images for Codex sessions.
      // https://openai.com/index/introducing-gpt-5-2-codex/
      vision: { supportsStreaming: true },
    },
    // Fallback used only when Codex upstream is unreachable AND we have no
    // last-successful cache on disk (see codex-last-models.json / persistent
    // fallback in ModelRoutes). Bumped 2026-07 to include gpt-5.6 variants so
    // a degraded state doesn't hide the currently-shipping models.
    fallbackModels: ['gpt-6.3-astra', 'gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5'],
    fallbackVisionModels: ['gpt-6.3-astra', 'gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.5'],
    // Codex normally inherits OpenAI's table via PROVIDER_METADATA_FALLBACK,
    // and for every model before Astra that is correct. Astra is the first
    // model whose billing DIFFERS between the two surfaces:
    //
    //   "GPT-6 Astra usage in Codex does not incur additional long-context
    //    multipliers above 272K input tokens."
    //   — help.openai.com ChatGPT Rate Card (retrieved 2026-09-04)
    //
    // So the 272k cap that protects api.openai.com users from a 2x bill would,
    // if inherited here, throw away 778,000 tokens of a window Codex grants
    // for free. Rates are identical to the API entry, so this row changes the
    // usable window ONLY — it is not a pricing change for existing models.
    //
    // getModelMetadata step 1 requires a row to be priceable before it wins,
    // hence the rates are repeated rather than omitted.
    modelMetadata: {
      'gpt-6.3-astra': { contextWindow: 1050000, maxOutputTokens: 128000, inputCostPer1M: 8.0, outputCostPer1M: 40.0, inputCacheReadCostPer1M: 0.4, supportsVision: true, supportsTools: true, reasoning: true },
      'gpt-6-astra': { contextWindow: 1050000, maxOutputTokens: 128000, inputCostPer1M: 10.0, outputCostPer1M: 50.0, inputCacheReadCostPer1M: 1.0, supportsVision: true, supportsTools: true, reasoning: true },
    },
    compat: {},
    sdkOptions: {},
  },

  // ─────────────────────────── ANTHROPIC ───────────────────────────
  {
    key: 'anthropic',
    name: 'Anthropic',
    baseURL: 'https://api.anthropic.com/v1',
    sdkType: 'anthropic',
    authScheme: 'api-key',
    fetchHeaders: {
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'prompt-caching-2024-07-31,extended-cache-ttl-2025-04-11',
    },
    sdkOptions: {
      defaultHeaders: {
        'anthropic-beta': 'prompt-caching-2024-07-31,extended-cache-ttl-2025-04-11',
      },
    },
    pagination: {
      enabled: true,
      pageSize: 100,
      cursorParam: 'after_id',
      hasMoreField: 'has_more',
    },
    capabilities: {
      text: { supportsStreaming: true, supportsTools: true },
      vision: { supportsStreaming: true },
    },
    recommendedModels: [
      'claude-opus-5',
      'claude-sonnet-5',
      'claude-fable-5',
      'claude-opus-4-8',
      'claude-opus-4-7',
      'claude-opus-4-6',
      'claude-sonnet-4-6',
      'claude-haiku-4-5-20251001',
      'claude-opus-4-5-20251101',
      'claude-sonnet-4-5-20250929',
    ],
    fallbackModels: [
      'claude-opus-5',
      'claude-sonnet-5',
      'claude-fable-5',
      'claude-opus-4-8',
      'claude-opus-4-7',
      'claude-opus-4-6',
      'claude-sonnet-4-6',
      'claude-haiku-4-5-20251001',
      'claude-opus-4-5-20251101',
      'claude-sonnet-4-5-20250929',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-fable-5-1',
    ],
    fallbackVisionModels: ['claude-opus-5', 'claude-sonnet-5', 'claude-fable-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-4-6'],
    modelMetadata: {
      'claude-fable-5-2': { contextWindow: 1000000, maxOutputTokens: 128000, inputCostPer1M: 10.0, outputCostPer1M: 50.0, supportsVision: true, supportsTools: true, reasoning: true },
      'claude-fable-5-1': { contextWindow: 1000000, maxOutputTokens: 128000, inputCostPer1M: 10.0, outputCostPer1M: 50.0, supportsVision: true, supportsTools: true, reasoning: true },
      'claude-fable-5': { contextWindow: 1000000, maxOutputTokens: 128000, inputCostPer1M: 10.0, outputCostPer1M: 50.0, supportsVision: true, supportsTools: true, reasoning: true },
      'claude-mythos-5': { contextWindow: 1000000, maxOutputTokens: 128000, inputCostPer1M: 10.0, outputCostPer1M: 50.0, supportsVision: true, supportsTools: true, reasoning: true },
      'claude-mythos-preview': { contextWindow: 1000000, maxOutputTokens: 128000, inputCostPer1M: 10.0, outputCostPer1M: 50.0, supportsVision: true, supportsTools: true, reasoning: true },
      'claude-opus-5-5': { contextWindow: 1000000, maxOutputTokens: 128000, ...LIST_PRICE.claudeOpus55, supportsVision: true, supportsTools: true, reasoning: true },
      'claude-sonnet-5-5': { contextWindow: 1000000, maxOutputTokens: 128000, ...LIST_PRICE.claudeSonnet55, supportsVision: true, supportsTools: true, reasoning: true },
      // Claude 5 flagship pair (GA 2026-06-09 per platform.claude.com/docs).
      // Both 1M context, 128k output, adaptive thinking always on.
      'claude-opus-5': { contextWindow: 1000000, maxOutputTokens: 128000, inputCostPer1M: 5.0, outputCostPer1M: 25.0, supportsVision: true, supportsTools: true, reasoning: true },
      // claude-sonnet-5 introductory pricing is $2/$10 through 2026-08-31,
      // reverting to the standard $3/$15 after. We record the standard rate
      // so cost estimates aren't understated once the promo ends.
      'claude-sonnet-5': { contextWindow: 1000000, maxOutputTokens: 128000, inputCostPer1M: 3.0, outputCostPer1M: 15.0, supportsVision: true, supportsTools: true, reasoning: true },
      'claude-opus-4-8': { contextWindow: 1000000, maxOutputTokens: 128000, inputCostPer1M: 5.0, outputCostPer1M: 25.0, supportsVision: true, supportsTools: true, reasoning: true },
      'claude-opus-4-7': { contextWindow: 1000000, maxOutputTokens: 128000, inputCostPer1M: 5.0, outputCostPer1M: 25.0, supportsVision: true, supportsTools: true, reasoning: true },
      'claude-opus-4-6': { contextWindow: 200000, maxOutputTokens: 128000, inputCostPer1M: 5.0, outputCostPer1M: 25.0, supportsVision: true, supportsTools: true, reasoning: true },
      'claude-sonnet-4-6': { contextWindow: 200000, maxOutputTokens: 64000, inputCostPer1M: 3.0, outputCostPer1M: 15.0, supportsVision: true, supportsTools: true, reasoning: true },
      'claude-opus-4-5-20251101': { contextWindow: 200000, maxOutputTokens: 64000, inputCostPer1M: 5.0, outputCostPer1M: 25.0, supportsVision: true, supportsTools: true, reasoning: true },
      'claude-sonnet-4-5-20250929': { contextWindow: 200000, maxOutputTokens: 64000, inputCostPer1M: 3.0, outputCostPer1M: 15.0, supportsVision: true, supportsTools: true, reasoning: true },
      'claude-haiku-4-5-20251001': { contextWindow: 200000, maxOutputTokens: 64000, inputCostPer1M: 1.0, outputCostPer1M: 5.0, supportsVision: true, supportsTools: true, reasoning: false },
      'claude-sonnet-4-20250514': { contextWindow: 200000, maxOutputTokens: 64000, inputCostPer1M: 3.0, outputCostPer1M: 15.0, supportsVision: true, supportsTools: true, reasoning: false },
      'claude-opus-4-20250514': { contextWindow: 200000, maxOutputTokens: 32000, inputCostPer1M: 15.0, outputCostPer1M: 75.0, supportsVision: true, supportsTools: true, reasoning: false },
      'claude-3-7-sonnet': { contextWindow: 200000, maxOutputTokens: 64000, inputCostPer1M: 3.0, outputCostPer1M: 15.0, inputCacheReadCostPer1M: 0.3, supportsVision: true, supportsTools: true, reasoning: true },
      'claude-3-7-sonnet-20250219': { contextWindow: 200000, maxOutputTokens: 64000, inputCostPer1M: 3.0, outputCostPer1M: 15.0, inputCacheReadCostPer1M: 0.3, supportsVision: true, supportsTools: true, reasoning: true },
      'claude-3-5-sonnet-20241022': { contextWindow: 200000, maxOutputTokens: 8192, inputCostPer1M: 3.0, outputCostPer1M: 15.0, inputCacheReadCostPer1M: 0.3, supportsVision: true, supportsTools: true },
      'claude-3-5-sonnet-20240620': { contextWindow: 200000, maxOutputTokens: 8192, inputCostPer1M: 3.0, outputCostPer1M: 15.0, inputCacheReadCostPer1M: 0.3, supportsVision: true, supportsTools: true },
      'claude-3-5-haiku-20241022': { contextWindow: 200000, maxOutputTokens: 8192, inputCostPer1M: 1.0, outputCostPer1M: 5.0, inputCacheReadCostPer1M: 0.1, supportsVision: true, supportsTools: true },
      'claude-3-haiku-20240307': { contextWindow: 200000, maxOutputTokens: 4096, inputCostPer1M: 0.25, outputCostPer1M: 1.25, inputCacheReadCostPer1M: 0.03, supportsVision: true, supportsTools: true },
      'claude-3-opus-20240229': { contextWindow: 200000, maxOutputTokens: 4096, inputCostPer1M: 15.0, outputCostPer1M: 75.0, inputCacheReadCostPer1M: 1.5, supportsVision: true, supportsTools: true },
      'claude-3-sonnet-20240229': { contextWindow: 200000, maxOutputTokens: 4096, inputCostPer1M: 3.0, outputCostPer1M: 15.0, inputCacheReadCostPer1M: 0.3, supportsVision: true, supportsTools: true },
      'claude-sonnet-4-5': { contextWindow: 200000, maxOutputTokens: 64000, inputCostPer1M: 3.0, outputCostPer1M: 15.0, inputCacheReadCostPer1M: 0.3, supportsVision: true, supportsTools: true },
      'claude-haiku-4-5': { contextWindow: 200000, maxOutputTokens: 64000, inputCostPer1M: 1.0, outputCostPer1M: 5.0, inputCacheReadCostPer1M: 0.1, supportsVision: true, supportsTools: true },
      'claude-opus-4-5': { contextWindow: 200000, maxOutputTokens: 64000, inputCostPer1M: 5.0, outputCostPer1M: 25.0, inputCacheReadCostPer1M: 0.5, supportsVision: true, supportsTools: true },
      'claude-sonnet-4-0': { contextWindow: 200000, maxOutputTokens: 64000, inputCostPer1M: 3.0, outputCostPer1M: 15.0, inputCacheReadCostPer1M: 0.3, supportsVision: true, supportsTools: true },
      'claude-opus-4-0': { contextWindow: 200000, maxOutputTokens: 64000, inputCostPer1M: 5.0, outputCostPer1M: 25.0, inputCacheReadCostPer1M: 0.5, supportsVision: true, supportsTools: true },
      'claude-opus-4-1': { contextWindow: 200000, maxOutputTokens: 64000, inputCostPer1M: 5.0, outputCostPer1M: 25.0, inputCacheReadCostPer1M: 0.5, supportsVision: true, supportsTools: true },
      'claude-opus-4-1-20250805': { contextWindow: 200000, maxOutputTokens: 64000, inputCostPer1M: 5.0, outputCostPer1M: 25.0, inputCacheReadCostPer1M: 0.5, supportsVision: true, supportsTools: true },
      'claude-opus-4': { contextWindow: 200000, maxOutputTokens: 64000, inputCostPer1M: 5.0, outputCostPer1M: 25.0, inputCacheReadCostPer1M: 0.5, supportsVision: true, supportsTools: true },
      'claude-sonnet-4': { contextWindow: 200000, maxOutputTokens: 64000, inputCostPer1M: 3.0, outputCostPer1M: 15.0, inputCacheReadCostPer1M: 0.3, supportsVision: true, supportsTools: true },
      'claude-3': { contextWindow: 200000, maxOutputTokens: 4096, inputCostPer1M: 3.0, outputCostPer1M: 15.0, inputCacheReadCostPer1M: 0.3, supportsVision: true, supportsTools: true },
    },
    modelTransform: (raw) => ({
      id: raw.id,
      name: raw.display_name || raw.id,
      description: raw.description || '',
      // Anthropic's /v1/models returns max_input_tokens (true context window)
      // and max_tokens (max output). Prefer max_input_tokens; keep the
      // legacy max_tokens fallback for older API responses.
      contextLength: raw.max_input_tokens || raw.max_tokens || 0,
      maxOutputTokens: raw.max_tokens || 0,
      createdAt: raw.created_at,
      // Per-model effort levels and thinking types. Passed through verbatim;
      // registerDynamicPricingFromModels owns the interpretation.
      ...anthropicCapabilitiesOf(raw),
    }),
    modelFilter: (m) => m.id && m.display_name,
    compat: {},
  },

  // ─────────────────────────── CLAUDE CODE ───────────────────────────
  {
    key: 'claude-code',
    name: 'Claude Code',
    baseURL: 'https://api.anthropic.com/v1',
    sdkType: 'anthropic',
    authScheme: 'claude-code',
    fetchHeaders: {
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'claude-code-20250219,oauth-2025-04-20',
      'user-agent': 'claude-cli/2.1.2 (external, cli)',
      'x-app': 'cli',
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    sdkOptions: {
      defaultHeaders: {
        // TODO(PRD-082): All beta tokens here are from 2024-2025; Fable 5 /
        // Mythos 5 shipped June 2026 with always-on adaptive thinking. If
        // Phase 1 diagnostic logs show `stop_reason=end_turn + blocks={} +
        // tiny output_tokens`, refresh this header with the current 2026
        // beta tokens documented at platform.claude.com (and/or mirrored in
        // the Claude Code GitHub source).
        'anthropic-beta':
          'claude-code-20250219,oauth-2025-04-20,fine-grained-tool-streaming-2025-05-14,interleaved-thinking-2025-05-14,prompt-caching-2024-07-31,extended-cache-ttl-2025-04-11',
        'user-agent': 'claude-cli/2.1.2 (external, cli)',
        'x-app': 'cli',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
    },
    pagination: {
      enabled: true,
      pageSize: 100,
      cursorParam: 'after_id',
      hasMoreField: 'has_more',
    },
    capabilities: {
      text: { supportsStreaming: true, supportsTools: true },
      vision: { supportsStreaming: true },
    },
    recommendedModels: [
      'claude-opus-5',
      'claude-sonnet-5',
      'claude-fable-5',
      'claude-opus-4-8',
      'claude-opus-4-7',
      'claude-opus-4-6',
      'claude-sonnet-4-6',
      'claude-haiku-4-5-20251001',
      'claude-opus-4-5-20251101',
      'claude-sonnet-4-5-20250929',
    ],
    fallbackModels: [
      'claude-opus-5',
      'claude-sonnet-5',
      'claude-fable-5',
      'claude-opus-4-8',
      'claude-opus-4-7',
      'claude-opus-4-6',
      'claude-sonnet-4-6',
      'claude-haiku-4-5-20251001',
      'claude-opus-4-5-20251101',
      'claude-sonnet-4-5-20250929',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-fable-5-1',
    ],
    fallbackVisionModels: ['claude-opus-5', 'claude-sonnet-5', 'claude-fable-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-4-6'],
    modelTransform: (raw) => ({
      id: raw.id,
      name: raw.display_name || raw.id,
      description: raw.description || '',
      // Prefer max_input_tokens (true context window). max_tokens is max
      // output; kept as legacy fallback for older API responses.
      contextLength: raw.max_input_tokens || raw.max_tokens || 0,
      maxOutputTokens: raw.max_tokens || 0,
      createdAt: raw.created_at,
      ...anthropicCapabilitiesOf(raw),
    }),
    compat: {},
  },

  // ─────────────────────────── GEMINI ───────────────────────────
  {
    key: 'gemini',
    name: 'Gemini',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta',
    sdkType: 'gemini',
    authScheme: 'query-param',
    responseDataPath: 'models',
    pagination: {
      enabled: true,
      pageSize: 100,
      limitParam: 'pageSize',
      cursorParam: 'pageToken',
      hasMoreField: 'nextPageToken',
    },
    capabilities: {
      text: { supportsStreaming: true, supportsTools: true },
      vision: { supportsStreaming: true },
      imageGen: {
        models: ['gemini-3.1-flash-image-preview', 'gemini-3-pro-image-preview'],
        operations: ['generate'],
        defaultModel: 'gemini-3.1-flash-image-preview',
        supportedAspectRatios: ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'],
        supportedResolutions: ['1K', '2K', '4K'],
        supportsGoogleSearch: true,
      },
    },
    recommendedModels: ['gemini-3.1-pro-preview', 'gemini-2.5-pro', 'gemini-2.5-flash'],
    fallbackModels: ['gemini-3.1-pro-preview', 'gemini-3-flash-preview', 'gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'],
    fallbackVisionModels: ['gemini-3.1-pro-preview', 'gemini-2.5-pro'],
    modelMetadata: {
      'gemini-3.1-pro-preview': { contextWindow: 1048576, maxOutputTokens: 65536, inputCostPer1M: 2.0, outputCostPer1M: 12.0, supportsVision: true, supportsTools: true, reasoning: true },
      'gemini-3-flash-preview': { contextWindow: 1048576, maxOutputTokens: 65536, inputCostPer1M: 0.5, outputCostPer1M: 3.0, supportsVision: true, supportsTools: true, reasoning: false },
      'gemini-2.5-pro': { contextWindow: 1048576, maxOutputTokens: 65536, inputCostPer1M: 1.25, outputCostPer1M: 10.0, supportsVision: true, supportsTools: true, reasoning: true },
      'gemini-2.5-flash': { contextWindow: 1048576, maxOutputTokens: 65536, inputCostPer1M: 0.3, outputCostPer1M: 2.5, supportsVision: true, supportsTools: true, reasoning: true },
      'gemini-2.5-flash-lite': { contextWindow: 1048576, maxOutputTokens: 65536, inputCostPer1M: 0.1, outputCostPer1M: 0.4, supportsVision: true, supportsTools: true, reasoning: false },
      // Gemini 3 Pro (preview): $2 in / $12 out, cached reads $0.20 (≤200k tier)
      // per ai.google.dev/gemini-api/docs/pricing, as of 2026-08-01. 
      'gemini-3-pro-preview': { contextWindow: 1048576, maxOutputTokens: 65536, inputCostPer1M: 2.0, outputCostPer1M: 12.0, inputCacheReadCostPer1M: 0.2, supportsVision: true, supportsTools: true, reasoning: true },
      'gemini-1.5-flash': { contextWindow: 1048576, maxOutputTokens: 8192, inputCostPer1M: 0.075, outputCostPer1M: 0.3, inputCacheReadCostPer1M: 0.01875, supportsVision: true, supportsTools: true },
      'gemini-1.5-pro': { contextWindow: 2097152, maxOutputTokens: 8192, inputCostPer1M: 1.25, outputCostPer1M: 5.0, inputCacheReadCostPer1M: 0.3125, supportsVision: true, supportsTools: true },
      'gemini-2.0-flash': { contextWindow: 1048576, maxOutputTokens: 8192, inputCostPer1M: 0.1, outputCostPer1M: 0.4, inputCacheReadCostPer1M: 0.025, supportsVision: true, supportsTools: true },
      'gemini-2.0-flash-exp': { contextWindow: 1048576, maxOutputTokens: 8192, inputCostPer1M: 0.1, outputCostPer1M: 0.4, inputCacheReadCostPer1M: 0.025, supportsVision: true, supportsTools: true },
      'gemini-2.5-flash-image': { contextWindow: 1048576, maxOutputTokens: 65536, inputCostPer1M: 0.15, outputCostPer1M: 0.6, supportsVision: true, supportsTools: true },
      'gemini-3.1-flash-image-preview': { contextWindow: 1048576, maxOutputTokens: 65536, inputCostPer1M: 0.5, outputCostPer1M: 3.0, supportsVision: true, supportsTools: true },
      'gemini-3.5-flash': { contextWindow: 1048576, maxOutputTokens: 65536, inputCostPer1M: 0.35, outputCostPer1M: 2.1, supportsVision: true, supportsTools: true },
      // Context limits match Google's live catalog for the same models.
      'gemini-3.8-flash': { contextWindow: 1048576, maxOutputTokens: 65536, ...LIST_PRICE.gemini38Flash, supportsVision: true, supportsTools: true, reasoning: true },
      'gemini-3.1-flash-lite': { contextWindow: 1048576, maxOutputTokens: 65535, inputCostPer1M: 0.25, outputCostPer1M: 1.5, inputCacheReadCostPer1M: 0.025, supportsVision: true, supportsTools: true, reasoning: true },
      'gemini-3.6-flash-high': { contextWindow: 1048576, maxOutputTokens: 65536, inputCostPer1M: 0.5, outputCostPer1M: 3.0, supportsVision: true, supportsTools: true },
      'gemini-3.6-flash-medium': { contextWindow: 1048576, maxOutputTokens: 65536, inputCostPer1M: 0.5, outputCostPer1M: 3.0, supportsVision: true, supportsTools: true },
      'gemini-3.6-flash-low': { contextWindow: 1048576, maxOutputTokens: 65536, inputCostPer1M: 0.5, outputCostPer1M: 3.0, supportsVision: true, supportsTools: true },
      'gemini-3-flash': { contextWindow: 1048576, maxOutputTokens: 65536, inputCostPer1M: 0.5, outputCostPer1M: 3.0, supportsVision: true, supportsTools: true },
      'gemini-pro': { contextWindow: 32768, maxOutputTokens: 8192, inputCostPer1M: 0.5, outputCostPer1M: 1.5, supportsVision: true, supportsTools: true },
      'gemini-3-pro': { contextWindow: 1048576, maxOutputTokens: 65536, inputCostPer1M: 2.0, outputCostPer1M: 12.0, inputCacheReadCostPer1M: 0.2, supportsVision: true, supportsTools: true },
      'gemini-2.5-pro-exp-03-25': { contextWindow: 1048576, maxOutputTokens: 65536, inputCostPer1M: 1.25, outputCostPer1M: 10.0, supportsVision: true, supportsTools: true },
      'gemini-2.5-flash-thinking': { contextWindow: 1048576, maxOutputTokens: 65536, inputCostPer1M: 0.15, outputCostPer1M: 0.60, supportsVision: true, supportsTools: true },
      'gemini-3': { contextWindow: 1048576, maxOutputTokens: 65536, inputCostPer1M: 0.5, outputCostPer1M: 3.0, supportsVision: true, supportsTools: true },
      'gemini-2.5': { contextWindow: 1048576, maxOutputTokens: 65536, inputCostPer1M: 0.3, outputCostPer1M: 2.5, supportsVision: true, supportsTools: true },
      // Published rates, ai.google.dev/gemini-api/docs/pricing (2026-08-01).
      'gemini-2.0-flash-lite': { contextWindow: 1048576, maxOutputTokens: 8192, inputCostPer1M: 0.075, outputCostPer1M: 0.3, supportsVision: true, supportsTools: true, reasoning: false },
      'gemini-flash-lite-latest': { contextWindow: 1048576, maxOutputTokens: 65536, inputCostPer1M: 0.1, outputCostPer1M: 0.4, supportsVision: true, supportsTools: true, reasoning: false },
      'gemini-omni-flash-preview': { contextWindow: 1048576, maxOutputTokens: 65536, inputCostPer1M: 0.3, outputCostPer1M: 2.5, supportsVision: true, supportsTools: true, reasoning: false },
      // Google publishes no SEPARATE per-token rate for the Antigravity IDE
      // build or the Deep Research products — they are metered as the Gemini 3
      // Pro tier they run on, so that is the rate recorded here rather than a
      // number invented for them.
      'antigravity-preview-05-2026': { contextWindow: 1048576, maxOutputTokens: 65536, inputCostPer1M: 2.0, outputCostPer1M: 12.0, inputCacheReadCostPer1M: 0.2, supportsVision: true, supportsTools: true, reasoning: true },
      'deep-research-pro-preview-12-2025': { contextWindow: 1048576, maxOutputTokens: 65536, inputCostPer1M: 2.0, outputCostPer1M: 12.0, supportsVision: true, supportsTools: true, reasoning: true },
      'deep-research-max-preview-04-2026': { contextWindow: 1048576, maxOutputTokens: 65536, inputCostPer1M: 2.0, outputCostPer1M: 12.0, supportsVision: true, supportsTools: true, reasoning: true },
    },
    modelTransform: (raw) => ({
      id: raw.name?.replace('models/', '') || raw.id,
      name: raw.displayName || raw.name?.replace('models/', '') || raw.id,
      description: raw.description || '',
      contextLength: raw.inputTokenLimit || 0,
      outputTokenLimit: raw.outputTokenLimit || 0,
    }),
    modelFilter: (m) => m.name && m.supportedGenerationMethods?.includes('generateContent'),
    compat: {},
    sdkOptions: {},
  },


  // ─────────────────────────── ANTIGRAVITY ───────────────────────────
  // Google's Antigravity CLI (agy), driven over the Agent Client Protocol by
  // services/ai/antigravityAcp. The user signs in to agy with their Google AI
  // plan; AGNT runs every tool itself. Models are agy's session model options;
  // the thinking level is a separate option (reasoning_effort → thought_level).
  {
    key: 'antigravity',
    name: 'Antigravity',
    // Informational only: requests go through the local agy process.
    baseURL: 'https://antigravity.google',
    sdkType: 'openai',
    authScheme: 'antigravity',
    capabilities: {
      text: { supportsStreaming: true, supportsTools: true },
      vision: { supportsStreaming: true },
      imageGen: {
        models: ['nano-banana-2'],
        operations: ['generate'],
        defaultModel: 'nano-banana-2',
        supportedAspectRatios: ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'],
      },
    },
    // The live list comes from agy (AntigravityAcpAuthManager.checkApiUsable);
    // this static list is only its fallback. Ids verified against agy 1.5.17
    // session model options on a Google AI Pro account, 2026-11-25.
    recommendedModels: [
      'gemini-4-neon',
      'gemini-4-carbon',
      'gemini-3.8-flash',
    ],
    fallbackModels: [
      'gemini-4-neon',
      'gemini-4-carbon',
      'gemini-4-argon',
      'gemini-4-hydrogen',
      'gemini-pro-orchestrator-neon',
      'gemini-pro-orchestrator',
      'gemini-pro-orchestrator-argon',
      'gemini-3.8-flash',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'gpt-oss-120b-medium',
    ],
    fallbackVisionModels: [
      'gemini-4-neon',
      'gemini-4-carbon',
      'gemini-4-hydrogen',
      'gemini-3.8-flash',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
    ],
    // Prices are the vendor's metered API rate for the same model, so the
    // ledger records what the plan's usage would have cost (as notional spend:
    // antigravity is a subscription provider). Context windows are kept
    // conservative so AGNT's context management trims before agy would refuse.
    // An Orchestrator turn is split between planner and executor, and agy
    // reports one total, so it is priced at the planner's rate: an upper bound.
    // gpt-oss-120b-medium is open-weight with no first-party metered price;
    // it carries Groq's published rate for the same model (console.groq.com/
    // docs/models, 2026-09-30) so it is neither unknown nor shown as free.
    modelMetadata: {
      'gemini-4-neon': { contextWindow: 524288, maxOutputTokens: 65536, ...LIST_PRICE.gemini4Neon, supportsVision: true, supportsTools: true, reasoning: true },
      'gemini-4-carbon': { contextWindow: 524288, maxOutputTokens: 65536, ...LIST_PRICE.gemini4Carbon, supportsVision: true, supportsTools: true, reasoning: true },
      'gemini-4-argon': { contextWindow: 524288, maxOutputTokens: 65536, ...LIST_PRICE.gemini4Argon, supportsVision: true, supportsTools: true, reasoning: true },
      'gemini-4-hydrogen': { contextWindow: 524288, maxOutputTokens: 65536, ...LIST_PRICE.gemini4Hydrogen, supportsVision: true, supportsTools: true, reasoning: true },
      'gemini-pro-orchestrator-neon': { contextWindow: 524288, maxOutputTokens: 65536, ...LIST_PRICE.gemini4Neon, supportsVision: true, supportsTools: true, reasoning: true },
      'gemini-pro-orchestrator': { contextWindow: 524288, maxOutputTokens: 65536, ...LIST_PRICE.gemini4Neon, supportsVision: true, supportsTools: true, reasoning: true },
      'gemini-pro-orchestrator-argon': { contextWindow: 524288, maxOutputTokens: 65536, ...LIST_PRICE.gemini4Argon, supportsVision: true, supportsTools: true, reasoning: true },
      'gemini-3.8-flash': { contextWindow: 524288, maxOutputTokens: 65536, ...LIST_PRICE.gemini38Flash, supportsVision: true, supportsTools: true, reasoning: true },
      'claude-opus-5-5': { contextWindow: 200000, maxOutputTokens: 64000, ...LIST_PRICE.claudeOpus55, supportsVision: true, supportsTools: true, reasoning: true },
      'claude-sonnet-5-5': { contextWindow: 200000, maxOutputTokens: 64000, ...LIST_PRICE.claudeSonnet55, supportsVision: true, supportsTools: true, reasoning: true },
      'gpt-oss-120b-medium': { contextWindow: 131072, maxOutputTokens: 32768, inputCostPer1M: 0.15, outputCostPer1M: 0.6, supportsVision: false, supportsTools: true, reasoning: true },
    },
    compat: {},
    sdkOptions: {},
  },

  // ─────────────────────────── GROKAI (xAI) ───────────────────────────
  {
    key: 'grokai',
    name: 'Grok AI',
    baseURL: 'https://api.x.ai/v1',
    sdkType: 'openai',
    authScheme: 'bearer',
    capabilities: {
      text: { supportsStreaming: true, supportsTools: true },
      vision: { supportsStreaming: true },
      imageGen: {
        models: ['grok-imagine-image-pro', 'grok-imagine-image'],
        operations: ['generate'],
        defaultModel: 'grok-imagine-image-pro',
        supportedFormats: ['url', 'b64_json'],
        maxImages: 10,
        supportsRevisedPrompt: true,
      },
    },
    recommendedModels: ['grok-4.7', 'grok-4.3'],
    fallbackModels: ['grok-4.7', 'grok-4.6', 'grok-4.5', 'grok-4.3', 'grok-4.20-0309-reasoning', 'grok-4.20-0309-non-reasoning'],
    fallbackVisionModels: ['grok-4.3'],
    modelMetadata: {
      // Prices from xAI's own GET /v1/models (2026-09-23); limits, tools,
      // reasoning and image input from OpenRouter's xAI endpoint (2026-09-30).
      'grok-4.7': { contextWindow: 500000, maxOutputTokens: 450000, inputCostPer1M: 2.0, outputCostPer1M: 6.0, inputCacheReadCostPer1M: 0.5, supportsVision: true, supportsTools: true, reasoning: true },
      'grok-4.6': { contextWindow: 500000, maxOutputTokens: 450000, inputCostPer1M: 2.0, outputCostPer1M: 6.0, inputCacheReadCostPer1M: 0.5, supportsVision: true, supportsTools: true, reasoning: true },
      'grok-4-0709': { contextWindow: 256000, maxOutputTokens: 131072, inputCostPer1M: 3.0, outputCostPer1M: 15.0, supportsVision: true, supportsTools: true, reasoning: true },
      'grok-4-1-fast-reasoning': { contextWindow: 2000000, maxOutputTokens: 131072, inputCostPer1M: 0.2, outputCostPer1M: 0.5, supportsVision: false, supportsTools: true, reasoning: true },
      'grok-code-fast-1': { contextWindow: 256000, maxOutputTokens: 131072, inputCostPer1M: 0.2, outputCostPer1M: 1.5, supportsVision: false, supportsTools: true, reasoning: true },
      'grok-3': { contextWindow: 131072, maxOutputTokens: 131072, inputCostPer1M: 3.0, outputCostPer1M: 15.0, supportsVision: false, supportsTools: true, reasoning: false },
      'grok-3-mini': { contextWindow: 131072, maxOutputTokens: 131072, inputCostPer1M: 0.3, outputCostPer1M: 0.5, supportsVision: false, supportsTools: true, reasoning: true },
      'grok-4.3': { contextWindow: 131072, maxOutputTokens: 131072, inputCostPer1M: 0.30, outputCostPer1M: 1.00, inputCacheReadCostPer1M: 0.03, supportsVision: true, supportsTools: true, reasoning: true },
      'grok-4.20': { contextWindow: 1000000, maxOutputTokens: 131072, inputCostPer1M: 1.25, outputCostPer1M: 2.50, inputCacheReadCostPer1M: 0.20, supportsVision: true, supportsTools: true, reasoning: true },
      'grok-4.20-0309-non-reasoning': { contextWindow: 1000000, maxOutputTokens: 131072, inputCostPer1M: 1.25, outputCostPer1M: 2.50, inputCacheReadCostPer1M: 0.20, supportsVision: true, supportsTools: true, reasoning: false },
      'grok-4.20-0309-reasoning': { contextWindow: 1000000, maxOutputTokens: 131072, inputCostPer1M: 1.25, outputCostPer1M: 2.50, inputCacheReadCostPer1M: 0.20, supportsVision: true, supportsTools: true, reasoning: true },
      'grok-beta': { contextWindow: 131072, maxOutputTokens: 8192, inputCostPer1M: 2.00, outputCostPer1M: 6.00, supportsVision: true, supportsTools: true },
      'grok-4': { contextWindow: 131072, maxOutputTokens: 131072, inputCostPer1M: 2.00, outputCostPer1M: 6.00, supportsVision: true, supportsTools: true },
      'grok-2-image': { contextWindow: 131072, maxOutputTokens: 8192, inputCostPer1M: 5.00, outputCostPer1M: 15.00, supportsVision: true, supportsTools: false },
      'grok-imagine-image': { contextWindow: 131072, maxOutputTokens: 8192, inputCostPer1M: 5.00, outputCostPer1M: 15.00, supportsVision: true, supportsTools: false },
      'grok-imagine-image-pro': { contextWindow: 131072, maxOutputTokens: 8192, inputCostPer1M: 5.00, outputCostPer1M: 15.00, supportsVision: true, supportsTools: false },
      'grok-ai': { contextWindow: 131072, maxOutputTokens: 131072, inputCostPer1M: 2.00, outputCostPer1M: 6.00, supportsVision: true, supportsTools: true },
    },
    compat: {},
    sdkOptions: {},
  },


  // ─────────────────────────── GROK BUILD CLI ───────────────────────────
  {
    key: 'grok-build',
    name: 'Grok Build',
    // LIVE endpoint. The local `grok` CLI authenticates against this proxy and
    // AGNT reuses that session over HTTP (see LlmService) rather than spawning
    // the CLI — same borrowed-OAuth pattern as openai-codex / claude-code.
    baseURL: 'https://cli-chat-proxy.grok.com/v1',
    sdkType: 'openai',
    authScheme: 'grok-build',
    capabilities: {
      // Verified live 2026-07-27 against the proxy: /chat/completions accepts
      // `tools` and returns tool_calls with finish_reason 'tool_calls', and
      // reports prompt_tokens_details.cached_tokens. Full AGNT tool registry.
      text: { supportsStreaming: true, supportsTools: true },
    },
    // The CLI's own model list, live 2026-09-30, offered only grok-4.7.
    recommendedModels: ['grok-4.7', 'grok-4.5'],
    fallbackModels: ['grok-4.7', 'grok-4.5'],
    modelMetadata: {
      // Subscription-included ($0). Context window from xAI's GET /v1/models.
      'grok-4.7': {
        contextWindow: 500000,
        maxOutputTokens: 65536,
        inputCostPer1M: 0,
        outputCostPer1M: 0,
        supportsVision: false,
        supportsTools: true, // HTTP proxy transport — see capabilities.text above
        reasoning: true,
      },
      'grok-4.5': {
        contextWindow: 512000,
        maxOutputTokens: 65536,
        inputCostPer1M: 0,
        outputCostPer1M: 0,
        supportsVision: false,
        supportsTools: true, // HTTP proxy transport — see capabilities.text above
        reasoning: true,
      },
    },
    compat: {},
    sdkOptions: {},
  },

];
