export const BUILT_IN_PROVIDERS = [
  { key: 'agnt', displayName: 'AGNT' },
  { key: 'anthropic', displayName: 'Anthropic' },
  { key: 'antigravity', displayName: 'Antigravity' },
  { key: 'cerebras', displayName: 'Cerebras' },
  { key: 'chutes', displayName: 'Chutes' },
  { key: 'claude-code', displayName: 'Claude-Code' },
  { key: 'deepseek', displayName: 'DeepSeek' },
  { key: 'gemini', displayName: 'Gemini' },
  { key: 'grokai', displayName: 'GrokAI' },
  { key: 'grok-build', displayName: 'Grok-Build' },
  { key: 'cursor-cli', displayName: 'Cursor' },
  { key: 'groq', displayName: 'Groq' },
  { key: 'kimi', displayName: 'Kimi' },
  { key: 'kimi-code', displayName: 'Kimi-Code' },
  { key: 'local', displayName: 'Local' },
  { key: 'minimax', displayName: 'MiniMax' },
  { key: 'openai', displayName: 'OpenAI' },
  { key: 'openai-codex', displayName: 'OpenAI-Codex' },
  { key: 'openrouter', displayName: 'OpenRouter' },
  { key: 'togetherai', displayName: 'TogetherAI' },
  { key: 'zai', displayName: 'Z.AI' },
];

// ─────────────────────────── DERIVED EXPORTS ───────────────────────────

/**
 * Find the canonical identifier for a provider whose stored value differs
 * only by case ('claude-code' vs 'Claude-Code'). Returns the canonical name,
 * or null when the provider genuinely does not exist. Extracted so the
 * "unknown provider" cleanup can rescue case drift instead of nulling the
 * user's selection — a nulled selection is what armed the Anthropic-first
 * auto-select ladder.
 */
export function canonicalizeProviderCase(knownProviders, value) {
  if (typeof value !== 'string' || !value) return null;
  const lower = value.toLowerCase();
  return knownProviders.find((p) => p.toLowerCase() === lower) || null;
}

// Map internal provider keys to user-facing display names where they differ
export const PROVIDER_DISPLAY_NAMES = {};
for (const p of BUILT_IN_PROVIDERS) {
  // Only add entries where key-based capitalization != display name
  const defaultName = p.key.charAt(0).toUpperCase() + p.key.slice(1);
  if (p.displayName !== defaultName) {
    PROVIDER_DISPLAY_NAMES[p.displayName] = p.displayName;
    PROVIDER_DISPLAY_NAMES[p.key] = p.displayName;
  }
}

/**
 * Presentation-only overrides, applied last.
 *
 * `displayName` above is NOT a label — it is an identifier. It keys
 * PROVIDER_FETCH_ACTIONS (`OpenAI-Codex` → `fetchOpenAICodexModels`), the
 * `allModels` map, `state.providers`, and the localStorage model cache, and
 * resolveProviderKey matches on it. Renaming it to change a label would break
 * model fetching for the provider it renamed. So the label changes here, where
 * the only consumers are `label:` / `placeholder:` / rendered text.
 *
 * Why `openai-codex`: it is the ChatGPT subscription — the same OAuth sign-in
 * that powers Codex, voice, and chat. Users came here with a ChatGPT account
 * and looked for the word ChatGPT; "OpenAI-Codex" next to "OpenAI" read as a
 * second API product they had not bought.
 *
 * Why the rest: `displayName` is an identifier, so it is hyphenated the way a
 * key is, and the connect screen was rendering that hyphen at the user. Nobody
 * subscribes to "Claude-Code" — they subscribe to Claude Code. These are the SAME product, spelled the way its vendor spells
 * it, and each stays distinct from the metered sibling beside it (Claude Code
 * vs Anthropic), which is the distinction the two lanes
 * exist to draw.
 */
const PROVIDER_LABEL_OVERRIDES = {
  'openai-codex': 'ChatGPT',
  'claude-code': 'Claude Code',
  'grok-build': 'Grok Build',
  'kimi-code': 'Kimi Code',
};
for (const [key, label] of Object.entries(PROVIDER_LABEL_OVERRIDES)) {
  const provider = BUILT_IN_PROVIDERS.find((p) => p.key === key);
  PROVIDER_DISPLAY_NAMES[key] = label;
  if (provider) PROVIDER_DISPLAY_NAMES[provider.displayName] = label;
}

/**
 * The text a user actually reads for a provider.
 *
 * Accepts anything a call site happens to hold: a key ('openai-codex'), a
 * display name ('OpenAI-Codex'), or a provider object from either shape —
 * `{ key, displayName }` from this module, `{ id, name }` from the auth API.
 * Every one of those resolves to the same label, which is the point: a provider
 * must not be called two different things on two different screens.
 */
export function providerLabel(provider) {
  if (!provider) return '';
  if (typeof provider === 'string') return PROVIDER_DISPLAY_NAMES[provider] || provider;
  const { id, key, name, displayName } = provider;
  for (const identifier of [id, key, name, displayName]) {
    if (identifier && PROVIDER_DISPLAY_NAMES[identifier]) return PROVIDER_DISPLAY_NAMES[identifier];
  }
  return name || displayName || id || key || '';
}

/**
 * Sort providers the way the list is READ.
 *
 * Both provider lists used to sort by an identifier — this module by
 * `displayName`, the onboarding page by the auth API's `name` — while both
 * RENDERED a label. That worked only while the two strings happened to match.
 * The moment `openai-codex` was labelled "ChatGPT" it broke, and the entry
 * appeared under O, between the OpenAI providers, where nobody scanning for a
 * C would find it. Alphabetical means alphabetical by what is on screen.
 *
 * `sensitivity: 'base'` ignores case and punctuation at the primary strength,
 * so Grok-Build/GrokAI order by their letters rather than by the hyphen.
 */
export const byProviderLabel = (a, b) =>
  providerLabel(a).localeCompare(providerLabel(b), 'en', { sensitivity: 'base' });

/**
 * The AI providers to offer a user who has not connected one yet, in the order
 * they should be read.
 *
 * WHY THIS IS A FUNCTION AND NOT A COMPUTED IN EACH COMPONENT
 * ----------------------------------------------------------
 * Two screens ask this question — the onboarding modal and the setup card in an
 * empty chat — and they used to answer it with two copies of the same twelve
 * lines. Copies drift, and these did: the ChatGPT ordering and labelling fix
 * landed on the modal and the chat card kept sorting by the auth API's `name`
 * and rendering it raw, so the same provider was called "OpenAI Codex" and
 * filed under O on one screen and "ChatGPT" under C on the other. Same defect,
 * same session, one surface behind — which is the signature of duplicated logic
 * rather than of a missed edit.
 *
 * @param {Array<object>} providers  raw provider records from the auth API
 * @param {object} [opts]
 * @param {object} [opts.codexStatus]  store.state.appAuth.codexStatus
 * @returns {Array<object>} the same records, filtered and ordered
 */
export function connectableAiProviders(providers, { codexStatus } = {}) {
  if (!Array.isArray(providers)) return [];

  return providers
    .filter((p) => {
      /**
       * The ChatGPT provider is hidden only when its own service says it is
       * unusable — not when it is merely unconnected, which is the state every
       * provider on this screen is in.
       *
       * `available === true` is required: before the status has loaded it is
       * undefined, and treating that as "unusable" would hide the tile for the
       * first moments of every session.
       */
      if (
        p.id === 'openai-codex'
        && codexStatus?.available === true
        && codexStatus?.apiUsable !== true
      ) {
        return false;
      }

      // `categories` arrives as an array or as a JSON string, depending on
      // which endpoint served it.
      let categories = p.categories;
      if (!Array.isArray(categories)) {
        try {
          categories = categories ? JSON.parse(categories) : [];
        } catch {
          categories = [];
        }
      }
      return categories.some((c) => String(c).toLowerCase() === 'ai');
    })
    // By the LABEL, which is what these grids render. Sorting by the auth API's
    // `name` put ChatGPT under O, between the OpenAI providers.
    .sort(byProviderLabel);
}

/**
 * Providers billed by a flat subscription rather than per token.
 *
 * MIRROR OF backend/src/services/ai/providerConfigs.js SUBSCRIPTION_PROVIDERS.
 * The backend is the source of truth (it holds the per-entry evidence: auth
 * scheme, pricing, which CLI writes the session). The frontend cannot import
 * across the build boundary, so this copy is PINNED BY A CONTRACT TEST —
 * providerLanes.spec.js reads the backend file and fails if the two sets
 * diverge. Add a provider there and the frontend suite tells you to add it
 * here; there is no way to end up with two quietly different answers.
 *
 * NOT the same question as appAuth's CLI_PROVIDER_IDS, which asks "can I probe
 * this provider's credentials on the local filesystem?". Every locally-probed
 * provider is a subscription seat, but not every subscription seat is locally
 * probed — `kimi-code` is billed by seat and has no local auth manager. Merging
 * the two lists would either invent a probe that 404s or drop kimi-code into
 * the metered lane, and both were tried before this comment existed.
 */
export const SUBSCRIPTION_PROVIDER_IDS = new Set([
  'claude-code',
  'openai-codex',
  'antigravity',
  'kimi-code',
  'grok-build',
  'cursor-cli',
]);

/**
 * Subscriptions a first run uses without asking, best first. Every
 * SUBSCRIPTION_PROVIDER_IDS entry appears exactly once (pinned by
 * aiProvider.firstRunDefault.spec.js), so a new seat cannot be silently
 * skipped by first-run detection.
 */
export const FIRST_RUN_SUBSCRIPTION_ORDER = Object.freeze([
  'openai-codex',
  'claude-code',
  'antigravity',
  'grok-build',
  'cursor-cli',
  'kimi-code',
]);

/**
 * The subscriptions already usable on this account, in first-run order.
 * AGNT itself is never in the result: the connectedApps getter always adds it
 * for a signed-in account, which is exactly why "anything connected?" could
 * never tell a ready ChatGPT seat from nothing at all.
 */
export function detectedSubscriptions(connectedIds = []) {
  const connected = new Set((connectedIds || []).map((id) => String(id).toLowerCase()));
  return FIRST_RUN_SUBSCRIPTION_ORDER.filter((id) => connected.has(id));
}

/** Accepts an id string or any provider record shape. */
export function isSubscriptionProvider(provider) {
  const id = typeof provider === 'string' ? provider : provider?.id;
  return SUBSCRIPTION_PROVIDER_IDS.has(String(id || '').toLowerCase());
}

/**
 * The same vendor's OTHER product, across the billing divide.
 *
 * "OpenAI" (metered developer API) and "ChatGPT" (the subscription) are two
 * products with two balances, and a user who has one and picks the other hits a
 * dead end — the panel for the wrong one is where they find out. This map is
 * what lets each panel offer the other in one click, in both directions.
 */
export const PROVIDER_LANE_SIBLING = {
  'openai-codex': 'openai',
  openai: 'openai-codex',
  'claude-code': 'anthropic',
  anthropic: 'claude-code',
  antigravity: 'gemini',
  gemini: 'antigravity',
};

/** Tiles shown per lane before the "+N more" expander. */
export const LANE_PREVIEW_COUNT = 4;

/**
 * Running a model on this machine.
 *
 * SYNTHESIZED HERE, NEVER FETCHED. Every other entry on the connect screen is
 * an account in the remote provider catalog, because every other entry is
 * something you sign into. `local` is not an account — it is a runtime already
 * on the user's disk, with no credential to store and nothing to authorize, so
 * there is no row for it at api.agnt.gg and there should not be one.
 *
 * Deriving the offer from that catalog is what made it disappear: the lane
 * split only ever saw providers the catalog returned, so the single option
 * that needs no network became the first one to vanish when the network was
 * unavailable — exactly backwards, and worst for the user with no accounts at
 * all, who is the one this option exists for.
 *
 * The rest of the app already treats local as a mode rather than a connection:
 * `handleProviderClick` selects it without an auth round trip, the chat and
 * settings pickers keep it enabled regardless of `connectedApps`, and the
 * workspace list includes it unconditionally. This makes the connect screen
 * agree with them.
 *
 * Frozen because it is a module-level singleton handed to every caller; one
 * component mutating it would change what every other screen renders.
 */
export const LOCAL_PROVIDER = Object.freeze({
  id: 'local',
  name: 'Local',
  icon: 'terminal',
  categories: ['AI'],
  // Not 'apikey' and not 'oauth': there is no credential to collect. The panel
  // branches on this, so naming it honestly keeps local out of both forms.
  connectionType: 'none',
});

/**
 * The connectable AI providers, split by WHAT THEY COST rather than by how they
 * authenticate.
 *
 * "OAuth vs API key" is our vocabulary. "Already paid for vs charges me per
 * token" is the user's, and it is the only distinction that changes what they
 * should click. A flat alphabetical wall put OpenAI and ChatGPT side by side
 * with nothing saying one bills per token and the other does not.
 *
 * ORDER WITHIN A LANE, in three stable passes over the label order:
 *   1. connected first — a connection must never hide behind "+N more"
 *   2. then the vendors that sell BOTH a plan and a metered API
 *   3. then everything else, alphabetically
 *
 * Rule 2 exists because a purely alphabetical preview showed Anthropic,
 * Cerebras, Chutes and DeepSeek while burying OpenAI and Google — the two keys
 * most people arrive holding — behind the expander. Rather than invent a
 * popularity list to maintain, it reuses PROVIDER_LANE_SIBLING: a vendor that
 * sells on both sides of the billing divide is by definition one a user might
 * arrive with either way, and those are the household names. It also keeps a
 * pair's two halves visible together, so the cross-sell link points at a tile
 * the user can see.
 *
 * Array#sort is stable, so label order survives within each group.
 *
 * @param {Array<object>} providers  raw provider records from the auth API
 * @param {object} [opts]
 * @param {object} [opts.codexStatus]  store.state.appAuth.codexStatus
 * @param {Array<string>} [opts.connectedIds]  store.state.appAuth.connectedApps
 * @returns {{subscription: object[], api: object[], local: object[]}}
 */
export function providerLanes(providers, { codexStatus, connectedIds } = {}) {
  const connected = new Set(
    (Array.isArray(connectedIds) ? connectedIds : []).map((id) => String(id).toLowerCase()),
  );
  const lanes = { subscription: [], api: [], local: [] };

  for (const provider of connectableAiProviders(providers, { codexStatus })) {
    const id = String(provider?.id || '').toLowerCase();
    // `local` is a runtime on this machine, not an account — it belongs to
    // neither billing lane and is offered as a footnote instead.
    if (id === 'local') lanes.local.push(provider);
    else if (SUBSCRIPTION_PROVIDER_IDS.has(id)) lanes.subscription.push(provider);
    else lanes.api.push(provider);
  }

  // Offered unconditionally — including when the catalog is empty, malformed,
  // or never arrived. A catalog record wins if one ever exists, so this can
  // never produce a duplicate. See LOCAL_PROVIDER for why it is not fetched.
  if (lanes.local.length === 0) lanes.local.push(LOCAL_PROVIDER);

  const rank = (provider) => {
    const id = String(provider?.id || '').toLowerCase();
    if (connected.has(id)) return 0;
    if (PROVIDER_LANE_SIBLING[id]) return 1;
    return 2;
  };
  const byRank = (a, b) => rank(a) - rank(b);

  // Safe to sort in place: connectableAiProviders returns a fresh array, so
  // this never reorders the Vuex state the caller passed in.
  lanes.subscription.sort(byRank);
  lanes.api.sort(byRank);

  return lanes;
}

// Ordered in place, so EVERY list derived below inherits it rather than each
// deriving its own order.
BUILT_IN_PROVIDERS.sort(byProviderLabel);

// Resolve any provider identifier (display name, key, or mixed case) to its canonical key.
// e.g. "Z.AI" → "zai", "Z-AI" → "zai", "GrokAI" → "grokai", "openai" → "openai"
const LISTING_SOURCES = new Set(['live', 'cache', 'persisted', 'fallback', 'static']);

/**
 * The provenance fields of a model-list response, or null for a backend that
 * does not send them (older build, custom provider). Never invents `stale`.
 */
export function listingFromResponse(data) {
  if (!data || !LISTING_SOURCES.has(data.source)) return null;
  return {
    source: data.source,
    stale: data.stale === true,
    fetchedAt: typeof data.fetchedAt === 'string' ? data.fetchedAt : null,
    upstreamError: typeof data.upstreamError === 'string' && data.upstreamError ? data.upstreamError : null,
  };
}

/** One sentence for a stale list: what is shown instead, and why. */
export function describeStaleListing(providerName, listing) {
  if (!listing?.stale) return '';
  let shown = 'built-in defaults, which may be out of date';
  if (listing.source === 'persisted' || listing.source === 'cache') {
    const when = listing.fetchedAt ? new Date(listing.fetchedAt) : null;
    shown = when && !Number.isNaN(when.getTime())
      ? `the list it last returned (${when.toLocaleString()})`
      : 'the list it last returned';
  }
  const reason = listing.upstreamError ? ` Reason: ${listing.upstreamError}` : '';
  return `${providerName} did not return its model list, so this shows ${shown}.${reason}`;
}

export function resolveProviderKey(identifier) {
  if (!identifier) return null;
  const lower = identifier.toLowerCase();
  // Direct key match
  const byKey = BUILT_IN_PROVIDERS.find((p) => p.key === lower);
  if (byKey) return byKey.key;
  // Display name match (case-insensitive)
  const byDisplay = BUILT_IN_PROVIDERS.find((p) => p.displayName.toLowerCase() === lower);
  if (byDisplay) return byDisplay.key;
  // Fuzzy match: strip non-alphanumeric chars (e.g. "Z-AI", "Z.AI" → "zai")
  const stripped = lower.replace(/[^a-z0-9]/g, '');
  const byFuzzy = BUILT_IN_PROVIDERS.find(
    (p) => p.key === stripped || p.displayName.toLowerCase().replace(/[^a-z0-9]/g, '') === stripped,
  );
  if (byFuzzy) return byFuzzy.key;
  // Not a built-in provider — return as-is (custom provider ID)
  return identifier;
}

// Single source of truth for AI providers that require API keys (excludes 'Local')
/**
 * The name the store keys a provider by ('claude-code' -> 'Claude-Code',
 * 'cursor-cli' -> 'Cursor'), from any identifier a screen holds. Unknown ids
 * (custom providers) come back unchanged.
 *
 * Replaces a hand-written map that each connect screen kept for itself. The
 * copies drifted: onboarding's had no subscription entries at all, so picking
 * Claude Code there fetched models under 'claude-code', a key nothing reads.
 */
export function providerStoreName(identifier) {
  const key = resolveProviderKey(String(identifier || ''));
  return BUILT_IN_PROVIDERS.find((p) => p.key === key)?.displayName || identifier;
}

/**
 * Whether a provider picker should offer "Connect" for this provider rather
 * than letting it be picked.
 *
 * One answer for every picker. Each used to compare for itself, and the copy
 * that lower-cased the store name instead of resolving it ("Cursor" ->
 * 'cursor', but the connection is 'cursor-cli'; "Z.AI" -> 'z.ai', not 'zai')
 * called those providers unconnected while they were connected.
 *
 * Local has no account to connect; whether a local server is running is a
 * separate check the pickers already make.
 *
 * @param {string} provider       store name or key ('Cursor', 'cursor-cli')
 * @param {string[]} connectedIds appAuth connectedApps
 */
export function providerNeedsConnecting(provider, connectedIds) {
  const key = resolveProviderKey(String(provider || ''));
  if (!key || key === 'local') return false;
  return !(connectedIds || []).some((id) => String(id).toLowerCase() === key);
}

export const AI_PROVIDERS_WITH_API = BUILT_IN_PROVIDERS.filter((p) => p.key !== 'local').map((p) => p.key);

// Mapping of provider display names to their fetch action names (auto-generated)
export const PROVIDER_FETCH_ACTIONS = {};
for (const p of BUILT_IN_PROVIDERS) {
  const actionSuffix = p.displayName.replace(/[-.]/g, '');
  PROVIDER_FETCH_ACTIONS[p.displayName] = `aiProvider/fetch${actionSuffix}Models`;
}
