import { getLocalBaseURL } from '../localServers.js';
import { PROVIDER_CONFIGS_PART_A } from './catalogDataA.js';
import { PROVIDER_CONFIGS_PART_B, PROVIDER_TEMPLATES } from './catalogDataB.js';

export const PROVIDER_CONFIGS = [
  ...PROVIDER_CONFIGS_PART_A,
  ...PROVIDER_CONFIGS_PART_B,
];

export { PROVIDER_TEMPLATES };

export function getAllProviderConfigs() {
  return PROVIDER_CONFIGS;
}

/** Get a provider config by key or name (display name, slug, etc.) */
export function getProviderConfig(key) {
  const lower = key.toLowerCase();
  // Direct key match
  const byKey = PROVIDER_CONFIGS.find((p) => p.key === lower);
  if (byKey) return byKey;
  // Fuzzy match: strip non-alphanumeric and compare
  const stripped = lower.replace(/[^a-z0-9]/g, '');
  return PROVIDER_CONFIGS.find((p) => p.key === stripped || p.name.toLowerCase().replace(/[^a-z0-9]/g, '') === stripped);
}

/** Get all provider keys */
export function getAllProviderKeys() {
  return PROVIDER_CONFIGS.map((p) => p.key);
}

/** Get providers that support a specific capability */
export function getProvidersWithCapability(capability) {
  return PROVIDER_CONFIGS.filter((p) => p.capabilities[capability] != null);
}

/** Get all provider templates for the generic provider system */
export function getAllProviderTemplates() {
  return PROVIDER_TEMPLATES;
}

/** Get a specific provider template by key */
export function getProviderTemplate(key) {
  return PROVIDER_TEMPLATES.find((t) => t.key === key.toLowerCase());
}

/** Get recommended models for a provider (top models to show first in dropdowns) */
export function getRecommendedModels(providerKey) {
  const config = getProviderConfig(providerKey);
  return config?.recommendedModels || config?.fallbackModels?.slice(0, 3) || [];
}

/** Build a PROVIDER_CAPABILITIES object (for backward compat with ProviderRegistry) */
export function buildProviderCapabilities() {
  const caps = {};
  for (const config of PROVIDER_CONFIGS) {
    caps[config.key] = {};
    if (config.capabilities.text) {
      caps[config.key].text = {
        models: config.fallbackModels,
        ...config.capabilities.text,
      };
    }
    if (config.capabilities.vision) {
      caps[config.key].vision = {
        models: config.fallbackVisionModels || config.fallbackModels,
        ...config.capabilities.vision,
      };
    } else {
      caps[config.key].vision = null;
    }
    if (config.capabilities.imageGen) {
      caps[config.key].imageGen = config.capabilities.imageGen;
    } else {
      caps[config.key].imageGen = null;
    }
  }
  return caps;
}

/** Build a baseURLs map (for backward compat with LlmService) */
export function buildBaseURLs() {
  const urls = {};
  for (const config of PROVIDER_CONFIGS) {
    urls[config.key] = config.baseURL;
  }
  // Local is whichever local server last answered (services/localModels).
  // A getter, because callers keep this map for the process lifetime and the
  // local server can change underneath them.
  Object.defineProperty(urls, 'local', { get: getLocalBaseURL, enumerable: true });
  return urls;
}

// ─────────────────────────── MODEL METADATA HELPERS ───────────────────────────

/**
 * Mapping of provider variants to their parent provider for metadata fallback.
 * When a variant (e.g. 'openai-codex') has no modelMetadata, we check the parent.
 */

export const PROVIDER_METADATA_FALLBACK = {
  'openai-codex': 'openai',
  'claude-code': 'anthropic',
  'antigravity': 'gemini',
  'grok-build': 'grokai',
  'cursor-cli': 'openai',
  'chutes': 'openrouter',
  'togetherai': 'openrouter',
  'cerebras': 'groq',
  'groq': 'openrouter',
  'kimi-code': 'kimi',
};


export const SUBSCRIPTION_PROVIDERS = new Set([
  'claude-code',
  'openai-codex',
  'antigravity',
  'kimi-code',
  'grok-build',
  'cursor-cli',
]);

export function isSubscriptionProvider(providerKey) {
  return SUBSCRIPTION_PROVIDERS.has(String(providerKey || '').toLowerCase());
}

/**
 * Notional $/M-tokens the ROUTER pretends a subscription seat costs.
 *
 * WHY THIS EXISTS
 * A seat has zero marginal dollars per call — that is the whole point of a
 * subscription — so DynamicChain.estimateCost used to return exactly 0 for
 * them. The router then treated any connected seat as INFINITELY cheaper than
 * any metered model, which was economically correct on the dollar axis and
 * catastrophic on every other axis: every call piled onto Claude Code and
 * Kimi Code until their weekly quotas burned out, background insight jobs
 * ate a Sonnet 4.5 seat that could have been paid $0.001 on Groq, and the
 * three policy modes (save / balanced / quality) converged to the same
 * answer whenever a seat was in the pool because "$0" dominates the cost
 * term at every λ.
 *
 * A notional floor treats a seat as ROUGHLY 10× CHEAPER THAN ITS OWN METERED
 * API — which is what heavy users measurably get out of these plans in the
 * worst case (throttled, cap-hitting scenarios), and what the plans are
 * priced against. Not free, just cheap. That single change restores the
 * policy dial and stops the router from treating every seat quota as
 * inexhaustible.
 *
 * WHAT THIS IS NOT
 * The LEDGER (LlmCallModel + LedgerRecorder) continues to record $0 charged
 * for seat calls and mark them `is_notional=1`. Actual money spent is zero,
 * lying about that would break every cost dashboard, and the notional-vs-
 * charged split already exists in the schema for exactly this reason. This
 * table is a routing HEURISTIC, applied only inside estimateCost during
 * scoring; it never crosses into the recorded ledger.
 *
 * NUMBERS: worst-case effective $/M tokens computed from each plan's
 * ADVERTISED throughput ceiling (weekly hours × sustained tok/sec, or weekly
 * request cap × avg-turn size, whichever the vendor publishes). Chosen at the
 * pessimistic end deliberately: an overstated seat cost tells the router to
 * spend metered dollars needlessly; an understated one tells it seats are
 * free again, which is where we started. Sources per row:
 *
 *   claude-code : 40-80 hrs Sonnet/wk (Pro) at ~50-100 tok/sec sustained
 *                 → $0.30-$0.60/M worst-case
 *                 support.anthropic.com/en/articles/11145838
 *   openai-codex: 50-150 msgs/5h (Plus) at ~12k tok/turn
 *                 → $0.20-$0.40/M worst-case
 *                 help.openai.com/en/articles/11369540
 *   kimi-code   : ~2048 req/wk ($20 tier) at ~5k tok/turn
 *                 → $0.03-$0.10/M worst-case
 *                 moonshot.ai kimi-for-coding + apidog.com/blog/kimi-for-coding
 *   antigravity : Google DeepMind free preview
 *                 → literally $0
 *   cursor-cli  : $20 Cursor Pro seat, amortised across typical usage
 *                 → ~$0.50/M
 *   grok-build  : xAI publishes NO usage accounting whatsoever
 *                 → left null so the router treats its cost as UNKNOWN rather
 *                 than confidently free. Router's unknown-cost path routes it
 *                 at pool median, which is the correct handling for
 *                 "we do not know how much this costs"
 *
 * A seat NOT in this map (an unknown future addition) falls back to null,
 * which routes at the unknown-cost floor, not at zero. That is the safe
 * default: never re-introduce the "$0 for seats" bug for a provider we
 * simply forgot to price.
 */
export const SUBSCRIPTION_NOTIONAL_USD_PER_1M = new Map([
  ['claude-code', 0.60],
  ['openai-codex', 0.40],
  ['kimi-code', 0.10],
  ['antigravity', 0.00],
  ['cursor-cli', 0.50],
  ['grok-build', null],
]);

/**
 * The notional $/M for a subscription seat, or `null` if the provider is not a
 * known seat OR the seat is deliberately unpriced (grok-build).
 *
 * Callers must distinguish null (unknown) from 0 (genuinely free) — the router
 * scores them differently. Zero is a real number that wins a comparison; null
 * is "I cannot say" and takes the unknown-cost path.
 */
export function notionalSeatCostPer1M(providerKey) {
  const key = String(providerKey || '').toLowerCase();
  if (!SUBSCRIPTION_NOTIONAL_USD_PER_1M.has(key)) return null;
  const v = SUBSCRIPTION_NOTIONAL_USD_PER_1M.get(key);
  return Number.isFinite(v) ? v : null;
}

/**
 * Whether a provider's chat transport can carry tool/function schemas at all.
 *
 * Defaults PERMISSIVE (true) for unknown providers and for providers that
 * don't declare the capability — the historical behaviour. Only an explicit
 * `capabilities.text.supportsTools: false` opts a provider out. The
 * subscription-CLI connectors (grok-build, cursor-cli) opt out because their
 * clients drive one-shot print CLIs and silently drop any tools they are
 * given; sending schemas there makes the model hallucinate tool calls.
 */
export function providerSupportsTools(providerKey) {
  const cfg = getProviderConfig(String(providerKey || '').toLowerCase());
  return cfg?.capabilities?.text?.supportsTools !== false;
}

/**
 * Check if a model is a reasoning/thinking model.
 * Returns false if metadata not available.
 */
export default PROVIDER_CONFIGS;
