import { skillIdentity } from '../../utils/skillTrust.js';
import { outcomeSummary, processExperiences } from './experience.js';
import { checkDraft, publishSkill, restoreSkill, skillProposal } from './skillReview.js';
import { randomUUID } from 'node:crypto';
import { getLearningCoordinator } from './LearningCoordinator.js';
import { classifyProposalTier, hash, learningError, scoreTrial } from './learningContract.js';
import { OpportunityMiner } from './OpportunityMiner.js';
import {
  applyProposalChanges,
  authorProposalForOpportunity,
  revertProposalChanges,
} from './SelfAuthoringForge.js';
import { extractLlmCostHotspots, hasTable } from './TraceEvidenceExtractor.js';
import {
  buildReplaySuiteFromHistory,
  buildReplaySuiteFromTraces,
  createPolicyReplayExecutor,
  defaultBaselineExecutor,
  runCausalReplay,
} from './TraceReplayHarness.js';
import { verifyPatchInSandbox } from './WorktreeVerifier.js';

export const PROPOSAL_KINDS = Object.freeze(['policy', 'code_patch', 'workflow_patch', 'prompt_patch', 'regression_test', 'skill_version']);
const DAY_MS = 86400000;
const UNSAFE_GUIDANCE_RE = /\b(ignore errors|skip verification|omit required|disable safety)\b/i;

function parseProposal(row) {
  if (!row) return null;
  const patch = row.patch_json ? JSON.parse(row.patch_json) : null;
  const verification = row.verification_json ? JSON.parse(row.verification_json) : null;
  const rollback = row.rollback_json ? JSON.parse(row.rollback_json) : null;
  const autonomyTier = verification?.autonomyTier || classifyProposalTier({ kind: row.kind, capability: row.capability, patch });
  return { ...row, patch, verification, rollback, autonomyTier };
}

function validateProposalSpec(spec) {
  if (!spec || typeof spec !== 'object') throw learningError('invalid_proposal');
  if (!PROPOSAL_KINDS.includes(spec.kind)) throw learningError('invalid_proposal_kind');
  if (typeof spec.title !== 'string' || !spec.title.trim() || spec.title.length > 200) throw learningError('invalid_proposal_title');
  if (typeof spec.capability !== 'string' || !/^[a-zA-Z0-9_.:-]{1,120}$/.test(spec.capability)) throw learningError('invalid_capability');
  if (typeof spec.diffSummary !== 'string' || !spec.diffSummary.trim() || spec.diffSummary.length > 500) throw learningError('invalid_diff_summary');
  if (!spec.patch || typeof spec.patch !== 'object' || Array.isArray(spec.patch)) throw learningError('invalid_patch');
  const targetPath = spec.targetPath == null ? null : String(spec.targetPath).slice(0, 240);
  return {
    findingId: spec.findingId || null,
    kind: spec.kind,
    title: spec.title.trim(),
    capability: spec.capability,
    errorKind: spec.errorKind || null,
    targetPath,
    diffSummary: spec.diffSummary.trim(),
    patch: spec.patch,
  };
}

const MUTABLE_PATCH_KEYS = new Set(['evidence', 'canaryBaseline', 'traceIds', 'errorSamples', 'duplicateStats']);

function stablePatchForHash(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return patch;
  const stable = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!MUTABLE_PATCH_KEYS.has(key)) stable[key] = value;
  }
  return stable;
}

function canonicalProposalHash(spec) {
  return hash({
    kind: spec.kind,
    capability: spec.capability,
    errorKind: spec.errorKind || null,
    targetPath: spec.targetPath || null,
    patch: stablePatchForHash(spec.patch),
  });
}

function policyActionGroup(candidate) {
  return candidate?.action?.type === 'cache_read_only' ? 'cache' : 'retry';
}

function deriveProposalState(replayReport, externalCheck) {
  if (externalCheck && !externalCheck.passed) return 'rejected';
  if (replayReport) {
    if (replayReport.verdict === 'verified_improvement') return 'verified';
    if (replayReport.verdict === 'regressed' || replayReport.verdict === 'goodhart_blocked') return 'rejected';
    return 'draft';
  }
  return externalCheck?.passed && externalCheck.passedTests > 0 ? 'verified' : 'draft';
}

function deriveProposalVerdict(replayReport, externalCheck) {
  if (externalCheck && !externalCheck.passed) return 'verifier_failed';
  if (replayReport?.verdict) return replayReport.verdict;
  return externalCheck?.passed && externalCheck.passedTests > 0 ? 'verified_improvement' : 'unverified';
}

function pctReduction(before, after) {
  if (!Number.isFinite(before) || before <= 0 || !Number.isFinite(after)) return 0;
  return Number((((before - after) / before) * 100).toFixed(2));
}

function avgNumber(arr) {
  return arr.length ? Number((arr.reduce((s, v) => s + v, 0) / arr.length).toFixed(2)) : 0;
}

function evaluatePromptPatchGate(spec, baseline) {
  const guidanceText = String(spec.patch?.guidanceText || '').trim();
  const targetType = spec.patch?.targetType || 'prompt_guidance';
  if (targetType === 'prompt_guidance') {
    if (guidanceText.length < 15 || guidanceText.length > 400 || UNSAFE_GUIDANCE_RE.test(guidanceText)) {
      return {
        state: 'rejected',
        verdict: 'goodhart_blocked',
        canary: null,
        reason: 'Guidance must be concise (15-400 chars) and preserve required output safety.',
      };
    }
  }
  const origin = spec.patch?.origin || (spec.capability.startsWith('llm:') ? spec.capability.slice(4) : 'orchestrator');
  const model = spec.patch?.model || null;
  const fallbackBase = { origin, model, calls: 0, avgTokens: 0, avgDurationMs: 0, avgCostUsd: 0, cacheHitRatio: 0 };
  return {
    state: 'verified',
    verdict: 'canary_ready',
    canary: {
      status: 'ready',
      origin,
      model,
      minimumSamples: 10,
      maxSamples: 25,
      baseline: baseline || spec.patch?.canaryBaseline || fallbackBase,
      observed: null,
      measured: null,
    },
    reason: 'Validated for live canary measurement on real llm_calls telemetry.',
  };
}

function decideLlmCanaryOutcome(base, observed, { minN, maxN }) {
  if (observed.calls < minN) return { decision: 'watching', measured: null };
  const tokSaved = pctReduction(base.avgTokens, observed.avgTokens);
  const latSaved = pctReduction(base.avgDurationMs, observed.avgDurationMs);
  const costSaved = pctReduction(base.avgCostUsd, observed.avgCostUsd);
  const tokenRegressed = base.avgTokens > 0 && observed.avgTokens > base.avgTokens * 1.15;
  const costRegressed = base.avgCostUsd > 0 && observed.avgCostUsd > base.avgCostUsd * 1.15;
  if (observed.errorRate > 0.05 || tokenRegressed || costRegressed) {
    return { decision: 'revert', reason: 'measured_llm_regression', measured: null };
  }
  if (observed.runs < minN) return { decision: 'watching' };
  if (observed.flagged / observed.runs > 0.05) return { decision: 'revert', reason: 'outcome_regression' };
  if (tokSaved >= 5 || latSaved >= 5 || costSaved >= 5) {
    return { decision: 'confirm', measured: { tokenReductionPct: tokSaved, latencyReductionPct: latSaved, costReductionPct: costSaved } };
  }
  if (observed.calls >= maxN) {
    return { decision: 'revert', reason: 'no_measured_benefit', measured: null };
  }
  return { decision: 'watching', measured: null };
}

function aggregateProposalImpact(proposals) {
  const byState = {};
  const byKind = {};
  const failureDeltas = [];
  const offlineLatency = [];
  const offlineTokens = [];
  const latencyReductions = [];
  const tokenReductions = [];
  let totalRegressions = 0;
  let autoApplied = 0;
  let activeCanaries = 0;

  for (const p of proposals) {
    byState[p.state] = (byState[p.state] || 0) + 1;
    byKind[p.kind] = (byKind[p.kind] || 0) + 1;
    if (p.state === 'promoted' && p.rollback?.autoApplied) autoApplied++;
    if (p.state === 'promoted' && p.verification?.canary?.status === 'watching') activeCanaries++;
    if (p.state !== 'verified' && p.state !== 'promoted') continue;
    const allowReplay = p.kind !== 'prompt_patch' || p.verification?.mode === 'causal_replay';
    const m = allowReplay ? p.verification?.replay?.metrics : null;
    if (Number.isFinite(m?.failureRateDelta)) failureDeltas.push(m.failureRateDelta);
    if (Number.isFinite(m?.latencyReductionPct)) offlineLatency.push(m.latencyReductionPct);
    if (Number.isFinite(m?.tokenReductionPct)) offlineTokens.push(m.tokenReductionPct);
    const measured = p.verification?.canary?.status === 'confirmed' && p.verification.canary.observed?.runs > 0 ? p.verification.canary.measured : null;
    if (Number.isFinite(measured?.latencyReductionPct)) latencyReductions.push(measured.latencyReductionPct);
    if (Number.isFinite(measured?.tokenReductionPct)) tokenReductions.push(measured.tokenReductionPct);
    totalRegressions += Number(p.verification?.replay?.gate?.regressions || 0);
  }

  return {
    proposals: { total: proposals.length, byState, byKind, autoApplied, activeCanaries },
    replayGains: {
      samples: failureDeltas.length,
      avgLatencyReductionPct: avgNumber(offlineLatency),
      avgTokenReductionPct: avgNumber(offlineTokens),
      avgFailureRateReduction: avgNumber(failureDeltas.map(v => v * 100)),
      totalReplayRegressions: totalRegressions,
    },
    verifiedGains: {
      samples: tokenReductions.length,
      avgLatencyReductionPct: avgNumber(latencyReductions),
      avgTokenReductionPct: avgNumber(tokenReductions),
      totalReplayRegressions: totalRegressions,
    },
  };
}

/**
 * Orchestrates the 3-tier self-improvement loop:
 *  - Tier 0 (safe read-only retry/backoff/cache policies): auto-applied on verified replay
 *  - Tier 1 (orchestrator frozen runtime guidance): auto-canary measured on live llm_calls
 *  - Tier 2 (workflow/code/agent-prompt edits): owner hash-bound approval required
 * User Undo is respected permanently for a candidate hash; regressions auto-revert.
 */
export class SelfImprovementEngine {
  constructor(coordinator, { miner = null, repoRoot = null, allowRepoWrite = false } = {}) {
    this.coordinator = coordinator;
    this.miner = miner || new OpportunityMiner(coordinator);
    this.repoRoot = repoRoot;
    this.allowRepoWrite = allowRepoWrite;
    this._lastAutoRunAt = 0;
  }

  async ownedProposal(id, userId) {
    this.coordinator.assertUser(userId);
    const row = await this.coordinator.get('SELECT * FROM learning_proposals WHERE id=? AND user_id=?', [id, userId]);
    if (!row) throw learningError('not_found', 404);
    return parseProposal(row);
  }

  async listProposals(userId, { state = null, limit = 50 } = {}) {
    this.coordinator.assertUser(userId);
    const maxRows = Math.max(1, Math.min(200, Number(limit) || 50));
    const rows = state
      ? await this.coordinator.all('SELECT * FROM learning_proposals WHERE user_id=? AND state=? ORDER BY updated_at DESC LIMIT ?', [userId, state, maxRows])
      : await this.coordinator.all('SELECT * FROM learning_proposals WHERE user_id=? ORDER BY updated_at DESC LIMIT ?', [userId, maxRows]);
    return rows.map(parseProposal);
  }

  async queryLlmWindowStats(userId, origin, model, sinceIso, { okOnly = false, proposalId = null, cleanOnly = false } = {}) {
    if (!(await hasTable(this.coordinator, 'llm_calls'))) return null;
    const statusClause = okOnly ? "AND status='ok'" : '';
    const modelClause = model ? 'AND model=?' : '';
    const params = model ? [userId, origin, model, sinceIso] : [userId, origin, sinceIso];
    const exposure = proposalId ? `JOIN learning_work w ON w.source_id=c.execution_id AND w.user_id=c.user_id AND w.source_type='agent'
      JOIN learning_events e ON e.work_id=w.id AND e.user_id=w.user_id AND e.type='exposure' AND e.capability=?` : '';
    const corrected = `EXISTS (SELECT 1 FROM learning_events r WHERE r.work_id=w.id
      AND r.user_id=w.user_id AND r.type='review' AND r.capability='correction')`;
    const quality = proposalId ? `COUNT(DISTINCT w.id) AS runs,
      COUNT(DISTINCT CASE WHEN w.state!='completed' THEN w.id END) AS flagged,
      COUNT(DISTINCT CASE WHEN ${corrected} THEN w.id END) AS corrected,` : '';
    const excludeCorrections = proposalId && cleanOnly ? `AND NOT ${corrected}` : '';
    if (proposalId) params.unshift('prompt:' + proposalId);
    return this.coordinator.get(
      `SELECT ${quality} COUNT(*) AS calls,
              SUM(CASE WHEN status != 'ok' THEN 1 ELSE 0 END) AS errors,
              COALESCE(AVG(input_tokens + output_tokens), 0) AS avg_tokens,
              COALESCE(AVG(duration_ms), 0) AS avg_ms,
              COALESCE(AVG(cost_usd), 0) AS avg_cost,
              COALESCE(SUM(input_tokens), 0) AS in_tok,
              COALESCE(SUM(cache_read_tokens), 0) AS cache_tok
       FROM llm_calls c ${exposure} WHERE c.user_id=? AND origin=? ${modelClause} ${statusClause} AND ts>=? ${excludeCorrections}`,
      params
    );
  }

  async fetchLlmBaseline(userId, origin, model, windowDays = 14) {
    const sinceIso = new Date(this.coordinator.clock() - windowDays * DAY_MS).toISOString();
    const row = await this.queryLlmWindowStats(userId, origin, model, sinceIso, { okOnly: true });
    if (!row || !row.calls) return null;
    const inTok = Number(row.in_tok) || 0;
    return {
      origin,
      model: model || null,
      calls: Number(row.calls) || 0,
      avgTokens: Math.round(Number(row.avg_tokens) || 0),
      avgDurationMs: Math.round(Number(row.avg_ms) || 0),
      avgCostUsd: Number((Number(row.avg_cost) || 0).toFixed(6)),
      cacheHitRatio: inTok > 0 ? Number(Math.min(1, (Number(row.cache_tok) || 0) / inTok).toFixed(4)) : 0,
    };
  }

  async runReplayEvaluation(userId, spec, { suite, baselineExecutor, candidateExecutor, thresholds }) {
    if (suite && candidateExecutor) {
      return runCausalReplay({
        suite,
        baselineExecutor: baselineExecutor || defaultBaselineExecutor,
        candidateExecutor,
        thresholds,
      });
    }
    if (spec.kind !== 'policy' || !spec.patch?.candidate) return null;
    const isCache = spec.patch.candidate?.action?.type === 'cache_read_only';
    const builtSuite = isCache
      ? await buildReplaySuiteFromTraces(this.coordinator, userId, { capability: spec.capability, limit: 80 })
      : await buildReplaySuiteFromHistory(this.coordinator, userId, { capability: spec.capability, errorKind: spec.errorKind });
    if (!builtSuite.cases.length) return null;
    return runCausalReplay({
      suite: builtSuite,
      baselineExecutor: baselineExecutor || defaultBaselineExecutor,
      candidateExecutor: candidateExecutor || createPolicyReplayExecutor(spec.patch.candidate),
      thresholds,
    });
  }

  async runExternalVerification(spec, { verifier, repoRoot }) {
    if (typeof verifier === 'function') return verifier(spec);
    const isCodeKind = spec.kind === 'code_patch' || spec.kind === 'regression_test';
    const hasFiles = (spec.patch?.edits?.length || 0) > 0 || (spec.patch?.generatedFiles?.length || 0) > 0;
    if (!isCodeKind || !repoRoot || !hasFiles) return null;
    return verifyPatchInSandbox({
      repoRoot,
      edits: spec.patch.edits || [],
      generatedFiles: spec.patch.generatedFiles || [],
      testFiles: spec.patch.testFiles || [],
    });
  }

  async evaluateCandidate(userId, spec, { suite, baselineExecutor, candidateExecutor, verifier, thresholds, repoRoot = this.repoRoot } = {}) {
    const autonomyTier = classifyProposalTier(spec);
    if (spec.kind === 'skill_version') {
      await checkDraft(this.coordinator, userId, spec);
      return { state: 'verified', verification: { mode: 'draft_review', autonomyTier, verdict: 'review_required', verifiedAt: this.coordinator.clock() } };
    }
    if (spec.kind === 'prompt_patch' && !suite && !candidateExecutor) {
      const origin = spec.patch?.origin || (spec.capability.startsWith('llm:') ? spec.capability.slice(4) : 'orchestrator');
      const baseline = spec.patch?.canaryBaseline || await this.fetchLlmBaseline(userId, origin, spec.patch?.model || null);
      const gate = evaluatePromptPatchGate(spec, baseline);
      return {
        state: gate.state,
        verification: {
          verifiedAt: this.coordinator.clock(),
          mode: 'live_canary',
          autonomyTier,
          verdict: gate.verdict,
          reason: gate.reason,
          canary: gate.canary,
          replay: null,
          externalCheck: null,
        },
      };
    }

    const replayReport = await this.runReplayEvaluation(userId, spec, { suite, baselineExecutor, candidateExecutor, thresholds });
    const externalCheck = await this.runExternalVerification(spec, { verifier, repoRoot });
    const state = deriveProposalState(replayReport, externalCheck);
    const verification = {
      verifiedAt: this.coordinator.clock(),
      mode: replayReport ? 'causal_replay' : externalCheck ? 'sandbox_verifier' : 'manual',
      autonomyTier,
      verdict: deriveProposalVerdict(replayReport, externalCheck),
      replay: replayReport,
      externalCheck,
    };
    return { state, verification };
  }

  async submitProposal(userId, rawSpec, options = {}) {
    this.coordinator.assertUser(userId);
    const spec = validateProposalSpec(rawSpec);
    const candidateHash = canonicalProposalHash(spec);
    const { state, verification } = await this.evaluateCandidate(userId, spec, options);
    const now = this.coordinator.clock();

    return this.coordinator.transaction(async () => {
      const existing = await this.coordinator.get('SELECT * FROM learning_proposals WHERE user_id=? AND candidate_hash=?', [userId, candidateHash]);
      if (existing) {
        if (existing.state === 'promoted' || existing.state === 'reverted') return parseProposal(existing);
        await this.coordinator.run(
          `UPDATE learning_proposals SET title=?, diff_summary=?, patch_json=?, state=?, verification_json=?, revision=revision+1, updated_at=? WHERE id=? AND user_id=?`,
          [spec.title, spec.diffSummary, JSON.stringify(spec.patch), state, JSON.stringify(verification), now, existing.id, userId]
        );
        return this.ownedProposal(existing.id, userId);
      }
      const id = randomUUID();
      await this.coordinator.run(
        `INSERT INTO learning_proposals(id,user_id,finding_id,kind,title,capability,error_kind,target_path,diff_summary,patch_json,candidate_hash,state,verification_json,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [id, userId, spec.findingId, spec.kind, spec.title, spec.capability, spec.errorKind, spec.targetPath, spec.diffSummary, JSON.stringify(spec.patch), candidateHash, state, JSON.stringify(verification), now, now]
      );
      return this.ownedProposal(id, userId);
    });
  }

  async hasActiveCanaryForCapability(userId, capability) {
    const row = await this.coordinator.get(
      `SELECT id FROM learning_proposals WHERE user_id=? AND kind='prompt_patch' AND state='promoted' AND capability=? LIMIT 1`,
      [userId, capability]
    );
    return Boolean(row);
  }

  async maybeAutoPromote(userId, proposal) {
    if (proposal.state !== 'verified') return proposal;
    const tier = proposal.autonomyTier || classifyProposalTier(proposal);
    if (tier === 'tier0_auto' && proposal.verification?.verdict === 'verified_improvement') {
      if (await this.hasOverlappingPolicyTrial(userId, proposal)) return proposal;
      return this.promoteProposal(userId, proposal.id, {
        revision: proposal.revision,
        candidateHash: proposal.candidate_hash,
        promotedBy: 'auto_tier0',
      });
    }
    if (tier === 'tier1_canary' && proposal.verification?.verdict === 'canary_ready') {
      if (await this.hasActiveCanaryForCapability(userId, proposal.capability)) return proposal;
      return this.promoteProposal(userId, proposal.id, {
        revision: proposal.revision,
        candidateHash: proposal.candidate_hash,
        promotedBy: 'auto_tier1_canary',
      });
    }
    return proposal;
  }

  async supersedeLegacySyntheticProposals(userId) {
    const legacy = await this.coordinator.all(
      `SELECT id, verification_json FROM learning_proposals
       WHERE user_id=? AND kind='prompt_patch' AND state IN ('draft','verified')
         AND json_extract(verification_json, '$.mode') IS NULL
         AND json_extract(verification_json, '$.canary') IS NULL`,
      [userId]
    );
    if (!legacy.length) return 0;
    const now = this.coordinator.clock();
    for (const row of legacy) {
      const prev = row.verification_json ? JSON.parse(row.verification_json) : {};
      const next = { ...prev, mode: 'legacy_superseded', verdict: 'superseded_synthetic', replay: null };
      await this.coordinator.run(
        `UPDATE learning_proposals SET state='rejected', verification_json=?, revision=revision+1, updated_at=? WHERE id=? AND user_id=?`,
        [JSON.stringify(next), now, row.id, userId]
      );
    }
    return legacy.length;
  }

  async runCycle(userId, { windowDays = 14, maxProposals = 5, autoApply = true, suiteBuilder = null, candidateExecutorFactory = null, verifier = null, thresholds = {}, runWorktreeVerify = false, repoRoot = this.repoRoot } = {}) {
    this.coordinator.assertUser(userId);
    const settings = await this.coordinator.get('SELECT paused FROM learning_settings WHERE user_id=?', [userId]);
    if (settings?.paused) return { paused: true, mined: 0, proposals: [], verifiedCount: 0, autoAppliedCount: 0, canaryCount: 0, rejectedCount: 0 };
    await this.supersedeLegacySyntheticProposals(userId);

    const report = await this.miner.mine(userId, { windowDays, limit: Math.max(1, Math.min(25, Number(maxProposals) || 5)) * 2 });
    const proposals = [];
    for (const opp of report.opportunities) {
      if (proposals.length >= maxProposals) break;
      const authored = await authorProposalForOpportunity(this.coordinator, userId, opp, { windowDays, repoRoot, runWorktreeVerify });
      if (!authored?.spec) continue;
      const suite = typeof suiteBuilder === 'function' ? await suiteBuilder(opp, authored.spec) : authored.suite;
      const candidateExecutor = typeof candidateExecutorFactory === 'function' ? candidateExecutorFactory(opp, authored.spec) : authored.candidateExecutor;
      const activeVerifier = typeof verifier === 'function' ? verifier : authored.verifier;
      let saved = await this.submitProposal(userId, authored.spec, { suite, candidateExecutor, verifier: activeVerifier, thresholds, repoRoot });
      if (autoApply && saved.state === 'verified') {
        try { saved = await this.maybeAutoPromote(userId, saved); } catch { /* skip conflicted auto-apply cleanly */ }
      }
      proposals.push(saved);
    }
    return {
      paused: false,
      mined: report.totalFound,
      strategyReview: report.strategyReview,
      proposals,
      verifiedCount: proposals.filter(p => p.state === 'verified' || p.state === 'promoted').length,
      autoAppliedCount: proposals.filter(p => p.state === 'promoted' && p.rollback?.promotedBy === 'auto_tier0').length,
      canaryCount: proposals.filter(p => p.state === 'promoted' && p.rollback?.promotedBy === 'auto_tier1_canary').length,
      rejectedCount: proposals.filter(p => p.state === 'rejected').length,
    };
  }

  async autoOptimizeAll({ minIntervalMs = 15 * 60 * 1000, maxUsers = 10, windowDays = 14, maxProposals = 6 } = {}) {
    const now = this.coordinator.clock();
    if (minIntervalMs > 0 && now - this._lastAutoRunAt < minIntervalMs) {
      return { skipped: true, usersChecked: 0, autoApplied: 0, canariesStarted: 0 };
    }
    this._lastAutoRunAt = now;
    const since = now - windowDays * DAY_MS;
    const users = await this.coordinator.all(
      `SELECT DISTINCT e.user_id
       FROM learning_events e
       LEFT JOIN learning_settings s ON s.user_id = e.user_id
       WHERE e.occurred_at >= ? AND COALESCE(s.paused, 0) = 0
       LIMIT ?`,
      [since, Math.max(1, Math.min(50, Number(maxUsers) || 10))]
    );
    let autoApplied = 0;
    let canariesStarted = 0;
    for (const row of users) {
      const res = await this.runCycle(row.user_id, { windowDays, maxProposals, autoApply: true });
      if (!res.paused && skillForger) await processExperiences(this.coordinator, row.user_id, {
        generate: skillForger,
        onDraft: async result => this.submitProposal(row.user_id, await skillProposal(this.coordinator, row.user_id, result)),
      });
      autoApplied += res.autoAppliedCount || 0;
      canariesStarted += res.canaryCount || 0;
    }
    return { skipped: false, usersChecked: users.length, autoApplied, canariesStarted };
  }

  async verifyProposal(userId, proposalId, options = {}) {
    const proposal = await this.ownedProposal(proposalId, userId);
    if (proposal.state === 'promoted') throw learningError('already_promoted', 409);
    const spec = {
      findingId: proposal.finding_id,
      kind: proposal.kind,
      title: proposal.title,
      capability: proposal.capability,
      errorKind: proposal.error_kind,
      targetPath: proposal.target_path,
      diffSummary: proposal.diff_summary,
      patch: proposal.patch,
    };
    const { state, verification } = await this.evaluateCandidate(userId, spec, options);
    const now = this.coordinator.clock();
    return this.coordinator.transaction(async () => {
      await this.coordinator.run(
        `UPDATE learning_proposals SET state=?, verification_json=?, revision=revision+1, updated_at=? WHERE id=? AND user_id=?`,
        [state, JSON.stringify(verification), now, proposalId, userId]
      );
      return this.ownedProposal(proposalId, userId);
    });
  }

  async activatePolicyForProposal(userId, proposal, now) {
    const candidate = proposal.patch?.candidate;
    if (!candidate?.when?.capability || !candidate?.when?.error_kind || !candidate?.action?.type) {
      throw learningError('invalid_policy_candidate');
    }
    const trialId = randomUUID();
    const policyId = randomUUID();
    const candHash = hash(candidate);
    const baseline = await this.coordinator.cohort(userId, candidate.when.capability, now - 7 * DAY_MS, now);
    const findingId = proposal.finding_id || `proposal:${proposal.id}`;
    await this.coordinator.run(
      `INSERT INTO learning_trials(id,user_id,finding_id,candidate_json,candidate_hash,state,baseline_json,result_json,started_at,review_due_at,minimum_samples,approved_at)
       VALUES(?,?,?,?,?,'active',?,?,?,?,?,?)`,
      [trialId, userId, findingId, JSON.stringify(candidate), candHash, JSON.stringify(baseline), JSON.stringify(proposal.verification?.replay || {}), now, now + 7 * DAY_MS, 20, now]
    );
    await this.coordinator.run(
      `INSERT INTO learning_policies(id,user_id,trial_id,capability,error_kind,state,candidate_json,candidate_hash,activated_at)
       VALUES(?,?,?,?,?,'active',?,?,?)`,
      [policyId, userId, trialId, candidate.when.capability, candidate.when.error_kind, JSON.stringify(candidate), candHash, now]
    );
    if (proposal.finding_id) {
      await this.coordinator.run("UPDATE learning_findings SET state='active', revision=revision+1 WHERE id=? AND user_id=?", [proposal.finding_id, userId]);
    }
    return { trialId, policyId, findingId: proposal.finding_id || null };
  }

  async hasOverlappingPolicyTrial(userId, proposal) {
    const group = policyActionGroup(proposal.patch?.candidate);
    const existing = await this.coordinator.all(
      `SELECT id, candidate_json FROM learning_trials WHERE user_id=? AND state IN ('watching','active') AND json_extract(candidate_json,'$.when.capability')=?`,
      [userId, proposal.capability]
    );
    return existing.some(row => policyActionGroup(JSON.parse(row.candidate_json)) === group);
  }

  async promoteProposal(userId, proposalId, { revision, candidateHash, promotedBy = 'owner', applyFn = null, allowRepoWrite = this.allowRepoWrite, repoRoot = this.repoRoot } = {}) {
    this.coordinator.assertUser(userId);
    if (!Number.isSafeInteger(revision) || typeof candidateHash !== 'string' || !candidateHash) {
      throw learningError('invalid_promotion');
    }
    return this.coordinator.transaction(async () => {
      if ((await this.coordinator.get('SELECT paused FROM learning_settings WHERE user_id=?', [userId]))?.paused) {
        throw learningError('learning_paused', 409);
      }
      const proposal = await this.ownedProposal(proposalId, userId);
      if (proposal.revision !== revision) throw learningError('stale_proposal', 409);
      if (proposal.candidate_hash !== candidateHash) throw learningError('candidate_changed', 409);
      if (proposal.state !== 'verified') throw learningError('proposal_not_verified', 409);

      const now = this.coordinator.clock();
      const rollback = {
        kind: proposal.kind,
        promotedAt: now,
        promotedBy,
        autoApplied: promotedBy !== 'owner',
        autonomyTier: proposal.autonomyTier || classifyProposalTier(proposal),
        candidateHash,
        policyLink: null,
        applyReceipt: null,
      };
      if (proposal.kind === 'policy') {
        if (await this.hasOverlappingPolicyTrial(userId, proposal)) {
          throw learningError('overlapping_trial', 409);
        }
        rollback.policyLink = await this.activatePolicyForProposal(userId, proposal, now);
      }
      if (proposal.kind === 'skill_version') {
        if (promotedBy !== 'owner') throw learningError('review_required', 409);
        rollback.applyReceipt = await publishSkill(this.coordinator, userId, proposal);
      } else if (typeof applyFn === 'function') {
        rollback.applyReceipt = await applyFn(proposal);
      } else if (proposal.kind !== 'policy') {
        rollback.applyReceipt = await applyProposalChanges(this.coordinator, userId, proposal, { allowRepoWrite, repoRoot });
      }
      const nextVerification = proposal.verification ? { ...proposal.verification } : null;
      if (nextVerification?.canary) {
        nextVerification.canary = { ...nextVerification.canary, status: 'watching', startedAt: now };
      }
      await this.coordinator.run(
        `UPDATE learning_proposals SET state='promoted', rollback_json=?, verification_json=?, revision=revision+1, updated_at=?, promoted_at=? WHERE id=? AND user_id=?`,
        [JSON.stringify(rollback), nextVerification ? JSON.stringify(nextVerification) : proposal.verification_json, now, now, proposalId, userId]
      );
      await this.coordinator.recordTransition(userId, proposalId, 'verified', 'promoted', promotedBy === 'owner' ? 'owner_promoted_verified_proposal' : promotedBy);
      return this.ownedProposal(proposalId, userId);
    });
  }

  async revertProposal(userId, proposalId, { revision, revertFn = null, reason = 'owner_reverted_proposal' } = {}) {
    this.coordinator.assertUser(userId);
    if (!Number.isSafeInteger(revision)) throw learningError('invalid_revert');
    return this.coordinator.transaction(async () => {
      const proposal = await this.ownedProposal(proposalId, userId);
      if (proposal.revision !== revision || proposal.state !== 'promoted') throw learningError('stale_proposal', 409);
      const now = this.coordinator.clock();
      const link = proposal.rollback?.policyLink;
      if (link?.trialId) {
        await this.coordinator.run("UPDATE learning_policies SET state='reverted', version=version+1 WHERE trial_id=? AND user_id=?", [link.trialId, userId]);
        await this.coordinator.run("UPDATE learning_trials SET state='reverted', revision=revision+1, ended_at=? WHERE id=? AND user_id=?", [now, link.trialId, userId]);
        if (link.findingId) {
          await this.coordinator.run("UPDATE learning_findings SET state='reverted', revision=revision+1 WHERE id=? AND user_id=?", [link.findingId, userId]);
        }
        const remaining = await this.coordinator.get("SELECT COUNT(*) AS n FROM learning_policies WHERE trial_id=? AND user_id=? AND state='active'", [link.trialId, userId]);
        if (remaining.n) throw learningError('restore_not_verified', 500);
      }
      if (proposal.kind === 'skill_version') {
        await restoreSkill(this.coordinator, userId, proposal);
      } else if (typeof revertFn === 'function') {
        await revertFn(proposal, proposal.rollback);
      } else {
        await revertProposalChanges(this.coordinator, userId, proposal, proposal.rollback);
      }
      const nextRollback = {
        ...(proposal.rollback || {}),
        revertedAt: now,
        revertedBy: reason === 'owner_reverted_proposal' ? 'user' : 'canary',
        revertReason: reason,
      };
      await this.coordinator.run(
        `UPDATE learning_proposals SET state='reverted', rollback_json=?, revision=revision+1, updated_at=?, reverted_at=? WHERE id=? AND user_id=?`,
        [JSON.stringify(nextRollback), now, now, proposalId, userId]
      );
      await this.coordinator.recordTransition(userId, proposalId, 'promoted', 'reverted', reason);
      return { state: 'reverted', restored: true };
    });
  }

  async evaluateLlmCanary(userId, proposal, now, { llmMinSamples = 10, llmMaxSamples = 25 } = {}) {
    const canary = proposal.verification?.canary;
    if (!canary || !['watching', 'confirmed'].includes(canary.status)) return { action: 'none' };
    const sinceIso = new Date(proposal.promoted_at || canary.startedAt || now).toISOString();
    const minN = Math.max(1, Number(llmMinSamples) || canary.minimumSamples || 10);
    const maxN = Math.max(minN, Number(llmMaxSamples) || canary.maxSamples || 25);
    const evaluate = observed => decideLlmCanaryOutcome(canary.baseline || {}, observed, { minN, maxN });
    const sample = async cleanOnly => {
      const row = await this.queryLlmWindowStats(userId, canary.origin || 'orchestrator',
        canary.model || null, sinceIso, { proposalId: proposal.id, cleanOnly });
      if (!row) return null;
      const calls = Number(row.calls) || 0;
      const errors = Number(row.errors) || 0;
      return {
        runs: Number(row.runs) || 0,
        flagged: Number(row.flagged) || 0,
        corrected: Number(row.corrected) || 0,
        calls, errors,
        errorRate: calls ? errors / calls : 0,
        avgTokens: Math.round(Number(row.avg_tokens) || 0),
        avgDurationMs: Math.round(Number(row.avg_ms) || 0),
        avgCostUsd: Number((Number(row.avg_cost) || 0).toFixed(6)),
      };
    };
    let observed = await sample(false);
    if (!observed) return { action: 'none' };
    let verdict = evaluate(observed);
    // Unattributed feedback cannot establish a gain or erase a measured regression.
    if (observed.corrected && verdict.decision === 'confirm') {
      const clean = await sample(true);
      if (!clean) return { action: 'none' };
      observed = { ...clean, excludedCorrections: observed.corrected };
      verdict = evaluate(observed);
    }
    if (canary.status === 'confirmed' && verdict.decision === 'confirm') return { action: 'none' };
    if (verdict.decision === 'revert') {
      await this.revertProposal(userId, proposal.id, { revision: proposal.revision, reason: verdict.reason });
      return { action: 'reverted' };
    }
    if (verdict.decision === 'confirm') {
      const nextVerification = {
        ...proposal.verification,
        verdict: 'verified_improvement',
        canary: { ...canary, status: 'confirmed', observed, measured: { ...verdict.measured, confirmedAt: now } },
      };
      await this.coordinator.run(`UPDATE learning_proposals SET verification_json=?, updated_at=? WHERE id=? AND user_id=? AND revision=? AND state='promoted'`, [JSON.stringify(nextVerification), now, proposal.id, userId, proposal.revision]);
      return { action: 'confirmed' };
    }
    if (observed.calls > 0 || canary.status === 'confirmed') {
      const nextVerification = { ...proposal.verification, verdict: 'watching',
        canary: { ...canary, status: 'watching', measured: null, observed } };
      await this.coordinator.run(`UPDATE learning_proposals SET verification_json=?, updated_at=? WHERE id=? AND user_id=? AND revision=? AND state='promoted'`, [JSON.stringify(nextVerification), now, proposal.id, userId, proposal.revision]);
    }
    return { action: 'watching' };
  }

  async reviewSkill(userId, proposal, minimumSamples) {
    const previous = proposal.rollback?.applyReceipt?.instructions;
    const prior = previous && 'skill:' + hash([proposal.patch.skillId, skillIdentity({ instructions: previous }).content_hash]);
    const start = proposal.promoted_at;
    const sample = (capability, from, to) => this.coordinator.get(`SELECT COUNT(*) AS eligible,
      COUNT(DISTINCT w.id) AS independent_runs, 0 AS unknown,
      COALESCE(SUM(w.state='failed' OR EXISTS (SELECT 1 FROM learning_events r WHERE r.work_id=w.id
        AND r.type='review' AND r.capability='correction')),0) AS failed
      FROM learning_events e JOIN learning_work w ON w.user_id=e.user_id AND w.id=e.work_id
      WHERE e.user_id=? AND e.capability=? AND e.type='exposure' AND e.occurred_at>=? AND e.occurred_at<?
        AND w.state IN ('failed','completed')`, [userId, capability, from, to]);
    const now = this.coordinator.clock();
    const baseline = prior && prior !== proposal.capability ? await sample(prior, start - 30 * DAY_MS, start)
      : { eligible: 0, failed: 0, independent_runs: 0, unknown: 0 };
    const current = await sample(proposal.capability, Math.max(start, now - 30 * DAY_MS), now);
    const result = scoreTrial(baseline, current, minimumSamples);
    if (result.verdict === 'regressed') {
      await this.revertProposal(userId, proposal.id, { revision: proposal.revision, reason: 'measured_regression' });
      return 'reverted';
    }
    if (JSON.stringify(result) !== JSON.stringify(proposal.verification.outcomes)) {
      await this.coordinator.run("UPDATE learning_proposals SET verification_json=? WHERE id=? AND user_id=? AND state='promoted' AND revision=?",
        [JSON.stringify({ ...proposal.verification, outcomes: result }), proposal.id, userId, proposal.revision]);
    }
    return result.verdict;
  }

  async canaryCheckUser(userId, { minimumSamples = 20, llmMinSamples = 10, llmMaxSamples = 25 } = {}) {
    this.coordinator.assertUser(userId);
    const promoted = await this.listProposals(userId, { state: 'promoted', limit: 50 });
    const reverted = [];
    const confirmed = [];
    const now = this.coordinator.clock();
    for (const proposal of promoted) {
      if (proposal.kind === 'skill_version') {
        const result = await this.reviewSkill(userId, proposal, minimumSamples);
        if (result === 'reverted') reverted.push(proposal.id);
        if (result === 'supported') confirmed.push(proposal.id);
        continue;
      }
      if (proposal.kind === 'prompt_patch' && proposal.verification?.canary) {
        const res = await this.evaluateLlmCanary(userId, proposal, now, { llmMinSamples, llmMaxSamples });
        if (res.action === 'reverted') reverted.push(proposal.id);
        if (res.action === 'confirmed') confirmed.push(proposal.id);
        continue;
      }
      const since = Math.max(proposal.promoted_at || now, now - 7 * DAY_MS);
      const trialId = proposal.rollback?.policyLink?.trialId || null;
      const observed = await this.coordinator.cohort(userId, proposal.capability, since, now, trialId);
      const baseMetrics = proposal.verification?.replay?.metrics;
      const baseline = baseMetrics
        ? { eligible: Math.max(minimumSamples, baseMetrics.cases || 0), failed: baseMetrics.failedBefore || 0, unknown: 0, independent_runs: Math.max(2, baseMetrics.cases || 0), avg_duration_ms: baseMetrics.p50BeforeMs || null }
        : await this.coordinator.cohort(userId, proposal.capability, (proposal.promoted_at || now) - 7 * DAY_MS, proposal.promoted_at || now);
      const scored = scoreTrial(baseline, observed, minimumSamples);
      const latencyRegressed = Boolean(
        observed.eligible >= minimumSamples
        && baseline.avg_duration_ms > 0
        && observed.avg_duration_ms > baseline.avg_duration_ms * 1.25
        && proposal.patch?.candidate?.action?.type === 'cache_read_only'
      );
      if (scored.verdict === 'regressed' || latencyRegressed) {
        await this.revertProposal(userId, proposal.id, { revision: proposal.revision, reason: 'measured_regression' });
        reverted.push(proposal.id);
      }
    }
    return { checked: promoted.length, reverted, confirmed };
  }

  async canaryCheckAll(limit = 50) {
    const users = await this.coordinator.all("SELECT DISTINCT user_id FROM learning_proposals WHERE state='promoted' LIMIT ?", [limit]);
    let checked = 0;
    const reverted = [];
    const confirmed = [];
    for (const row of users) {
      let res;
      try { res = await this.canaryCheckUser(row.user_id); }
      catch (error) {
        console.warn('[Learning] Review interrupted:', error.code || error.message);
        continue;
      }
      checked += res.checked;
      reverted.push(...res.reverted);
      confirmed.push(...res.confirmed);
    }
    return { checked, reverted, confirmed };
  }

  /**
   * Computes a user-scoped reliability, latency, and cost impact report across
   * verified/promoted proposals (real replay & confirmed live canaries only).
   */
  async getImpactReport(userId, { windowDays = 90 } = {}) {
    this.coordinator.assertUser(userId);
    const days = Math.max(1, Math.min(365, Number(windowDays) || 90));
    const since = this.coordinator.clock() - days * DAY_MS;

    const [proposals, runtimeAgg, llmHotspots] = await Promise.all([
      this.coordinator.all('SELECT * FROM learning_proposals WHERE user_id=? AND updated_at>=? ORDER BY updated_at DESC LIMIT 201', [userId, since]),
      this.coordinator.get(
        `SELECT COUNT(*) AS total_events,
                COALESCE(SUM(CAST(json_extract(payload_json,'$.recovered') AS INTEGER)), 0) AS recovered_retries,
                COALESCE(SUM(CAST(json_extract(payload_json,'$.cacheHit') AS INTEGER)), 0) AS cache_hits,
                COALESCE(SUM(CAST(json_extract(payload_json,'$.tokens') AS INTEGER)), 0) AS event_tokens,
                COALESCE(SUM(CAST(json_extract(payload_json,'$.costMicros') AS INTEGER)), 0) AS event_cost_micros
         FROM learning_events
         WHERE user_id=? AND type='tool_outcome' AND occurred_at>=?`,
        [userId, since]
      ),
      extractLlmCostHotspots(this.coordinator, userId, { windowDays: days, limit: 15 }),
    ]);

    const summary = aggregateProposalImpact(proposals.slice(0, 200).map(parseProposal));
    summary.proposals.truncated = proposals.length > 200;
    const llmTotalUsd = Number(llmHotspots.reduce((s, h) => s + h.costUsd, 0).toFixed(4));
    const llmTotalTokens = llmHotspots.reduce((s, h) => s + h.totalTokens, 0);

    return {
      windowDays: days,
      generatedAt: this.coordinator.clock(),
      proposals: summary.proposals,
      verifiedGains: summary.verifiedGains,
      replayGains: summary.replayGains,
      outcomes: await outcomeSummary(this.coordinator, userId, since),
      liveRuntime: {
        totalEvents: Number(runtimeAgg?.total_events) || 0,
        recoveredRetries: Number(runtimeAgg?.recovered_retries) || 0,
        cacheHits: Number(runtimeAgg?.cache_hits) || 0,
      },
      llmBaseline: {
        hotspots: llmHotspots.length,
        totalTokens: llmTotalTokens,
        totalCostUsd: llmTotalUsd,
      },
    };
  }
}

// Skill drafting lives in evolution, a layer above this one, so the host
// registers it at startup. Until then the scheduled cycle leaves the queue alone.
let skillForger = null;
export function setSkillForger(forger) {
  skillForger = typeof forger === 'function' ? forger : null;
}

let singleton;
export async function getSelfImprovementEngine() {
  if (!singleton) {
    singleton = (async () => new SelfImprovementEngine(await getLearningCoordinator()))();
  }
  return singleton;
}
