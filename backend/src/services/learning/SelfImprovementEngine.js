import { randomUUID } from 'node:crypto';
import { getLearningCoordinator } from './LearningCoordinator.js';
import { hash, learningError, scoreTrial } from './learningContract.js';
import { OpportunityMiner } from './OpportunityMiner.js';
import {
  buildReplaySuiteFromHistory,
  createPolicyReplayExecutor,
  defaultBaselineExecutor,
  runCausalReplay,
} from './TraceReplayHarness.js';

export const PROPOSAL_KINDS = Object.freeze(['policy', 'code_patch', 'workflow_patch', 'prompt_patch', 'regression_test']);
const DAY_MS = 86400000;

function parseProposal(row) {
  if (!row) return null;
  return {
    ...row,
    patch: row.patch_json ? JSON.parse(row.patch_json) : null,
    verification: row.verification_json ? JSON.parse(row.verification_json) : null,
    rollback: row.rollback_json ? JSON.parse(row.rollback_json) : null,
  };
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

function canonicalProposalHash(spec) {
  return hash({
    kind: spec.kind,
    capability: spec.capability,
    errorKind: spec.errorKind || null,
    targetPath: spec.targetPath || null,
    patch: spec.patch,
  });
}

function deriveProposalState(replayReport, externalCheck) {
  if (externalCheck && !externalCheck.passed) return 'rejected';
  if (!replayReport) return 'draft';
  if (replayReport.verdict === 'verified_improvement') return 'verified';
  if (replayReport.verdict === 'regressed' || replayReport.verdict === 'goodhart_blocked') return 'rejected';
  return 'draft';
}

function synthesizeOpportunityProposal(opp) {
  if (opp.category === 'auto_policy' && opp.candidate) {
    const action = opp.candidate.action;
    const isBackoff = action.type === 'retry_read_only_backoff';
    return {
      findingId: opp.findingId,
      kind: 'policy',
      title: isBackoff
        ? `Add ${action.backoff_ms}ms backoff retry for ${opp.capability} (${opp.errorKind})`
        : `Add single read-only retry for ${opp.capability} (${opp.errorKind})`,
      capability: opp.capability,
      errorKind: opp.errorKind,
      targetPath: 'backend/src/services/learning/learningRuntime.js',
      diffSummary: `Activate bounded read-only retry policy (${action.type}) when ${opp.capability} hits ${opp.errorKind}.`,
      patch: { candidate: opp.candidate, opportunityId: opp.id },
    };
  }
  if (opp.category === 'reliability_hotspot') {
    return {
      findingId: opp.findingId,
      kind: 'regression_test',
      title: `Capture regression suite and patch target for ${opp.capability} (${opp.errorKind})`,
      capability: opp.capability,
      errorKind: opp.errorKind,
      targetPath: `tests/regression/${opp.capability.replace(/[^a-zA-Z0-9_-]/g, '_')}.spec.js`,
      diffSummary: `Convert ${opp.evidence.occurrences} recurring ${opp.errorKind} failures across ${opp.evidence.independentRuns} runs into a deterministic replay regression suite.`,
      patch: { opportunityId: opp.id, evidence: opp.evidence, recommendedAction: opp.recommendedAction },
    };
  }
  if (opp.category === 'latency_hotspot' || opp.category === 'cost_hotspot') {
    const metric = opp.category === 'latency_hotspot'
      ? `p95 ${opp.evidence.p95DurationMs}ms across ${opp.evidence.calls} calls`
      : `${opp.evidence.totalTokens} tokens across ${opp.evidence.calls} calls`;
    return {
      findingId: null,
      kind: 'code_patch',
      title: `Optimize ${opp.capability} (${opp.category === 'latency_hotspot' ? 'latency' : 'cost'} hotspot)`,
      capability: opp.capability,
      errorKind: null,
      targetPath: `backend/src/services/${opp.capability.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
      diffSummary: `Target ${opp.capability} optimization (${metric}) gated on deterministic replay and golden quality contracts.`,
      patch: { opportunityId: opp.id, evidence: opp.evidence, recommendedAction: opp.recommendedAction },
    };
  }
  return null;
}

/**
 * Orchestrates the formally gated self-improvement loop: mine hotspots,
 * verify candidates via causal trace replay and anti-Goodhart quality gates,
 * promote only hash-bound owner-approved changes, and auto-revert regressions.
 */
export class SelfImprovementEngine {
  constructor(coordinator, { miner = null } = {}) {
    this.coordinator = coordinator;
    this.miner = miner || new OpportunityMiner(coordinator);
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

  async evaluateCandidate(userId, spec, { suite, baselineExecutor, candidateExecutor, verifier, thresholds } = {}) {
    let replayReport = null;
    if (suite && candidateExecutor) {
      replayReport = await runCausalReplay({
        suite,
        baselineExecutor: baselineExecutor || defaultBaselineExecutor,
        candidateExecutor,
        thresholds,
      });
    } else if (spec.kind === 'policy' && spec.patch?.candidate) {
      const historySuite = suite || await buildReplaySuiteFromHistory(this.coordinator, userId, {
        capability: spec.capability,
        errorKind: spec.errorKind,
      });
      if (historySuite.cases.length > 0) {
        replayReport = await runCausalReplay({
          suite: historySuite,
          baselineExecutor: baselineExecutor || defaultBaselineExecutor,
          candidateExecutor: candidateExecutor || createPolicyReplayExecutor(spec.patch.candidate),
          thresholds,
        });
      }
    }
    const externalCheck = typeof verifier === 'function' ? await verifier(spec) : null;
    const state = deriveProposalState(replayReport, externalCheck);
    const verification = {
      verifiedAt: this.coordinator.clock(),
      verdict: externalCheck && !externalCheck.passed ? 'verifier_failed' : (replayReport?.verdict || 'unverified'),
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
        if (existing.state === 'promoted') return parseProposal(existing);
        await this.coordinator.run(
          `UPDATE learning_proposals SET title=?, diff_summary=?, state=?, verification_json=?, revision=revision+1, updated_at=? WHERE id=? AND user_id=?`,
          [spec.title, spec.diffSummary, state, JSON.stringify(verification), now, existing.id, userId]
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

  async runCycle(userId, { windowDays = 14, maxProposals = 5, suiteBuilder = null, candidateExecutorFactory = null, verifier = null, thresholds = {} } = {}) {
    this.coordinator.assertUser(userId);
    const settings = await this.coordinator.get('SELECT paused FROM learning_settings WHERE user_id=?', [userId]);
    if (settings?.paused) return { paused: true, mined: 0, proposals: [], verifiedCount: 0, rejectedCount: 0 };

    const report = await this.miner.mine(userId, { windowDays, limit: Math.max(1, Math.min(25, Number(maxProposals) || 5)) * 2 });
    const proposals = [];
    for (const opp of report.opportunities) {
      if (proposals.length >= maxProposals) break;
      const spec = synthesizeOpportunityProposal(opp);
      if (!spec) continue;
      const suite = typeof suiteBuilder === 'function' ? await suiteBuilder(opp, spec) : null;
      const candidateExecutor = typeof candidateExecutorFactory === 'function' ? candidateExecutorFactory(opp, spec) : null;
      const saved = await this.submitProposal(userId, spec, { suite, candidateExecutor, verifier, thresholds });
      proposals.push(saved);
    }
    return {
      paused: false,
      mined: report.totalFound,
      proposals,
      verifiedCount: proposals.filter(p => p.state === 'verified').length,
      rejectedCount: proposals.filter(p => p.state === 'rejected').length,
    };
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
    return this.coordinator.transaction(async () => {
      await this.coordinator.run(
        'UPDATE learning_proposals SET state=?, verification_json=?, revision=revision+1, updated_at=? WHERE id=? AND user_id=?',
        [state, JSON.stringify(verification), this.coordinator.clock(), proposalId, userId]
      );
      return this.ownedProposal(proposalId, userId);
    });
  }

  async activatePolicyForProposal(userId, proposal, now) {
    const candidate = proposal.patch?.candidate;
    if (!candidate) return null;
    const trialId = randomUUID();
    const policyId = randomUUID();
    const findingId = proposal.finding_id || `proposal:${proposal.id}`;
    const baseline = await this.coordinator.cohort(userId, proposal.capability, now - 7 * DAY_MS, now);
    baseline.window_start = now - 7 * DAY_MS;
    baseline.window_end = now;
    const candHash = hash(candidate);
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

  async promoteProposal(userId, proposalId, { revision, candidateHash, applyFn = null } = {}) {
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
      if (proposal.state !== 'verified' || proposal.verification?.verdict !== 'verified_improvement') {
        throw learningError('proposal_not_verified', 409);
      }
      const now = this.coordinator.clock();
      const rollback = { promotedAt: now };
      if (proposal.kind === 'policy') {
        if (await this.coordinator.get(`SELECT id FROM learning_trials WHERE user_id=? AND state IN ('watching','active') AND json_extract(candidate_json,'$.when.capability')=?`, [userId, proposal.capability])) {
          throw learningError('overlapping_trial', 409);
        }
        rollback.policyLink = await this.activatePolicyForProposal(userId, proposal, now);
      }
      if (typeof applyFn === 'function') {
        rollback.applyReceipt = await applyFn(proposal);
      }
      await this.coordinator.run(
        `UPDATE learning_proposals SET state='promoted', rollback_json=?, revision=revision+1, updated_at=?, promoted_at=? WHERE id=? AND user_id=?`,
        [JSON.stringify(rollback), now, now, proposalId, userId]
      );
      await this.coordinator.recordTransition(userId, proposalId, 'verified', 'promoted', 'owner_promoted_verified_proposal');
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
      if (typeof revertFn === 'function') {
        await revertFn(proposal, proposal.rollback);
      }
      await this.coordinator.run(
        `UPDATE learning_proposals SET state='reverted', revision=revision+1, updated_at=?, reverted_at=? WHERE id=? AND user_id=?`,
        [now, now, proposalId, userId]
      );
      await this.coordinator.recordTransition(userId, proposalId, 'promoted', 'reverted', reason);
      return { state: 'reverted', restored: true };
    });
  }

  async canaryCheckUser(userId, { minimumSamples = 20 } = {}) {
    this.coordinator.assertUser(userId);
    const promoted = await this.listProposals(userId, { state: 'promoted', limit: 50 });
    const reverted = [];
    const now = this.coordinator.clock();
    for (const proposal of promoted) {
      const since = Math.max(proposal.promoted_at || now, now - 7 * DAY_MS);
      const trialId = proposal.rollback?.policyLink?.trialId || null;
      const observed = await this.coordinator.cohort(userId, proposal.capability, since, now, trialId);
      const baseMetrics = proposal.verification?.replay?.metrics;
      const baseline = baseMetrics
        ? { eligible: Math.max(minimumSamples, baseMetrics.cases || 0), failed: baseMetrics.failedBefore || 0, unknown: 0, independent_runs: Math.max(2, baseMetrics.cases || 0) }
        : await this.coordinator.cohort(userId, proposal.capability, (proposal.promoted_at || now) - 7 * DAY_MS, proposal.promoted_at || now);
      const scored = scoreTrial(baseline, observed, minimumSamples);
      if (scored.verdict === 'regressed') {
        await this.revertProposal(userId, proposal.id, { revision: proposal.revision, reason: 'measured_regression' });
        reverted.push(proposal.id);
      }
    }
    return { checked: promoted.length, reverted };
  }

  async canaryCheckAll(limit = 50) {
    const users = await this.coordinator.all("SELECT DISTINCT user_id FROM learning_proposals WHERE state='promoted' LIMIT ?", [limit]);
    let checked = 0;
    const reverted = [];
    for (const row of users) {
      const res = await this.canaryCheckUser(row.user_id);
      checked += res.checked;
      reverted.push(...res.reverted);
    }
    return { checked, reverted };
  }
}

let singleton;
export async function getSelfImprovementEngine() {
  if (!singleton) {
    singleton = (async () => new SelfImprovementEngine(await getLearningCoordinator()))();
  }
  return singleton;
}
