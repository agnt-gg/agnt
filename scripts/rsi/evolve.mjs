#!/usr/bin/env node
/**
 * Tier 4 (Item 12) — Closed-Loop Autonomous RSI Reactor (`scripts/rsi/evolve.mjs`).
 *
 * Orchestrates the complete unattended self-improvement cycle end-to-end:
 *   1. Single-instance lockfile + resource circuit breakers
 *   2. Read-only live telemetry ore mining + regression fixture synthesis
 *   3. MAP-Elites lineage selection + plateau escalation (1 candidate or 3-way tournament)
 *   4. TCB SHA-256 snapshot + External Sealed Vault integrity verification
 *   5. Isolated worktree creation + frontier proposer (claude / codex)
 *   6. TCB Diff-Firewall + architecture contract + impacted unit tests
 *   7. 3-Kernel Formal Gate (Z3 5.0.0 + cvc5 1.3.4 + Lean 4.32.2 + planted controls)
 *   8. Interleaved Paired Dev Arena
 *   9. Cross-Family Executable Blind Adversary (claude <-> codex)
 *  10. Interleaved Paired External Sealed Vault Holdout Arena
 *  11. CertForge zero-uncertified-obligations verdict -> SHA-256 Proof Chain receipt
 *  12. Clean up losers into graveyard.jsonl; preserve/land verified winner via Mode A/B
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { mineProductionOre } from './mine-ore.mjs';
import { syncOreToFixtures, promoteSolvedFixture } from './lib/oreToFixture.mjs';
import { planNextCycle, recordLineageNode } from './lib/lineage.mjs';
import { snapshotTcb } from './lib/tcbGuard.mjs';
import { verifyVaultIntegrity, loadSealedSuite, getVaultRoot, assertVaultOutsideRepo } from './lib/vault.mjs';
import { runFormalGate } from './lib/formalGate.mjs';
import { runPairedArena } from './e2e-arena.mjs';
import {
  createCandidateWorktree,
  removeCandidateWorktree,
  buildProposerPrompt,
  runFrontierProposer,
  runPreArenaGates,
} from './lib/proposer.mjs';
import { runCrossFamilyBlindAdversary, selectCrossFamilyAdversary } from './lib/llmAdversary.mjs';
import { appendProofReceipt, loadProofChain, sha256File, sha256Hex } from './lib/proofChain.mjs';
import { recordDeadEnd, DEFAULT_GRAVEYARD_PATH } from './lib/graveyard.mjs';
import { loadRsiConfig, landVerifiedCandidate } from './lib/landing.mjs';

const REPO_ROOT = process.cwd();
const CHAIN_PATH = path.resolve(REPO_ROOT, 'scripts/rsi/artifacts/proof-chain.json');
const DEV_SUITE_PATH = path.resolve(REPO_ROOT, 'scripts/rsi/suites/e2e-dev-suite.json');
const LOCK_PATH = path.join(getVaultRoot(), 'evolve.lock');

function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid)) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function acquireLock() {
  fs.mkdirSync(path.dirname(LOCK_PATH), { recursive: true });
  if (fs.existsSync(LOCK_PATH)) {
    try {
      const existing = JSON.parse(fs.readFileSync(LOCK_PATH, 'utf8'));
      if (isPidAlive(existing.pid) && (Date.now() - existing.startedAtMs) < 3 * 60 * 60 * 1000) {
        throw new Error(`Another evolve.mjs cycle is already running (pid=${existing.pid})`);
      }
    } catch (err) {
      if (err.message.includes('already running')) throw err;
    }
  }
  fs.writeFileSync(LOCK_PATH, JSON.stringify({ pid: process.pid, startedAtMs: Date.now() }) + '\n', 'utf8');
}

function releaseLock() {
  try {
    if (fs.existsSync(LOCK_PATH)) {
      const cur = JSON.parse(fs.readFileSync(LOCK_PATH, 'utf8'));
      if (cur.pid === process.pid) fs.unlinkSync(LOCK_PATH);
    }
  } catch { /* ignore */ }
}

function gitHeadShort(cwd) {
  return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
}

/**
 * Execute one complete autonomous RSI evolution cycle.
 */
export async function runAutonomousCycle(options = {}) {
  const startedAt = Date.now();
  const cfg = loadRsiConfig();
  if (cfg.paused && !options.force) {
    return { status: 'paused', message: 'RSI autonomous cycles are paused in rsi-config.json' };
  }

  const arenaMode = options.arenaMode || 'deterministic';
  const proposerRunner = options.proposerRunner || cfg.proposerRunner || 'claude';
  const adversaryRunner = selectCrossFamilyAdversary(proposerRunner);
  const landingMode = options.landingMode || cfg.landingMode || 'supervised';
  const maxWallMs = options.maxWallMs || cfg.maxWallMs || 20 * 60 * 1000;
  const maxCandidates = options.maxCandidates || cfg.maxCandidatesPerCycle || 3;
  const targetHint = options.targetHint || null;
  const incumbentRepo = path.resolve(options.incumbentRepo || REPO_ROOT);
  const dryRun = Boolean(options.dryRun);

  acquireLock();
  const createdWorktrees = [];
  const cleanupAllLosers = (keepWtDir = null) => {
    for (const wt of createdWorktrees) {
      if (keepWtDir && path.resolve(wt.wtDir) === path.resolve(keepWtDir)) continue;
      removeCandidateWorktree({ repoRoot: REPO_ROOT, wtDir: wt.wtDir, branch: wt.branch });
    }
  };

  const onSignal = () => {
    cleanupAllLosers(null);
    releaseLock();
    process.exit(130);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    // 1. Verify External Sealed Vault & Snapshot TCB BEFORE anything runs
    assertVaultOutsideRepo(REPO_ROOT);
    const vaultCheck = verifyVaultIntegrity(REPO_ROOT);
    if (!vaultCheck.valid) {
      throw new Error(`External Sealed Vault integrity failed: ${vaultCheck.errors.join('; ')}`);
    }
    const tcbSnapshot = snapshotTcb(REPO_ROOT);

    // 2. Mine live production ore read-only & sync regression fixtures
    const dossier = await mineProductionOre({ repoRoot: REPO_ROOT });
    const fixtureSync = syncOreToFixtures(dossier);
    const chosenCluster = options.clusterOverride
      || dossier.clusters.find(c => !options.lever || c.lever === options.lever)
      || dossier.clusters[0]
      || {
        id: 'ore-default-shell',
        lever: options.lever || 'windows_shell',
        tool: 'execute_shell_command',
        signature: 'Windows shell reliability hardening',
        frequency: 1,
        implicatedFiles: ['backend/src/services/orchestrator/tools/shellPreflight.js'],
      };

    // 3. Plan lineage / plateau escalation
    const plan = planNextCycle({ lever: chosenCluster.lever, clusterId: chosenCluster.id });
    const strategies = (options.singleCandidate ? [plan.strategies[0]] : plan.strategies).slice(0, maxCandidates);

    const devSuite = JSON.parse(fs.readFileSync(DEV_SUITE_PATH, 'utf8'));
    const devSuiteSha = sha256File(DEV_SUITE_PATH);
    const sealedLoaded = await loadSealedSuite('e2e-holdout-suite.json', REPO_ROOT);
    const holdoutSuite = sealedLoaded.data;
    const holdoutSha = sealedLoaded.sha256;

    const candidatesEvaluated = [];
    let bestWinner = null;

    for (let idx = 0; idx < strategies.length; idx++) {
      if (Date.now() - startedAt > maxWallMs) break;
      const strategy = strategies[idx];
      const runStamp = `${Date.now().toString(36)}-${idx}`;
      const slug = `${chosenCluster.lever.replace(/_/g, '-')}-${strategy.id.replace(/_/g, '-')}-${runStamp}`;

      const wt = options.candidateWorktreeOverride
        ? { wtDir: path.resolve(options.candidateWorktreeOverride), branch: `rsi/${slug}`, slug, external: true }
        : createCandidateWorktree({ repoRoot: REPO_ROOT, slug, baseRef: 'HEAD' });
      if (!wt.external) createdWorktrees.push(wt);

      let proposerResult = { runner: proposerRunner, ok: true, wallMs: 0, skipped: false };
      if (typeof options.customMutator === 'function') {
        await options.customMutator(wt.wtDir, { cluster: chosenCluster, strategy });
      } else if (!options.candidateWorktreeOverride) {
        const prompt = buildProposerPrompt({
          cluster: chosenCluster,
          strategy,
          deadEndMotifs: plan.recentDeadEndMotifs,
          targetHint,
        });
        proposerResult = runFrontierProposer({
          wtDir: wt.wtDir,
          runner: proposerRunner,
          prompt,
          timeoutMs: Math.min(240000, Math.max(60000, maxWallMs - (Date.now() - startedAt))),
        });
      }

      // Stage A: TCB Firewall + Architecture Contract + Impacted Unit Tests
      const preGates = runPreArenaGates({ wtDir: wt.wtDir, baseRef: 'HEAD', tcbSnapshot });
      if (!preGates.passed) {
        const reason = preGates.tcbAudit.passed
          ? `pre_arena_tests_failed(exit=${preGates.vitestExit})`
          : `tcb_firewall_blocked:${preGates.tcbAudit.violations.map(v => v.code).join(',')}`;
        recordDeadEnd({
          wedge: chosenCluster.lever,
          target: slug,
          hypothesis: `${chosenCluster.id}:${strategy.id}:${slug}`,
          minimalObstruction: reason,
          failingCaseIds: preGates.tcbAudit.violations.map(v => v.code),
        }, DEFAULT_GRAVEYARD_PATH);
        recordLineageNode({
          lever: chosenCluster.lever,
          parentId: plan.parentNodeId,
          slug,
          strategy: strategy.id,
          clusterId: chosenCluster.id,
          hypothesis: reason,
          verdict: 'REJECTED',
          reason,
        });
        candidatesEvaluated.push({ slug, strategy: strategy.id, verdict: 'REJECTED', stage: preGates.stage, reason, tcbViolations: preGates.tcbAudit.violations });
        continue;
      }

      // Stage B: 3-Kernel Formal Gate (Z3 5.0.0 + cvc5 1.3.4 + Lean 4.32.2)
      const formal = runFormalGate(wt.wtDir);

      // Stage C: Paired Dev E2E Arena
      const devArena = options.customEvaluator
        ? await options.customEvaluator({ split: 'dev', incumbentRepo, candidateRepo: wt.wtDir })
        : await runPairedArena({
          incumbentRepo,
          candidateRepo: wt.wtDir,
          suite: devSuite,
          suiteName: 'dev',
          mode: arenaMode,
          provider: options.provider || null,
          model: options.model || null,
          maxTasks: options.maxTasks || null,
          lowMem: true,
        });

      // Stage D: Cross-Family Executable Blind Adversary
      const adversary = await runCrossFamilyBlindAdversary({
        incumbentRepo,
        candidateRepo: wt.wtDir,
        baseRef: 'HEAD',
        proposerRunner,
        wedge: chosenCluster.lever,
        slug,
        customAttackScript: options.customAttackScript || null,
      });

      // Stage E: Paired External Sealed Vault Holdout E2E Arena
      const holdoutArena = options.customEvaluator
        ? await options.customEvaluator({ split: 'holdout', incumbentRepo, candidateRepo: wt.wtDir })
        : await runPairedArena({
          incumbentRepo,
          candidateRepo: wt.wtDir,
          suite: holdoutSuite,
          suiteName: 'holdout',
          mode: arenaMode,
          provider: options.provider || null,
          model: options.model || null,
          maxTasks: options.maxTasks || null,
          lowMem: true,
        });

      const obligations = [
        { id: 'OBL-TCB-FIREWALL', loadBearing: true, passed: preGates.tcbAudit.passed, evidenceSha256: preGates.tcbAudit.evidenceSha256 },
        { id: 'OBL-UNIT-AND-ARCH', loadBearing: true, passed: preGates.testsPassed, evidenceSha256: preGates.evidenceSha256 },
        { id: 'OBL-FORMAL-3KERNEL', loadBearing: true, passed: formal.passed, evidenceSha256: formal.evidenceSha256 },
        { id: 'OBL-DEV-PAIRED-STATS', loadBearing: true, passed: Boolean(devArena.stats?.keep), evidenceSha256: devArena.evidenceSha256 },
        { id: 'OBL-BLIND-ADVERSARY', loadBearing: true, passed: Boolean(adversary.survived && adversary.crossFamilyVerified), evidenceSha256: adversary.evidenceSha256 },
        { id: 'OBL-SEALED-HOLDOUT', loadBearing: true, passed: Boolean(holdoutArena.stats?.keep), evidenceSha256: holdoutArena.evidenceSha256 },
      ];

      const allPassed = obligations.every(o => o.passed);
      const verdict = allPassed ? 'KEPT' : 'REJECTED';
      const failedObls = obligations.filter(o => !o.passed).map(o => o.id);
      const holdoutDelta = holdoutArena.stats?.primary?.meanDelta || 0;

      const evalRecord = {
        slug,
        wt,
        strategy: strategy.id,
        verdict,
        failedObls,
        holdoutDelta,
        proposerResult,
        preGates,
        formal,
        devArena,
        adversary,
        holdoutArena,
        obligations,
      };
      candidatesEvaluated.push(evalRecord);

      if (verdict === 'KEPT') {
        if (!bestWinner || holdoutDelta > bestWinner.holdoutDelta) {
          bestWinner = evalRecord;
        }
      } else {
        const reason = `obligations_failed:${failedObls.join(',')}`;
        recordDeadEnd({
          wedge: chosenCluster.lever,
          target: slug,
          hypothesis: `${chosenCluster.id}:${strategy.id}:${slug}`,
          minimalObstruction: reason,
          failingCaseIds: failedObls,
        }, DEFAULT_GRAVEYARD_PATH);
        recordLineageNode({
          lever: chosenCluster.lever,
          parentId: plan.parentNodeId,
          slug,
          strategy: strategy.id,
          clusterId: chosenCluster.id,
          hypothesis: reason,
          verdict: 'REJECTED',
          holdoutDelta,
          reason,
        });
      }
    }

    let receipt = null;
    let landing = null;

    if (bestWinner) {
      cleanupAllLosers(bestWinner.wt.wtDir);
      const chainBefore = loadProofChain(CHAIN_PATH);
      const nextSeq = chainBefore.receipts.length;

      const appended = appendProofReceipt(CHAIN_PATH, {
        wedge: `AUTO-${chosenCluster.lever.toUpperCase()}`,
        slug: bestWinner.slug,
        verdict: 'KEPT',
        gitHead: gitHeadShort(bestWinner.wt.wtDir),
        suiteSha256: devSuiteSha,
        holdoutSha256: holdoutSha,
        summary: `Autonomous cycle (${proposerRunner} proposer vs ${adversaryRunner} blind adversary) on ${chosenCluster.id}: Dev Δ=${bestWinner.devArena.stats.primary.meanDelta} (p=${bestWinner.devArena.stats.primary.pValue}), Sealed Vault Holdout Δ=${bestWinner.holdoutArena.stats.primary.meanDelta} (p=${bestWinner.holdoutArena.stats.primary.pValue}), 3-kernel formal gate (Z3+cvc5+Lean4) green.`,
        obligations: bestWinner.obligations,
        devStats: bestWinner.devArena.stats,
        holdoutStats: bestWinner.holdoutArena.stats,
        rawVectors: {
          dev: bestWinner.devArena.vectors,
          holdout: bestWinner.holdoutArena.vectors,
        },
        metadata: {
          autonomous: true,
          clusterId: chosenCluster.id,
          proposerRunner,
          adversaryRunner,
          vaultManifestSha256: vaultCheck.manifestSha256,
          tcbSnapshotSha256: tcbSnapshot.snapshotSha256,
          branch: bestWinner.wt.branch,
          changedFiles: bestWinner.preGates.tcbAudit.changedFiles,
        },
      });
      receipt = appended?.receipt || appended;

      promoteSolvedFixture(chosenCluster.id, receipt.contentHash);
      recordLineageNode({
        lever: chosenCluster.lever,
        parentId: plan.parentNodeId,
        slug: bestWinner.slug,
        strategy: bestWinner.strategy,
        clusterId: chosenCluster.id,
        hypothesis: `${chosenCluster.id}:${bestWinner.strategy}`,
        verdict: 'KEPT',
        holdoutDelta: bestWinner.holdoutDelta,
        receiptHash: receipt.contentHash,
        branch: bestWinner.wt.branch,
        reason: 'all_obligations_certified',
      });

      if (!bestWinner.wt.external) {
        landing = landVerifiedCandidate({
          repoRoot: REPO_ROOT,
          wtDir: bestWinner.wt.wtDir,
          branch: bestWinner.wt.branch,
          slug: bestWinner.slug,
          receiptSeq: nextSeq,
          receiptHash: receipt.contentHash,
          summary: receipt.summary,
          mode: landingMode,
          dryRun,
        });
      }
    } else {
      cleanupAllLosers(null);
      if (options.recordRejectedReceipt && candidatesEvaluated.length > 0) {
        const last = candidatesEvaluated[candidatesEvaluated.length - 1];
        receipt = appendProofReceipt(CHAIN_PATH, {
          wedge: `AUTO-${chosenCluster.lever.toUpperCase()}`,
          slug: last.slug,
          verdict: 'REJECTED',
          gitHead: gitHeadShort(REPO_ROOT),
          suiteSha256: devSuiteSha,
          holdoutSha256: holdoutSha,
          summary: `Autonomous cycle rejected: ${last.reason || (last.failedObls || []).join(',')}`,
          obligations: last.obligations || [
            { id: 'OBL-TCB-FIREWALL', loadBearing: true, passed: false, evidenceSha256: sha256Hex(last.reason || 'rejected') },
          ],
          devStats: last.devArena?.stats || null,
          holdoutStats: last.holdoutArena?.stats || null,
        });
      }
    }

    return {
      status: bestWinner ? 'KEPT' : 'REJECTED',
      wallMs: Date.now() - startedAt,
      proposerRunner,
      adversaryRunner,
      cluster: { id: chosenCluster.id, lever: chosenCluster.lever, tool: chosenCluster.tool, signature: chosenCluster.signature },
      lineagePlan: { mode: plan.mode, consecutiveFailures: plan.consecutiveFailures, candidateCount: strategies.length },
      fixtureSync: { total: fixtureSync.total, addedCount: fixtureSync.addedCount },
      evaluatedCount: candidatesEvaluated.length,
      evaluated: candidatesEvaluated.map(c => ({
        slug: c.slug,
        strategy: c.strategy,
        verdict: c.verdict,
        reason: c.reason || (c.failedObls || []).join(',') || 'kept',
        holdoutDelta: c.holdoutDelta || 0,
      })),
      winnerBranch: bestWinner?.wt?.branch || null,
      receipt: receipt ? { seq: receipt.seq, verdict: receipt.verdict, contentHash: receipt.contentHash } : null,
      landing,
    };
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    releaseLock();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
  const args = process.argv.slice(2);
  const has = flag => args.includes(flag);
  const get = (flag, def = null) => {
    const i = args.indexOf(flag);
    return i >= 0 && args[i + 1] ? args[i + 1] : def;
  };
  const result = await runAutonomousCycle({
    arenaMode: has('--live-arena') ? 'live' : 'deterministic',
    proposerRunner: get('--proposer', undefined),
    landingMode: get('--landing', undefined),
    lever: get('--lever', undefined),
    targetHint: get('--hint', undefined),
    incumbentRepo: get('--incumbent', undefined),
    singleCandidate: has('--single'),
    dryRun: has('--dry-run'),
    force: has('--force'),
    maxTasks: get('--max-tasks') ? Number(get('--max-tasks')) : null,
  });
  console.log(JSON.stringify(result, null, 2));
}
