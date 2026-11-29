export const PROVIDER_CONFIGS_PART_B = [
  // ─────────────────────────── CURSOR AGENT CLI ───────────────────────────
  {
    key: 'cursor-cli',
    name: 'Cursor',
    baseURL: 'https://api2.cursor.sh/v1',
    sdkType: 'openai',
    authScheme: 'cursor-cli',
    capabilities: {
      // supportsTools FALSE: `cursor-agent -p` is a subprocess that prints a
      // result and exposes no function-calling interface, so CursorCliClient
      // cannot forward schemas. Unlike grok-build there is no reachable HTTP
      // endpoint to borrow — the auth manager can read no token from the
      // session (apiStatus 401), so the subprocess is the only transport.
      // The orchestrator reads this via providerSupportsTools() below.
      text: { supportsStreaming: true, supportsTools: false },
    },
    recommendedModels: ['cursor-grok-4.5-high', 'composer-2.5', 'auto'],
    fallbackModels: ['cursor-grok-4.5-high', 'composer-2.5', 'auto', 'gpt-5.2', 'claude-opus-5-high'],
    // Cursor bills a flat subscription and exposes ~190 routing aliases
    // (every model × reasoning level × -fast). None of them meter per token, so
    // $0 charged is the truthful figure for all of them — the same convention
    // the enumerated entries below already use. Without this, each new alias
    // Cursor ships silently becomes an "unpriced" call.
    defaultModelMetadata: {
      contextWindow: 256000,
      maxOutputTokens: 65536,
      inputCostPer1M: 0,
      outputCostPer1M: 0,
      supportsVision: false,
      supportsTools: false, // CLI transport — see capabilities.text above
      reasoning: true,
    },
    modelMetadata: {
      // The DEFAULT model. Cursor does not publish per-model context limits
      // for its proxy; composer parity (256k) is a conservative floor. Without
      // an entry the generic 128k fallback applied — halving the tool/context
      // budget of the model every cursor-cli chat starts on.
      'cursor-grok-4.5-high': {
        contextWindow: 256000,
        maxOutputTokens: 65536,
        inputCostPer1M: 0,
        outputCostPer1M: 0,
        supportsVision: false,
        supportsTools: false, // CLI transport — see capabilities.text above
        reasoning: true,
      },
      'composer-2.5': {
        contextWindow: 256000,
        maxOutputTokens: 65536,
        inputCostPer1M: 0,
        outputCostPer1M: 0,
        supportsVision: false,
        supportsTools: false, // CLI transport — see capabilities.text above
        reasoning: true,
      },
      // Same deliberate 0/0 as the entries above: Cursor is a flat
      // subscription with no per-token metering exposed, so $0 charged is the
      // truthful figure (SUBSCRIPTION_PROVIDERS documents the convention).
      // Without these two entries the remaining offered models priced as
      // NULL — unknown — which is a different and wrong claim.
      auto: {
        contextWindow: 256000,
        maxOutputTokens: 65536,
        inputCostPer1M: 0, // router id — underlying model composition unknowable
        outputCostPer1M: 0,
        supportsVision: false,
        supportsTools: false, // CLI transport — see capabilities.text above
        reasoning: true,
      },
      'claude-opus-5-high': {
        contextWindow: 200000,
        maxOutputTokens: 65536,
        inputCostPer1M: 0,
        outputCostPer1M: 0,
        supportsVision: false,
        supportsTools: false, // CLI transport — see capabilities.text above
        reasoning: true,
      },
    },
    compat: {},
    sdkOptions: {},
  },

  // ─────────────────────────── GROQ ───────────────────────────
  {
    key: 'groq',
    name: 'Groq',
    baseURL: 'https://api.groq.com/openai/v1',
    sdkType: 'openai',
    authScheme: 'bearer',
    capabilities: {
      text: { supportsStreaming: true, supportsTools: true },
      // Image input on the shared tier: qwen/qwen3.8-27b (console.groq.com/docs/
      // models, 2026-09-30). The Llama-4 models this named are no longer served;
      // Llama 3.x moved to Enterprise-only.
      vision: { supportsStreaming: true },
    },
    recommendedModels: ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b'],
    fallbackModels: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'],
    fallbackVisionModels: ['qwen/qwen3.8-27b'],
    modelMetadata: {
      // console.groq.com/docs/models, 2026-09-30.
      'qwen/qwen3.8-27b': { contextWindow: 131072, maxOutputTokens: 16384, inputCostPer1M: 0.80, outputCostPer1M: 4.00, supportsVision: true, supportsTools: true, reasoning: true },
      'openai/gpt-oss-120b': { contextWindow: 131072, maxOutputTokens: 65536, inputCostPer1M: 0.15, outputCostPer1M: 0.6, supportsVision: false, supportsTools: true, reasoning: false },
      'openai/gpt-oss-20b': { contextWindow: 131072, maxOutputTokens: 65536, inputCostPer1M: 0.075, outputCostPer1M: 0.3, supportsVision: false, supportsTools: true, reasoning: false },
      'llama-3.3-70b-versatile': { contextWindow: 131072, maxOutputTokens: 32768, inputCostPer1M: 0.59, outputCostPer1M: 0.79, supportsVision: false, supportsTools: true, reasoning: false },
      'llama-3.1-8b-instant': { contextWindow: 131072, maxOutputTokens: 131072, inputCostPer1M: 0.05, outputCostPer1M: 0.08, supportsVision: false, supportsTools: true, reasoning: false },
      'qwen/qwen3-32b': { contextWindow: 131072, maxOutputTokens: 32768, inputCostPer1M: 0.29, outputCostPer1M: 0.59, supportsVision: false, supportsTools: true, reasoning: false },
      'meta-llama/llama-4-scout-17b-16e-instruct': { contextWindow: 131072, maxOutputTokens: 32768, inputCostPer1M: 0.11, outputCostPer1M: 0.34, supportsVision: true, supportsTools: true, reasoning: false },
      'meta-llama/llama-4-maverick-17b-128e-instruct': { contextWindow: 131072, maxOutputTokens: 32768, inputCostPer1M: 0.20, outputCostPer1M: 0.60, supportsVision: true, supportsTools: true, reasoning: false },
      'llama-3.1-70b-versatile': { contextWindow: 131072, maxOutputTokens: 8192, inputCostPer1M: 0.59, outputCostPer1M: 0.79, supportsVision: false, supportsTools: true },
      'llama-3.1-70b': { contextWindow: 131072, maxOutputTokens: 8192, inputCostPer1M: 0.59, outputCostPer1M: 0.79, supportsVision: false, supportsTools: true },
      'llama-3.3-70b': { contextWindow: 131072, maxOutputTokens: 32768, inputCostPer1M: 0.59, outputCostPer1M: 0.79, supportsVision: false, supportsTools: true },
      'llama-3.2-1b-instruct': { contextWindow: 131072, maxOutputTokens: 8192, inputCostPer1M: 0.05, outputCostPer1M: 0.08, supportsVision: false, supportsTools: true },
      'moonshotai/kimi-k2-instruct': { contextWindow: 131072, maxOutputTokens: 8192, inputCostPer1M: 0.60, outputCostPer1M: 2.50, supportsVision: false, supportsTools: true },
      'mistralai/mixtral-8x7b-instruct': { contextWindow: 32768, maxOutputTokens: 4096, inputCostPer1M: 0.60, outputCostPer1M: 1.80, supportsVision: false, supportsTools: true },
      'mistral-large-latest': { contextWindow: 128000, maxOutputTokens: 8192, inputCostPer1M: 2.00, outputCostPer1M: 6.00, supportsVision: false, supportsTools: true },
      // Compound is an agentic SYSTEM: Groq bills it at the rates of the models
      // it routes to, which are the Llama tiers below. Recording those is the
      // closest thing to a published figure that exists for it.
      'groq/compound': { contextWindow: 131072, maxOutputTokens: 32768, inputCostPer1M: 0.59, outputCostPer1M: 0.79, supportsVision: false, supportsTools: true },
      'groq/compound-mini': { contextWindow: 131072, maxOutputTokens: 32768, inputCostPer1M: 0.05, outputCostPer1M: 0.08, supportsVision: false, supportsTools: true },
      'allam-2-7b': { contextWindow: 4096, maxOutputTokens: 4096, inputCostPer1M: 0.05, outputCostPer1M: 0.08, supportsVision: false, supportsTools: false },
    },
    modelTransform: (raw) => ({
      id: raw.id,
      name: raw.id,
      description: '',
      createdAt: raw.created,
      ownedBy: raw.owned_by,
      contextWindow: raw.context_window || 0,
      active: raw.active,
    }),
    modelFilter: (m) => m.id && m.active !== false,
    compat: {},
    sdkOptions: {},
  },

  // ─────────────────────────── AGNT ───────────────────────────
  // AGNT Models: the model included with AGNT Pro. OpenAI-compatible, served by
  // models.agnt.gg, credentialed by the account session rather than a stored
  // key (see AuthManager.getValidAccessToken). Free accounts are refused by the
  // service with a plan message; the app shows the Pro gate instead.
  {
    key: 'agnt',
    name: 'AGNT',
    baseURL: 'https://models.agnt.gg/models/v1',
    sdkType: 'openai',
    authScheme: 'bearer',
    included: true,
    // Listed live from models.agnt.gg/models/v1/models, which answers without a
    // key (verified 2026-09-30), so a model added to AGNT Models appears here
    // without an app release. Was `staticModels: true`.
    modelListingKeyOptional: true,
    capabilities: {
      text: { supportsStreaming: true, supportsTools: true },
      vision: { supportsStreaming: true },
    },
    recommendedModels: ['agnt-flash'],
    fallbackModels: ['agnt-flash'],
    modelMetadata: {
      // Published pay-as-you-go rates; the plan's included credits make most calls $0.
      'agnt-flash': { contextWindow: 1000000, maxOutputTokens: 65536, inputCostPer1M: 0.4, outputCostPer1M: 1.6, inputCacheReadCostPer1M: 0.008, supportsVision: true, supportsTools: true },
    },
    compat: {},
    sdkOptions: {},
  },

  // ─────────────────────────── DEEPSEEK ───────────────────────────
  {
    key: 'deepseek',
    name: 'DeepSeek',
    baseURL: 'https://api.deepseek.com',
    sdkType: 'openai',
    authScheme: 'bearer',
    capabilities: {
      text: { supportsStreaming: true, supportsTools: true },
    },
    // The two models DeepSeek's API serves (api-docs.deepseek.com, 2026-09-30).
    // deepseek-chat / deepseek-reasoner are retired names.
    recommendedModels: ['deepseek-flash', 'deepseek-v4-pro'],
    fallbackModels: ['deepseek-flash', 'deepseek-v4-pro'],
    modelMetadata: {
      // Peak-hour rates (off-peak is half): over-reporting cost is the safer
      // error. Both default to thinking mode. Flash accepts images; Pro does not.
      'deepseek-flash': { contextWindow: 1048576, maxOutputTokens: 384000, inputCostPer1M: 0.3, outputCostPer1M: 1.2, inputCacheReadCostPer1M: 0.006, supportsVision: true, supportsTools: true, reasoning: true },
      'deepseek-v4-pro': { contextWindow: 1048576, maxOutputTokens: 384000, inputCostPer1M: 1.32, outputCostPer1M: 3.96, inputCacheReadCostPer1M: 0.044, supportsVision: false, supportsTools: true, reasoning: true },
      'deepseek-chat': { contextWindow: 128000, maxOutputTokens: 8192, inputCostPer1M: 0.28, outputCostPer1M: 0.42, supportsVision: false, supportsTools: true, reasoning: false },
      'deepseek-reasoner': { contextWindow: 128000, maxOutputTokens: 64000, inputCostPer1M: 0.28, outputCostPer1M: 0.42, supportsVision: false, supportsTools: true, reasoning: true },
      'deepseek-v4-flash': { contextWindow: 128000, maxOutputTokens: 8192, inputCostPer1M: 0.14, outputCostPer1M: 0.28, inputCacheReadCostPer1M: 0.014, supportsVision: false, supportsTools: true },
    },
    compat: {},
    sdkOptions: {},
  },

  // ─────────────────────────── OPENROUTER ───────────────────────────
  // App attribution headers per https://openrouter.ai/docs/app-attribution.
  // Sent on every OpenRouter request (chat/completions AND model listing) so
  // all AGNT instances aggregate under one app on OpenRouter leaderboards.
  {
    key: 'openrouter',
    name: 'OpenRouter',
    baseURL: 'https://openrouter.ai/api/v1',
    sdkType: 'openai',
    authScheme: 'bearer',
    // Send BOTH `X-Title` (legacy backward-compat) and `X-OpenRouter-Title`
    // (newer name). OpenRouter's docs are inconsistent about which one
    // currently controls the rankings/analytics title; sending both costs
    // nothing and guarantees the app shows as "AGNT" (or $OPENROUTER_APP_TITLE)
    // regardless of which header OpenRouter actually reads.
    sdkOptions: {
      defaultHeaders: {
        'HTTP-Referer': process.env.OPENROUTER_APP_REFERER || 'https://agnt.gg',
        'X-Title': process.env.OPENROUTER_APP_TITLE || 'AGNT',
        'X-OpenRouter-Title': process.env.OPENROUTER_APP_TITLE || 'AGNT',
        'X-OpenRouter-Categories':
          process.env.OPENROUTER_APP_CATEGORIES || 'cli-agent,personal-agent',
      },
    },
    fetchHeaders: {
      'HTTP-Referer': process.env.OPENROUTER_APP_REFERER || 'https://agnt.gg',
      'X-Title': process.env.OPENROUTER_APP_TITLE || 'AGNT',
      'X-OpenRouter-Title': process.env.OPENROUTER_APP_TITLE || 'AGNT',
      'X-OpenRouter-Categories':
        process.env.OPENROUTER_APP_CATEGORIES || 'cli-agent,personal-agent',
    },
    capabilities: {
      text: { supportsStreaming: true, supportsTools: true },
      vision: { supportsStreaming: true },
    },
    recommendedModels: ['openai/gpt-5.2', 'anthropic/claude-sonnet-4.6', 'google/gemini-2.5-pro'],
    fallbackModels: [
      'openai/gpt-5.2',
      'openai/gpt-4.1',
      'openai/o4-mini',
      'anthropic/claude-sonnet-4.6',
      'anthropic/claude-haiku-4.5',
      'google/gemini-2.5-pro',
      'google/gemini-2.5-flash',
      'x-ai/grok-4.7',
      'deepseek/deepseek-chat',
      'meta-llama/llama-3.3-70b-instruct',
    ],
    fallbackVisionModels: [
      'openai/gpt-5.2',
      'openai/gpt-4.1',
      'anthropic/claude-sonnet-4.6',
      'google/gemini-2.5-pro',
    ],
    modelMetadata: {
      'meta-llama/llama-3.3-70b-instruct': { contextWindow: 131072, maxOutputTokens: 8192, inputCostPer1M: 0.59, outputCostPer1M: 0.79, supportsVision: false, supportsTools: true },
      'meta-llama/llama-3.1-70b-instruct': { contextWindow: 131072, maxOutputTokens: 8192, inputCostPer1M: 0.59, outputCostPer1M: 0.79, supportsVision: false, supportsTools: true },
      'mistralai/mixtral-8x7b-instruct': { contextWindow: 32768, maxOutputTokens: 4096, inputCostPer1M: 0.60, outputCostPer1M: 1.80, supportsVision: false, supportsTools: true },
      'openrouter/owl-alpha': { contextWindow: 131072, maxOutputTokens: 8192, inputCostPer1M: 0.50, outputCostPer1M: 2.00, supportsVision: false, supportsTools: true },
      'adamo1139/Hermes-3-Llama-3.1-8B-FP8-Dynamic': { contextWindow: 131072, maxOutputTokens: 8192, inputCostPer1M: 0.20, outputCostPer1M: 0.20, supportsVision: false, supportsTools: true },
      'Qwen/Qwen3-235B-A22B-Instruct-2507': { contextWindow: 131072, maxOutputTokens: 8192, inputCostPer1M: 0.80, outputCostPer1M: 2.40, supportsVision: false, supportsTools: true },
      'deepseek-ai/DeepSeek-V3.1': { contextWindow: 128000, maxOutputTokens: 8192, inputCostPer1M: 0.14, outputCostPer1M: 0.28, inputCacheReadCostPer1M: 0.014, supportsVision: false, supportsTools: true },
    },
    modelTransform: (raw) => ({
      id: raw.id,
      name: raw.name || raw.id,
      description: raw.description || '',
      contextLength: raw.context_length || raw.top_provider?.context_length || 0,
      pricing: {
        prompt: parseFloat(raw.pricing?.prompt || '0'),
        completion: parseFloat(raw.pricing?.completion || '0'),
        // Cache rates, per token, exactly as OpenRouter publishes them.
        // Dropping these was why an OpenRouter cache read was priced at the
        // full input rate: with no published rate to prefer, getModelCost fell
        // through to the generic 1.0x multiplier and reported a saving of zero
        // on traffic that was genuinely 90% cheaper. 183 of 337 live models
        // publish a read rate, 58 a write rate, 21 a 1-hour write rate.
        //
        // `null` when absent, never 0 — a missing rate means "unknown", and
        // coercing it to free would under-report cost, which is a worse lie
        // than the over-report it replaces.
        input_cache_read: raw.pricing?.input_cache_read != null
          ? parseFloat(raw.pricing.input_cache_read) : null,
        input_cache_write: raw.pricing?.input_cache_write != null
          ? parseFloat(raw.pricing.input_cache_write) : null,
        input_cache_write_1h: raw.pricing?.input_cache_write_1h != null
          ? parseFloat(raw.pricing.input_cache_write_1h) : null,
      },
      // OpenRouter publishes reasoning capability PER MODEL:
      //   { mandatory, default_enabled, supported_efforts, default_effort }
      // Carried through verbatim so registerDynamicPricingFromModels can turn
      // it into a real effort control. Without this the only thing deciding
      // whether a model gets a reasoning selector is a hand-maintained vendor
      // prefix list, which is an allowlist that degrades SILENTLY: a model it
      // does not recognise is reported as `reasoning: false` and pinned at
      // whatever effort the vendor defaults to, with no way to turn it down.
      // Measured 2026-08-23: 141 live models publish an effort list and the
      // prefixes matched 81 of them.
      reasoning: raw.reasoning,
      // Tool and image support, PER MODEL, from the same response. Measured
      // 2026-09-30: 67 of 464 live models do not accept `tools`, and nothing
      // told AGNT which. Emitted only when OpenRouter sent the array — a
      // missing array is unknown, and unknown must not read as "no tools".
      ...(Array.isArray(raw.supported_parameters)
        ? { supportsTools: raw.supported_parameters.includes('tools') }
        : {}),
      ...(Array.isArray(raw.architecture?.input_modalities)
        ? { supportsVision: raw.architecture.input_modalities.includes('image') }
        : {}),
    }),
    modelFilter: (m) => m.id && m.name,
    compat: {},
  },

  // ─────────────────────────── TOGETHERAI ───────────────────────────
  {
    key: 'togetherai',
    name: 'Together AI',
    baseURL: 'https://api.together.xyz/v1',
    sdkType: 'openai',
    authScheme: 'bearer',
    responseDataPath: 'root',
    capabilities: {
      text: { supportsStreaming: true, supportsTools: true },
      // Llama-4 Scout & Maverick on Together accept image_url via chat completions.
      // https://docs.together.ai/docs/llama4-quickstart
      vision: { supportsStreaming: true },
    },
    // Live-confirmed 2026-09-30. Llama-4-Scout is listed but answers 400
    // "non-serverless", so it is not offered.
    recommendedModels: ['deepseek-ai/DeepSeek-V4.1-Flash', 'moonshotai/Kimi-K2.6'],
    fallbackModels: [
      'deepseek-ai/DeepSeek-V4.1-Flash',
      'moonshotai/Kimi-K2.6',
      'moonshotai/Kimi-K3',
      'zai-org/GLM-5.2',
      'MiniMaxAI/MiniMax-M2.7',
      'openai/gpt-oss-120b',
      'meta-llama/Llama-3.3-70B-Instruct-Turbo',
    ],
    fallbackVisionModels: [
      'moonshotai/Kimi-K2.6',
      'moonshotai/Kimi-K3',
    ],
    modelMetadata: {
      // Price from Together's own GET /v1/models; max output, tools and
      // reasoning from OpenRouter's Together endpoint (2026-09-30). Vision left
      // false: the model takes images, but Together's hosting of it is unverified.
      'deepseek-ai/DeepSeek-V4.1-Flash': { contextWindow: 1048576, maxOutputTokens: 943718, inputCostPer1M: 0.3, outputCostPer1M: 1.2, inputCacheReadCostPer1M: 0.006, supportsVision: false, supportsTools: true, reasoning: true },
      'deepseek-ai/DeepSeek-V3': { contextWindow: 131072, maxOutputTokens: 16384, inputCostPer1M: 0.30, outputCostPer1M: 0.88, supportsVision: false, supportsTools: true, reasoning: false },
      'deepseek-ai/DeepSeek-R1': { contextWindow: 131072, maxOutputTokens: 16384, inputCostPer1M: 0.75, outputCostPer1M: 2.19, supportsVision: false, supportsTools: true, reasoning: true },
      'moonshotai/Kimi-K2.5': { contextWindow: 131072, maxOutputTokens: 16384, inputCostPer1M: 0.20, outputCostPer1M: 0.88, supportsVision: false, supportsTools: true, reasoning: true },
      'MiniMaxAI/MiniMax-M2.5': { contextWindow: 1000000, maxOutputTokens: 131072, inputCostPer1M: 0.30, outputCostPer1M: 1.20, supportsVision: false, supportsTools: true, reasoning: true },
      'Qwen/Qwen3-235B-A22B-Thinking-2507': { contextWindow: 131072, maxOutputTokens: 32768, inputCostPer1M: 0.50, outputCostPer1M: 1.50, supportsVision: false, supportsTools: true, reasoning: true },
      'Qwen/Qwen3-235B-A22B-Instruct-2507': { contextWindow: 131072, maxOutputTokens: 32768, inputCostPer1M: 0.80, outputCostPer1M: 2.40, supportsVision: false, supportsTools: true, reasoning: false },
      'Qwen/Qwen3-235B-A22B-Instruct-2507-tput': { contextWindow: 131072, maxOutputTokens: 32768, inputCostPer1M: 0.80, outputCostPer1M: 2.40, supportsVision: false, supportsTools: true, reasoning: false },
      'meta-llama/Llama-3.3-70B-Instruct-Turbo': { contextWindow: 131072, maxOutputTokens: 32768, inputCostPer1M: 0.18, outputCostPer1M: 0.34, supportsVision: false, supportsTools: true, reasoning: false },
      'meta-llama/Llama-4-Maverick-17B-128E-Instruct-FP8': { contextWindow: 1048576, maxOutputTokens: 32768, inputCostPer1M: 0.27, outputCostPer1M: 0.35, supportsVision: true, supportsTools: true, reasoning: false },
      'meta-llama/Llama-4-Scout-17B-16E-Instruct': { contextWindow: 524288, maxOutputTokens: 32768, inputCostPer1M: 0.18, outputCostPer1M: 0.30, supportsVision: true, supportsTools: true, reasoning: false },
    },
    modelFilter: (m) => m.id && m.type === 'chat',
    compat: {},
    sdkOptions: {},
  },

  // ─────────────────────────── CEREBRAS ───────────────────────────
  {
    key: 'cerebras',
    name: 'Cerebras',
    baseURL: 'https://api.cerebras.ai/v1',
    sdkType: 'cerebras',
    authScheme: 'bearer',
    capabilities: {
      text: { supportsStreaming: true, supportsTools: true },
      // Image input on the shared tier: qwen-3.8-27b
      // (inference-docs.cerebras.ai/models/qwen-3.8-27b, 2026-09-30). The
      // shared tier then served exactly gpt-oss-120b and qwen-3.8-27b.
      vision: { supportsStreaming: true },
    },
    // Verified live against GET https://api.cerebras.ai/v1/models: the shared
    // tier serves exactly these three. llama3.1-8b and qwen-3-235b-a22b-instruct-2507
    // were listed here but both return HTTP 404 ("Model does not exist or you do
    // not have access to it") - llama3.1-8b was the FIRST recommended model, so it
    // was the default AGNT offered for Cerebras. Their metadata is retained below
    // for anyone on a Dedicated Endpoint that still serves them, but they are no
    // longer advertised. These lists are only a FALLBACK: ModelRoutes fetches
    // /v1/models live and prefers that result.
    recommendedModels: ['gpt-oss-120b', 'qwen-3.8-27b'],
    fallbackModels: ['gpt-oss-120b', 'qwen-3.8-27b'],
    fallbackVisionModels: ['qwen-3.8-27b'],
    modelMetadata: {
      // Paid-tier limits and rates, inference-docs.cerebras.ai, 2026-09-30.
      'qwen-3.8-27b': { contextWindow: 131072, maxOutputTokens: 40000, inputCostPer1M: 0.99, outputCostPer1M: 1.49, supportsVision: true, supportsTools: true, reasoning: true },
      'gpt-oss-120b': { contextWindow: 131072, maxOutputTokens: 65536, inputCostPer1M: 0.35, outputCostPer1M: 0.75, supportsVision: false, supportsTools: true, reasoning: false },
      // NOT served on the shared tier (404 as of 2026-07-25); kept for Dedicated Endpoints.
      'llama3.1-8b': { contextWindow: 131072, maxOutputTokens: 131072, inputCostPer1M: 0.1, outputCostPer1M: 0.1, supportsVision: false, supportsTools: true, reasoning: false },
      // NOT served on the shared tier (404 as of 2026-07-25); kept for Dedicated Endpoints.
      'qwen-3-235b-a22b-instruct-2507': { contextWindow: 131072, maxOutputTokens: 65536, inputCostPer1M: 0.6, outputCostPer1M: 1.2, supportsVision: false, supportsTools: true, reasoning: false },
      'zai-glm-4.7': { contextWindow: 131072, maxOutputTokens: 65536, inputCostPer1M: 2.25, outputCostPer1M: 2.75, supportsVision: false, supportsTools: true, reasoning: false },
      // Gemma 4 31B is the only Cerebras shared-tier model that accepts image
      // input. Pricing and context window verified from Cerebras docs:
      // https://inference-docs.cerebras.ai/models/gemma-4-31b
      'gemma-4-31b': { contextWindow: 131072, maxOutputTokens: 65536, inputCostPer1M: 0.99, outputCostPer1M: 1.49, supportsVision: true, supportsTools: true, reasoning: true },
    },
    compat: {},
    sdkOptions: { warmTCPConnection: false },
  },

  // ─────────────────────────── KIMI ───────────────────────────
  {
    key: 'kimi',
    name: 'Kimi',
    baseURL: 'https://api.moonshot.ai/v1',
    sdkType: 'openai',
    authScheme: 'bearer',
    capabilities: {
      text: { supportsStreaming: true, supportsTools: true },
      vision: { supportsStreaming: true },
    },
    // kimi-k3 leads: it is the current flagship and the only model still
    // offered to newly-registered Moonshot accounts. kimi-k2.5 and the whole
    // moonshot-v1 series are closed to new users and fully sunset 2026-08-31;
    // the kimi-k2 series was discontinued 2026-05-25. They stay in
    // modelMetadata so existing sessions keep correct context/pricing, but
    // they are no longer recommended. https://platform.kimi.ai/docs/models
    recommendedModels: ['kimi-k3', 'kimi-k2.7-code', 'kimi-k2.6', 'kimi-k2.5'],
    fallbackModels: ['kimi-k3', 'kimi-k2.7-code', 'kimi-k2.7-code-highspeed', 'kimi-k2.6', 'kimi-k2.5'],
    // Every current Kimi multimodal model takes image input. k3 / k2.6 /
    // k2.7-code / k2.7-code-highspeed also take video.
    // https://platform.kimi.ai/docs/guide/use-kimi-vision-model
    fallbackVisionModels: ['kimi-k3', 'kimi-k2.7-code', 'kimi-k2.7-code-highspeed', 'kimi-k2.6', 'kimi-k2.5'],
    modelMetadata: {
      // Kimi K3: 2.8T params, native visual understanding, 1M context.
      // Pricing per https://platform.kimi.ai/docs/pricing/chat-k3
      'kimi-k3': { contextWindow: 1048576, maxOutputTokens: 16384, inputCostPer1M: 3.0, outputCostPer1M: 15.0, inputCacheReadCostPer1M: 0.30, supportsVision: true, supportsTools: true, reasoning: true },
      // K2.7 Code pair: text + image + video input.
      // Pricing per https://platform.kimi.ai/docs/pricing/chat-k27-code
      'kimi-k2.7-code': { contextWindow: 262144, maxOutputTokens: 16384, inputCostPer1M: 0.95, outputCostPer1M: 4.0, inputCacheReadCostPer1M: 0.19, supportsVision: true, supportsTools: true, reasoning: true },
      'kimi-k2.7-code-highspeed': { contextWindow: 262144, maxOutputTokens: 16384, inputCostPer1M: 1.90, outputCostPer1M: 8.0, inputCacheReadCostPer1M: 0.38, supportsVision: true, supportsTools: true, reasoning: true },
      'kimi-k2.6': { contextWindow: 256000, maxOutputTokens: 16384, inputCostPer1M: 0.6, outputCostPer1M: 2.5, supportsVision: true, supportsTools: true, reasoning: true },
      'kimi-k2.5': { contextWindow: 256000, maxOutputTokens: 16384, inputCostPer1M: 0.6, outputCostPer1M: 2.5, supportsVision: true, supportsTools: true, reasoning: true },
      'kimi-k2-thinking': { contextWindow: 128000, maxOutputTokens: 16384, inputCostPer1M: 0.6, outputCostPer1M: 2.5, supportsVision: false, supportsTools: true, reasoning: true },
      'kimi-k2': { contextWindow: 128000, maxOutputTokens: 16384, inputCostPer1M: 0.5, outputCostPer1M: 2.0, supportsVision: false, supportsTools: true, reasoning: false },
      'moonshot-v1-128k': { contextWindow: 131072, maxOutputTokens: 4096, inputCostPer1M: 8.5, outputCostPer1M: 8.5, supportsVision: false, supportsTools: true, reasoning: false },
      'moonshot-v1-32k': { contextWindow: 32768, maxOutputTokens: 4096, inputCostPer1M: 1.7, outputCostPer1M: 1.7, supportsVision: false, supportsTools: true, reasoning: false },
    },
    compat: {},
    sdkOptions: {},
  },

  // ─────────────────────────── KIMI CODE (subscription CLI) ───────────────────────────
  {
    key: 'kimi-code',
    name: 'Kimi Code',
    baseURL: 'https://api.kimi.com/coding/v1',
    sdkType: 'openai',
    authScheme: 'bearer',
    // /models endpoint EXISTS upstream (verified 2026-07-09: returns 401 without
    // auth, not 404). Dynamic-first: fetch live when a token is available; the
    // fallback list below is the last resort. keyOptional keeps the dropdown
    // populated for users who haven't connected yet.
    modelListingKeyOptional: true,
    fetchHeaders: { 'User-Agent': 'KimiCLI/1.38.0' },
    capabilities: {
      text: { supportsStreaming: true, supportsTools: true, supportsReasoning: true },
      // Every Kimi Code model accepts image input (k3 / kimi-for-coding /
      // kimi-for-coding-highspeed also accept video; k3-256k is image-only).
      // Verified live against api.kimi.com/coding/v1 on 2026-07-24: all four
      // IDs returned HTTP 200 and correctly described a synthetic two-band
      // test image, while the same prompt without an image hallucinated a
      // different answer. Source of truth:
      // https://www.kimi.com/code/docs/en/kimi-code/models.html ("Multimodal
      // input" row) and https://platform.kimi.ai/docs/guide/use-kimi-vision-model
      // Without this block getProviderCapabilities().vision is null, so
      // ProviderRegistry.supportsVision() returns false for EVERY model and
      // the orchestrator silently drops uploaded images.
      vision: { supportsStreaming: true },
    },
    recommendedModels: ['kimi-for-coding', 'k3', 'k3-256k', 'kimi-for-coding-highspeed'],
    fallbackModels: ['kimi-for-coding', 'k3', 'k3-256k', 'kimi-for-coding-highspeed'],
    fallbackVisionModels: ['kimi-for-coding', 'k3', 'k3-256k', 'kimi-for-coding-highspeed'],
    modelMetadata: {
      // Notional (seat-value) rates, following the claude-code convention:
      // SUBSCRIPTION_PROVIDERS keeps these from ever being billed as money,
      // but "what this would have cost on the metered API" is exactly what
      // the spend ledger reports for seats. Rates are Moonshot's published
      // metered prices for the models each seat id serves (OpenRouter
      // moonshotai/* catalog + platform.kimi.ai, as of 2026-08-01).
      'kimi-for-coding': {
        contextWindow: 256000,
        maxOutputTokens: 16384,
        // Serves the K2.x line (K2.5-era rate: $0.57/$2.85, cache read $0.095)
        inputCostPer1M: 0.57,
        outputCostPer1M: 2.85,
        inputCacheReadCostPer1M: 0.095,
        supportsVision: true, // K2.7 Code: image + video input
        supportsTools: true,
        reasoning: true,
      },
      // Kimi K3 flagship: up to 1M context (Allegretto+ plans; Moderato caps
      // K3 at 256K server-side). Kimi docs instruct third-party tools to set
      // 1048576. https://www.kimi.com/code/docs/en/kimi-code/models.html
      k3: {
        contextWindow: 1048576,
        maxOutputTokens: 16384,
        // Moonshot K3 metered: $3 in (cache miss) / $0.30 cached / $15 out
        inputCostPer1M: 3.0,
        outputCostPer1M: 15.0,
        inputCacheReadCostPer1M: 0.3,
        supportsVision: true, // K3: native image + video input
        supportsTools: true,
        reasoning: true,
      },
      // K3 pinned to a 256K window - same model, lower quota burn. Accepts
      // images but NOT video (per the Kimi Code model table).
      'k3-256k': {
        contextWindow: 256000,
        maxOutputTokens: 16384,
        // Same model as k3, so the same metered rate
        inputCostPer1M: 3.0,
        outputCostPer1M: 15.0,
        inputCacheReadCostPer1M: 0.3,
        supportsVision: true, // image only (no video on this variant)
        supportsTools: true,
        reasoning: true,
      },
      'kimi-for-coding-highspeed': {
        contextWindow: 256000,
        maxOutputTokens: 16384,
        // Serves K2.7 Code ($0.73/$3.50, cache read $0.15)
        inputCostPer1M: 0.73,
        outputCostPer1M: 3.5,
        inputCacheReadCostPer1M: 0.15,
        supportsVision: true, // K2.7 Code HighSpeed: image + video input
        supportsTools: true,
        reasoning: true,
      },
    },
    compat: { mapDeveloperRole: true },
    sdkOptions: {
      // Matches the current kimi-cli release so the endpoint recognizes us as
      // an approved coding agent. Bump when kimi-cli publishes a new version
      // (https://github.com/MoonshotAI/kimi-cli/releases).
      defaultHeaders: { 'User-Agent': 'KimiCLI/1.38.0' },
    },
  },

  // ─────────────────────────── MINIMAX ───────────────────────────
  {
    key: 'minimax',
    name: 'MiniMax',
    baseURL: 'https://api.minimax.io/v1',
    sdkType: 'openai',
    authScheme: 'bearer',
    // /models endpoint EXISTS upstream now (verified 2026-07-09: 401 without
    // auth, not 404 — the old "no /models endpoint" note from GitHub issue #60
    // is stale). Dynamic-first with the list below as last resort.
    modelListingKeyOptional: true,
    capabilities: {
      text: { supportsStreaming: true, supportsTools: true },
    },
    recommendedModels: ['MiniMax-M2.7', 'MiniMax-M2.7-highspeed'],
    fallbackModels: ['MiniMax-M2.7', 'MiniMax-M2.7-highspeed', 'MiniMax-M2.5', 'MiniMax-M2.5-highspeed', 'MiniMax-M2.1', 'MiniMax-M2.1-highspeed'],
    modelMetadata: {
      'MiniMax-M2.7': { contextWindow: 1000000, maxOutputTokens: 131072, inputCostPer1M: 0.3, outputCostPer1M: 1.2, supportsVision: false, supportsTools: true, reasoning: true },
      'MiniMax-M2.7-highspeed': { contextWindow: 200000, maxOutputTokens: 131072, inputCostPer1M: 0.3, outputCostPer1M: 2.4, supportsVision: false, supportsTools: true, reasoning: true },
      'MiniMax-M2.5': { contextWindow: 1000000, maxOutputTokens: 131072, inputCostPer1M: 0.3, outputCostPer1M: 1.2, supportsVision: false, supportsTools: true, reasoning: true },
      'MiniMax-M2.5-highspeed': { contextWindow: 200000, maxOutputTokens: 131072, inputCostPer1M: 0.3, outputCostPer1M: 2.4, supportsVision: false, supportsTools: true, reasoning: true },
      'MiniMax-M2.1': { contextWindow: 128000, maxOutputTokens: 16384, inputCostPer1M: 0.3, outputCostPer1M: 1.2, supportsVision: false, supportsTools: true, reasoning: false },
      'MiniMax-M2.1-highspeed': { contextWindow: 128000, maxOutputTokens: 16384, inputCostPer1M: 0.15, outputCostPer1M: 0.6, supportsVision: false, supportsTools: true, reasoning: false },
    },
    compat: {},
    sdkOptions: {},
  },

  // ─────────────────────────── ZAI ───────────────────────────
  {
    key: 'zai',
    name: 'Z.AI',
    baseURL: 'https://api.z.ai/api/paas/v4',
    sdkType: 'openai',
    authScheme: 'bearer',
    // /models endpoint EXISTS upstream now (verified 2026-07-09: 401 without
    // auth, not 404 — the old "Z.AI has no /models endpoint" note is stale).
    // Dynamic-first with the list below as last resort.
    modelListingKeyOptional: true,
    fetchHeaders: { 'Accept-Language': 'en-US,en' }, // Required per Z.AI docs
    capabilities: {
      text: { supportsStreaming: true, supportsTools: true },
      vision: { supportsStreaming: true },
    },
    recommendedModels: ['glm-5.2', 'glm-5.1', 'glm-5'],
    fallbackModels: ['glm-5.2', 'glm-5.2[1m]', 'glm-5.1', 'glm-5-turbo', 'glm-5v-turbo', 'glm-5', 'glm-4.7', 'glm-4.7-flash', 'glm-4.6v', 'glm-4.6v-flash', 'glm-4.5-flash'],
    fallbackVisionModels: ['glm-5v-turbo', 'glm-4.6v', 'glm-4.6v-flash'],
    modelMetadata: {
      // GLM-5.2: launched 2026-06-13. Default ID has a 1M-token context per
      // Z.AI's official model page; the `[1m]` suffix is a third-party-tool
      // notation (Claude Code / OpenClaw) that also routes to the 1M variant.
      // Reasoning uses OpenAI-compatible `reasoning_effort` with `high`
      // (default) and `max` only — see supportsZaiReasoningEffort below.
      'glm-5.2': { contextWindow: 1000000, maxOutputTokens: 131072, inputCostPer1M: 1.4, inputCacheReadCostPer1M: 0.26, outputCostPer1M: 4.4, supportsVision: false, supportsTools: true, reasoning: true },
      'glm-5.2[1m]': { contextWindow: 1000000, maxOutputTokens: 131072, inputCostPer1M: 1.4, inputCacheReadCostPer1M: 0.26, outputCostPer1M: 4.4, supportsVision: false, supportsTools: true, reasoning: true },
      'glm-5.1': { contextWindow: 200000, maxOutputTokens: 128000, inputCostPer1M: 1.4, outputCostPer1M: 4.0, supportsVision: false, supportsTools: true, reasoning: true },
      'glm-5-turbo': { contextWindow: 128000, maxOutputTokens: 128000, inputCostPer1M: 0.5, outputCostPer1M: 1.5, supportsVision: false, supportsTools: true, reasoning: false },
      'glm-5v-turbo': { contextWindow: 128000, maxOutputTokens: 128000, inputCostPer1M: 0.6, outputCostPer1M: 1.8, supportsVision: true, supportsTools: true, reasoning: false },
      'glm-5': { contextWindow: 200000, maxOutputTokens: 128000, inputCostPer1M: 1.0, outputCostPer1M: 3.2, supportsVision: false, supportsTools: true, reasoning: true },
      'glm-4.7': { contextWindow: 128000, maxOutputTokens: 128000, inputCostPer1M: 0.6, outputCostPer1M: 2.2, supportsVision: false, supportsTools: true, reasoning: false },
      'glm-4.7-flash': { contextWindow: 128000, maxOutputTokens: 128000, inputCostPer1M: 0, outputCostPer1M: 0, supportsVision: false, supportsTools: true, reasoning: false },
      'glm-4.6v': { contextWindow: 128000, maxOutputTokens: 32000, inputCostPer1M: 0.3, outputCostPer1M: 0.9, supportsVision: true, supportsTools: true, reasoning: false },
      'glm-4.6v-flash': { contextWindow: 128000, maxOutputTokens: 32000, inputCostPer1M: 0, outputCostPer1M: 0, supportsVision: true, supportsTools: true, reasoning: false },
      'glm-4.5-flash': { contextWindow: 128000, maxOutputTokens: 96000, inputCostPer1M: 0, outputCostPer1M: 0, supportsVision: false, supportsTools: true, reasoning: false },
      'glm-4.5': { contextWindow: 128000, maxOutputTokens: 4096, inputCostPer1M: 0.60, outputCostPer1M: 2.40, supportsVision: false, supportsTools: true },
      'glm-4.6': { contextWindow: 128000, maxOutputTokens: 4096, inputCostPer1M: 0.60, outputCostPer1M: 2.40, supportsVision: false, supportsTools: true },
      'zai-glm-4.6': { contextWindow: 128000, maxOutputTokens: 4096, inputCostPer1M: 0.60, outputCostPer1M: 2.40, supportsVision: false, supportsTools: true },
    },
    compat: {},
    sdkOptions: {
      timeout: 300000, // 5 min — GLM-5 reasoning mode can have long TTFB
      defaultHeaders: { 'Accept-Language': 'en-US,en' }, // Required per Z.AI docs
    },
  },

  // ─────────────────────────── CHUTES ───────────────────────────
  {
    key: 'chutes',
    name: 'Chutes',
    baseURL: 'https://llm.chutes.ai/v1',
    sdkType: 'openai',
    authScheme: 'bearer',
    e2ee: true,
    capabilities: {
      text: { supportsStreaming: true, supportsTools: true },
      vision: { supportsStreaming: true },
    },
    // Live-confirmed 2026-09-30. Ids without a chuteId below resolve it at run
    // time through ChutesDiscoveryManager.
    recommendedModels: [
      'moonshotai/Kimi-K2.6-TEE',
      'moonshotai/Kimi-K3-TEE',
      'zai-org/GLM-5.2-TEE',
      'zai-org/GLM-5.1-TEE',
    ],
    fallbackModels: [
      'moonshotai/Kimi-K2.6-TEE',
      'moonshotai/Kimi-K3-TEE',
      'zai-org/GLM-5.2-TEE',
      'zai-org/GLM-5.1-TEE',
      'deepseek-ai/DeepSeek-V4-Flash-0731-TEE',
      'Qwen/Qwen3.8-27B-TEE',
      'Qwen/Qwen3-32B-TEE',
      'Qwen/Qwen3.5-397B-A17B-TEE',
      'Qwen/Qwen3.6-27B-TEE',
    ],
    fallbackVisionModels: [
      'moonshotai/Kimi-K2.6-TEE',
      'Qwen/Qwen3.5-397B-A17B-TEE',
      'Qwen/Qwen3.6-27B-TEE',
    ],
    modelMetadata: {
      'moonshotai/Kimi-K2.6-TEE': { contextWindow: 262144, maxOutputTokens: 65535, inputCostPer1M: 0.95, outputCostPer1M: 4.0, inputCacheReadCostPer1M: 0.475, supportsVision: true, supportsTools: true, reasoning: true, root: 'moonshotai/Kimi-K2.6', chuteId: 'aac09863-35b4-5d9b-9b67-6e6a9d54273a', ownedBy: 'vllm', quantization: 'int4', confidentialCompute: true },
      // From Chutes' own model catalogue (pricing, limits, chuteId), 2026-09-30.
      'deepseek-ai/DeepSeek-V4-Flash-0731-TEE': { contextWindow: 1048576, maxOutputTokens: 131072, inputCostPer1M: 0.44, outputCostPer1M: 1.32, inputCacheReadCostPer1M: 0.044, supportsVision: false, supportsTools: true, reasoning: true, root: 'AtlasCloud/DeepSeek-V4-Flash-0731-FP8-DSpark', chuteId: 'b4d58772-e72b-55d1-9d73-d30dff6d2ed8', ownedBy: 'sglang', confidentialCompute: true },
      'moonshotai/Kimi-K3-TEE': { contextWindow: 1048576, maxOutputTokens: 65535, inputCostPer1M: 3, outputCostPer1M: 15, inputCacheReadCostPer1M: 0.3, supportsVision: true, supportsTools: true, reasoning: true, root: 'moonshotai/Kimi-K3', chuteId: '0bb5d4c2-b5da-587d-b88e-62b4839028ec', ownedBy: 'sglang', confidentialCompute: true },
      'Qwen/Qwen3.8-27B-TEE': { contextWindow: 262144, maxOutputTokens: 65536, inputCostPer1M: 0.24, outputCostPer1M: 2.2, inputCacheReadCostPer1M: 0.024, supportsVision: true, supportsTools: true, reasoning: true, root: 'Qwen/Qwen3.8-27B-FP8', chuteId: '9ecb73cc-909b-5334-9cd8-74985945cff5', ownedBy: 'vllm', confidentialCompute: true },
      'zai-org/GLM-5.2-TEE': { contextWindow: 1048576, maxOutputTokens: 65535, inputCostPer1M: 1.25, outputCostPer1M: 3.95, inputCacheReadCostPer1M: 0.125, supportsVision: false, supportsTools: true, reasoning: true, root: 'nvidia/GLM-5.2-NVFP4', chuteId: '08901219-159f-55a7-87cf-9d0d02744668', ownedBy: 'sglang', confidentialCompute: true },
      'moonshotai/Kimi-K2.5-TEE': { contextWindow: 262144, maxOutputTokens: 65535, inputCostPer1M: 0.44, outputCostPer1M: 2.0, inputCacheReadCostPer1M: 0.22, supportsVision: true, supportsTools: true, reasoning: true, root: 'moonshotai/Kimi-K2.5', chuteId: '2ff25e81-4586-5ec8-b892-3a6f342693d7', ownedBy: 'vllm', quantization: 'int4', confidentialCompute: true },
      'zai-org/GLM-5.1-TEE': { contextWindow: 202752, maxOutputTokens: 65535, inputCostPer1M: 1.05, outputCostPer1M: 3.5, inputCacheReadCostPer1M: 0.525, supportsVision: false, supportsTools: true, reasoning: true, root: 'zai-org/GLM-5.1-FP8', chuteId: 'b048fe26-0352-5c46-acf7-335e527e7f3d', ownedBy: 'sglang', quantization: 'fp8', confidentialCompute: true },
      'zai-org/GLM-5-TEE': { contextWindow: 202752, maxOutputTokens: 65535, inputCostPer1M: 0.95, outputCostPer1M: 2.55, inputCacheReadCostPer1M: 0.475, supportsVision: false, supportsTools: true, reasoning: true, root: 'zai-org/GLM-5-FP8', chuteId: 'e51e818e-fa63-570d-9f68-49d7d1b4d12f', ownedBy: 'sglang', quantization: 'fp8', confidentialCompute: true },
      'Qwen/Qwen3-32B-TEE': { contextWindow: 40960, maxOutputTokens: 40960, inputCostPer1M: 0.08, outputCostPer1M: 0.24, inputCacheReadCostPer1M: 0.04, supportsVision: false, supportsTools: true, reasoning: true, root: 'Qwen/Qwen3-32B-FP8', chuteId: 'ac059e33-eb27-541c-b9a9-24b214036475', ownedBy: 'sglang', quantization: 'fp8', confidentialCompute: true },
      'Qwen/Qwen3.5-397B-A17B-TEE': { contextWindow: 262144, maxOutputTokens: 65536, inputCostPer1M: 0.39, outputCostPer1M: 2.34, inputCacheReadCostPer1M: 0.195, supportsVision: true, supportsTools: true, reasoning: true, root: 'Qwen/Qwen3.5-397B-A17B-FP8', chuteId: '51a4284a-a5a0-5e44-a9cc-6af5a2abfbcf', ownedBy: 'sglang', quantization: 'fp8', confidentialCompute: true },
      'Qwen/Qwen3.6-27B-TEE': { contextWindow: 262144, maxOutputTokens: 65536, inputCostPer1M: 0.195, outputCostPer1M: 1.56, inputCacheReadCostPer1M: 0.0975, supportsVision: true, supportsTools: true, reasoning: true, root: 'Qwen/Qwen3.6-27B-FP8', chuteId: '7aa5e899-c0ba-5482-af48-d3f31d635c9f', ownedBy: 'vllm', quantization: 'fp8', confidentialCompute: true },
      'MiniMaxAI/MiniMax-M2.5-TEE': { contextWindow: 196608, maxOutputTokens: 65536, inputCostPer1M: 0.15, outputCostPer1M: 1.2, inputCacheReadCostPer1M: 0.075, supportsVision: false, supportsTools: true, reasoning: true, root: 'MiniMaxAI/MiniMax-M2.5', chuteId: 'ce6a92e4-5c2f-5681-9742-c80a4447bbdf', ownedBy: 'sglang', quantization: 'fp8', confidentialCompute: true },
    },
    modelTransform: (raw) => {
      // Capability fields: only emit explicit true/false when the provider sent
      // an array we can interpret. Missing arrays mean unknown — emit undefined,
      // not false. Coercing unknown → false would silently disable tool calling
      // on dynamic models that actually support it.
      const supportedFeatures = Array.isArray(raw.supported_features) ? raw.supported_features : null;
      const inputModalities = Array.isArray(raw.input_modalities) ? raw.input_modalities : null;
      return {
        id: raw.id,
        name: raw.id,
        description: raw.root ? `TEE model for ${raw.root}` : '',
        createdAt: raw.created || null,
        ownedBy: raw.owned_by || null,
        contextLength: raw.context_length || raw.max_model_len || 0,
        maxOutputLength: raw.max_output_length || 0,
        inputCostPer1M: raw.pricing?.prompt ?? raw.price?.input?.usd ?? null,
        outputCostPer1M: raw.pricing?.completion ?? raw.price?.output?.usd ?? null,
        inputCacheReadCostPer1M: raw.pricing?.input_cache_read ?? raw.price?.input_cache_read?.usd ?? null,
        supportsVision: inputModalities ? inputModalities.includes('image') : undefined,
        supportsTools: supportedFeatures ? supportedFeatures.includes('tools') : undefined,
        reasoning: supportedFeatures ? supportedFeatures.includes('reasoning') : undefined,
        chuteId: raw.chute_id || null,
        root: raw.root || null,
        confidentialCompute: raw.confidential_compute === true,
      };
    },
    modelFilter: (m) => m.id && m.confidential_compute === true,
    compat: {},
    sdkOptions: {},
  },
];

export const PROVIDER_TEMPLATES = [
  {
    key: 'atlascloud',
    name: 'Atlas Cloud',
    baseURL: 'https://api.atlascloud.ai/v1',
    defaultModel: 'qwen/qwen3.5-397b-a17b',
    supportsTools: true,
    supportsVision: true,
    supportsStreaming: true,
    description:
      'Atlas Cloud - OpenAI-compatible access to text and multimodal models',
  },
  {
    key: 'cline-pass',
    name: 'Cline Pass',
    baseURL: 'https://api.cline.bot/api/v1',
    defaultModel: 'cline-pass/qwen3.7-plus',
    supportsTools: true,
    supportsStreaming: true,
    // This gateway answers an authenticated GET /v1/models with 404, so there
    // is nothing to auto-discover. `models` pre-fills the declared-model box;
    // the user can edit it, and a provider added without a template can type
    // its own list. Ids must be family/name — a bare id is rejected upstream
    // with 400 "invalid model format. Expected format: modelType/model".
    // Source: https://docs.cline.bot/getting-started/clinepass
    models: [
      'cline-pass/qwen3.7-plus',
      'cline-pass/glm-5.2',
      'cline-pass/kimi-k2.5',
      'cline-pass/minimax-m2.1',
      'cline-pass/deepseek-v3.4',
    ],
    description:
      'Cline Pass — subscription access to open coding models. Publishes no model list, so model IDs are declared rather than discovered.',
  },
  {
    key: 'mistral',
    name: 'Mistral AI',
    baseURL: 'https://api.mistral.ai/v1',
    defaultModel: 'mistral-large-latest',
    supportsTools: true,
    supportsVision: true,
    supportsStreaming: true,
    description: 'Mistral AI — European AI lab with efficient, high-quality models',
  },
  {
    key: 'fireworks',
    name: 'Fireworks AI',
    baseURL: 'https://api.fireworks.ai/inference/v1',
    defaultModel: 'accounts/fireworks/models/llama-v3p1-70b-instruct',
    supportsTools: true,
    supportsStreaming: true,
    description: 'Fireworks AI — Fast inference for open-source models',
  },
  {
    key: 'ollama',
    name: 'Ollama (Local)',
    baseURL: 'http://localhost:11434/v1',
    defaultModel: 'llama3.2',
    supportsTools: true,
    supportsStreaming: true,
    requiresApiKey: false,
    description: 'Ollama — Run open-source LLMs locally',
  },
  {
    key: 'lm-studio',
    name: 'LM Studio (Local)',
    baseURL: 'http://localhost:1234/v1',
    defaultModel: 'loaded-model',
    supportsStreaming: true,
    requiresApiKey: false,
    description: 'LM Studio — Desktop app for running local LLMs',
  },
  {
    key: 'deepinfra',
    name: 'DeepInfra',
    baseURL: 'https://api.deepinfra.com/v1/openai',
    defaultModel: 'meta-llama/Llama-3.3-70B-Instruct',
    supportsTools: true,
    supportsStreaming: true,
    description: 'DeepInfra — Affordable serverless GPU inference',
  },
  {
    key: 'perplexity',
    name: 'Perplexity AI',
    baseURL: 'https://api.perplexity.ai',
    defaultModel: 'sonar-pro',
    supportsTools: false,
    supportsStreaming: true,
    description: 'Perplexity AI — Search-grounded AI answers',
  },
  {
    key: 'sambanova',
    name: 'SambaNova',
    baseURL: 'https://api.sambanova.ai/v1',
    defaultModel: 'Meta-Llama-3.3-70B-Instruct',
    supportsStreaming: true,
    description: 'SambaNova — Enterprise AI inference platform',
  },
  {
    key: 'novita',
    name: 'Novita AI',
    baseURL: 'https://api.novita.ai/v3/openai',
    defaultModel: 'meta-llama/llama-3.1-70b-instruct',
    supportsStreaming: true,
    description: 'Novita AI — Scalable model inference API',
  },
  {
    key: 'nebius',
    name: 'Nebius',
    baseURL: 'https://api.studio.nebius.ai/v1',
    defaultModel: 'meta-llama/Llama-3.3-70B-Instruct',
    supportsStreaming: true,
    description: 'Nebius — Cloud AI inference (Yandex spinoff)',
  },
  {
    key: 'nvidia-nim',
    name: 'NVIDIA NIM',
    baseURL: 'https://integrate.api.nvidia.com/v1',
    defaultModel: 'meta/llama-3.1-70b-instruct',
    supportsStreaming: true,
    description: 'NVIDIA NIM — GPU-optimized model inference microservices',
  },
  {
    key: 'scaleway',
    name: 'Scaleway',
    baseURL: 'https://api.scaleway.ai/v1',
    defaultModel: 'llama-3.3-70b-instruct',
    supportsStreaming: true,
    description: 'Scaleway — European cloud AI inference',
  },
  {
    key: 'hyperbolic',
    name: 'Hyperbolic',
    baseURL: 'https://api.hyperbolic.xyz/v1',
    defaultModel: 'meta-llama/Llama-3.3-70B-Instruct',
    supportsStreaming: true,
    description: 'Hyperbolic — Open-access AI cloud',
  },
  {
    key: 'meta-llama',
    name: 'Meta Llama API',
    baseURL: 'https://api.llama.com/v1',
    defaultModel: 'Llama-4-Maverick-17B-128E-Instruct-FP8',
    supportsTools: true,
    supportsStreaming: true,
    description: 'Meta Llama API — Official Llama model API from Meta',
  },
  {
    key: 'cohere',
    name: 'Cohere',
    baseURL: 'https://api.cohere.com/compatibility/v1',
    defaultModel: 'command-r-plus',
    supportsTools: true,
    supportsStreaming: true,
    description: 'Cohere — Enterprise AI with RAG-optimized models (OpenAI-compat mode)',
  },
  {
    key: 'lambda',
    name: 'Lambda',
    baseURL: 'https://api.lambdalabs.com/v1',
    defaultModel: 'llama3.3-70b-instruct-fp8',
    supportsStreaming: true,
    description: 'Lambda — GPU cloud with model inference API',
  },
  {
    key: 'lepton',
    name: 'Lepton AI',
    baseURL: 'https://api.lepton.ai/v1',
    defaultModel: 'llama3.1-70b',
    supportsStreaming: true,
    description: 'Lepton AI — Serverless AI inference platform',
  },
  {
    key: 'vllm',
    name: 'vLLM (Local)',
    baseURL: 'http://localhost:8000/v1',
    defaultModel: 'default',
    supportsStreaming: true,
    requiresApiKey: false,
    description: 'vLLM — High-throughput local LLM serving engine',
  },
  {
    key: 'jan',
    name: 'Jan (Local)',
    baseURL: 'http://localhost:1337/v1',
    defaultModel: 'default',
    supportsStreaming: true,
    requiresApiKey: false,
    description: 'Jan — Open-source desktop AI assistant',
  },
];

// ─────────────────────────── EXPORTS ───────────────────────────

/** Get all built-in provider configs */
