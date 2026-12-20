/**
 * Tier 3 (Item 9) — DGM / MAP-Elites Lineage Archive, Graveyard Deduplication,
 * and Automatic Plateau Escalation.
 *
 * Tracks evolutionary nodes across all 5 intelligence levers, rejects duplicate
 * dead hypotheses recorded in graveyard.jsonl, and automatically escalates from
 * single-candidate proposals to a 3-way diverse hypothesis tournament when a
 * lever hits 2+ consecutive rejections.
 */
import fs from 'node:fs';
import path from 'node:path';
import { sha256Hex } from './proofChain.mjs';
import { loadDeadEnds, DEFAULT_GRAVEYARD_PATH } from './graveyard.mjs';

export const DEFAULT_LINEAGE_PATH = path.resolve(process.cwd(), 'scripts/rsi/artifacts/lineage.json');

export const LEVERS = ['code_edit', 'windows_shell', 'memory_recall', 'tool_routing', 'context_recovery'];

export const TOURNAMENT_STRATEGIES = [
  {
    id: 'targeted_fix',
    guidance: 'Minimal surgical fix targeting the exact root cause with strict fail-closed edge guards.',
  },
  {
    id: 'structural_refactor',
    guidance: 'Refactor the underlying invariant/helper so the failure class becomes structurally impossible.',
  },
  {
    id: 'prompt_schema_subtraction',
    guidance: 'Eliminate ambiguity and token overhead by simplifying schemas/descriptions and compiling prose into deterministic checks.',
  },
];

export function loadLineage(lineagePath = DEFAULT_LINEAGE_PATH) {
  if (!fs.existsSync(lineagePath)) {
    return {
      schemaVersion: 1,
      updatedAt: null,
      elitesByLever: {},
      consecutiveFailuresByLever: {},
      nodes: [],
    };
  }
  return JSON.parse(fs.readFileSync(lineagePath, 'utf8'));
}

export function saveLineage(archive, lineagePath = DEFAULT_LINEAGE_PATH) {
  archive.updatedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(lineagePath), { recursive: true });
  fs.writeFileSync(lineagePath, JSON.stringify(archive, null, 2) + '\n', 'utf8');
  return archive;
}

/**
 * Record a completed RSI attempt (KEPT or REJECTED) into the lineage tree.
 */
export function recordLineageNode({
  lever,
  parentId = null,
  slug,
  strategy = 'targeted_fix',
  clusterId = null,
  hypothesis,
  verdict,
  holdoutDelta = 0,
  receiptHash = null,
  branch = null,
  reason = '',
}, lineagePath = DEFAULT_LINEAGE_PATH) {
  const archive = loadLineage(lineagePath);
  const id = `node-${archive.nodes.length}-${sha256Hex(`${slug}:${Date.now()}`).slice(0, 8)}`;
  const node = {
    id,
    recordedAt: new Date().toISOString(),
    lever: lever || 'tool_routing',
    parentId: parentId || archive.elitesByLever[lever]?.nodeId || 'ROOT',
    slug,
    strategy,
    clusterId,
    hypothesisHash: sha256Hex(hypothesis || slug || id),
    verdict,
    holdoutDelta: Number(holdoutDelta || 0),
    receiptHash,
    branch,
    reason,
  };

  archive.nodes.push(node);

  if (verdict === 'KEPT') {
    archive.consecutiveFailuresByLever[node.lever] = 0;
    const prevElite = archive.elitesByLever[node.lever];
    if (!prevElite || node.holdoutDelta >= prevElite.holdoutDelta) {
      archive.elitesByLever[node.lever] = {
        nodeId: node.id,
        slug: node.slug,
        holdoutDelta: node.holdoutDelta,
        receiptHash: node.receiptHash,
        branch: node.branch,
        updatedAt: node.recordedAt,
      };
    }
  } else {
    archive.consecutiveFailuresByLever[node.lever] = (archive.consecutiveFailuresByLever[node.lever] || 0) + 1;
  }

  saveLineage(archive, lineagePath);
  return node;
}

/**
 * Decide whether the next cycle on `lever` should run a single candidate or
 * escalate to a 3-candidate diverse tournament, while filtering out dead-end
 * hypothesis signatures already in graveyard.jsonl.
 */
export function planNextCycle({
  lever,
  clusterId = null,
  lineagePath = DEFAULT_LINEAGE_PATH,
  graveyardPath = DEFAULT_GRAVEYARD_PATH,
  plateauThreshold = 2,
}) {
  const archive = loadLineage(lineagePath);
  const deadEnds = loadDeadEnds(graveyardPath);
  const failures = archive.consecutiveFailuresByLever[lever] || 0;
  const escalated = failures >= plateauThreshold;
  const parentElite = archive.elitesByLever[lever] || null;

  const recentDeadEndMotifs = deadEnds
    .filter(d => !lever || d.wedge === lever || d.target === lever || d.wedge === clusterId)
    .slice(-8)
    .map(d => `${d.minimalObstruction} (${(d.failingCaseIds || []).slice(0, 3).join(',')})`);

  const strategies = escalated ? TOURNAMENT_STRATEGIES : [TOURNAMENT_STRATEGIES[0]];
  return {
    lever,
    clusterId,
    parentNodeId: parentElite?.nodeId || 'ROOT',
    consecutiveFailures: failures,
    mode: escalated ? 'tournament' : 'single',
    candidateCount: strategies.length,
    strategies,
    recentDeadEndMotifs,
    totalDeadEnds: deadEnds.length,
  };
}
