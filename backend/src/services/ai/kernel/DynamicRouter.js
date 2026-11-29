/**
 * DynamicRouter.js — the one call the orchestrator makes.
 *
 * Composes the four pieces (intent → candidates → chain → decision log) so the
 * wiring inside OrchestratorService stays a single branch. Everything here is
 * failure-tolerant by construction: routing is an OPTIMISATION, and an
 * optimisation that can fail a request is worse than no optimisation. Every
 * error path returns `null`, and the caller then uses the static chain it
 * would have used before this feature existed.
 */

import { classifyIntent } from '../../../utils/shared/routingIntent.js';
import { buildDynamicChain, estimateCost } from './DynamicChain.js';
import { collectCandidates, getSessionAffinity } from './routingCandidates.js';
import { parseRoutingPolicy } from '../../../utils/shared/routingMode.js';
import RoutingDecisionModel from '../../../models/RoutingDecisionModel.js';
import {
  getModelMetadata,
  isSubscriptionProvider,
  notionalSeatCostPer1M,
} from '../providerConfigs.js';

/**
 * What the account default would have cost for this same turn.
 *
 * The router is graded against this number, so it is computed from the SAME
 * estimator as the chosen model. Comparing an estimate to a measurement would
 * make every saving figure an artefact of the two methods disagreeing.
 */
function baselineCost(provider, model, intent) {
  const meta = getModelMetadata(provider, model) || {};
  // Subscription seats must use their NOTIONAL rate on both sides of the
  // savings comparison, or the router claims fictional savings whenever the
  // account default is itself a seat. A user with a Claude-Code default and
  // dynamic routing sending a turn to a Kimi seat has saved SEAT-QUOTA on the
  // more constrained plan — that is real but small — and if the baseline
  // uses Anthropic's $6/M metered rate it books $5.40/M of "savings" that
  // never existed.
  const subscription = isSubscriptionProvider(provider);
  return estimateCost(
    {
      provider,
      model,
      subscription,
      notionalCostPer1M: subscription ? notionalSeatCostPer1M(provider) : null,
      inputCostPer1M: Number.isFinite(meta.inputCostPer1M) ? meta.inputCostPer1M : null,
      outputCostPer1M: Number.isFinite(meta.outputCostPer1M) ? meta.outputCostPer1M : null,
    },
    intent
  );
}

/**
 * Build a routed provider chain for a turn.
 *
 * @param {object} args
 * @param {string}  args.userId
 * @param {string}  [args.authToken]
 * @param {object}  args.authManager        injected AuthManager singleton
 * @param {string}  [args.conversationId]
 * @param {string}  [args.origin]           LlmCallModel origin for this surface
 * @param {string}  args.hintProvider       account/agent default (the baseline)
 * @param {string}  args.hintModel
 * @param {object}  [args.policy]           parsed routing policy
 * @param {object}  [args.intentInput]      extra signals (hasImages, hasTools…)
 * @param {boolean} [args.shadow]           compute + record but do not execute
 * @returns {Promise<{chain: Array, decision: object}|null>} null ⇒ caller keeps
 *   its static chain. Never throws.
 */
export async function buildRoutedChain({
  userId,
  authToken = null,
  authManager,
  conversationId = null,
  origin = null,
  hintProvider,
  hintModel,
  policy = null,
  intentInput = {},
  shadow = false,
} = {}) {
  try {
    if (!userId || !authManager) return null;

    const resolvedPolicy = policy && Number.isFinite(policy.lambda)
      ? policy
      : parseRoutingPolicy(policy);

    const session = await getSessionAffinity(userId, conversationId);

    // A conversation re-sends its whole history every turn, and that re-read is
    // the dominant cost. Without a size the estimator assumes a 2k-token
    // prompt, so a 150k-token conversation was priced as a short question on
    // every model and the cache term had nothing real to weigh against. The
    // last turn's prompt is the best estimate of this one.
    const sizedInput = !(intentInput.contextTokens > 0) && session.promptTokens > 0
      ? { ...intentInput, contextTokens: session.promptTokens }
      : intentInput;
    const intent = classifyIntent({ origin, ...sizedInput });

    const candidates = await collectCandidates({ userId, authToken, authManager, intent });

    if (!candidates || candidates.length === 0) return null;

    const chain = buildDynamicChain({
      intent,
      candidates,
      policy: resolvedPolicy,
      session,
      hint: { provider: hintProvider, model: hintModel },
    });

    if (!Array.isArray(chain) || chain.length === 0) return null;

    const head = chain[0];

    // Nothing eligible — buildDynamicChain returned the hint untouched. That is
    // the correct degraded answer, but it is not a ROUTING decision, so it is
    // not recorded as one and the caller keeps its own chain.
    if (!head.provider || head.score === null) return null;

    const predicted = head.estimatedCostUsd;
    const baseline = baselineCost(hintProvider, hintModel, intent);

    const decision = {
      userId,
      conversationId,
      origin,
      mode: shadow ? 'shadow' : 'dynamic',
      policy: resolvedPolicy.mode,
      stake: intent.stake,
      verifiability: intent.verifiability,
      chosenProvider: head.provider,
      chosenModel: head.model,
      chosenReason: head.reason,
      baselineProvider: hintProvider,
      baselineModel: hintModel,
      predictedCostUsd: Number.isFinite(predicted) ? predicted : null,
      baselineCostUsd: Number.isFinite(baseline) ? baseline : null,
      candidatesConsidered: head.consideredCount ?? null,
      shadow,
      chain: chain.map((t) => ({ provider: t.provider, model: t.model, reason: t.reason })),
    };

    // Deliberately NOT awaited: the audit trail must never sit between the user
    // and their answer.
    RoutingDecisionModel.record(decision).catch(() => {});

    // Strip the audit fields before handing the chain to runWithFallback. It
    // consumes { provider, model, tier, primary }; anything extra just travels
    // into log lines and SSE payloads for no benefit. `reason` is kept because
    // the failover event surfaces it to the user.
    const executable = chain.map((t) => ({
      provider: t.provider,
      model: t.model,
      tier: t.tier,
      primary: t.primary,
      reason: t.reason,
    }));

    return { chain: executable, decision };
  } catch (err) {
    console.warn('[Routing] Dynamic chain build failed, using static chain:', err.message);
    return null;
  }
}

export default { buildRoutedChain };
