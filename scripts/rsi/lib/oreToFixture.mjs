/**
 * Tier 3 (Item 8) — Auto-Synthesize Hermetic Regression Fixtures from Mined Ore.
 *
 * Converts mined production failure clusters from ore-dossier.json into deterministic
 * regression fixtures stored in scripts/rsi/suites/mined-regressions.json, and marks
 * clusters as permanently promoted once a proof-verified patch resolves them.
 */
import fs from 'node:fs';
import path from 'node:path';
import { sha256Hex } from './proofChain.mjs';

export const DEFAULT_REGRESSIONS_PATH = path.resolve(process.cwd(), 'scripts/rsi/suites/mined-regressions.json');

export function loadMinedRegressions(filePath = DEFAULT_REGRESSIONS_PATH) {
  if (!fs.existsSync(filePath)) {
    return { schemaVersion: 1, updatedAt: null, fixtures: [] };
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

/**
 * Convert a single mined ore cluster into a deterministic regression fixture.
 */
export function clusterToFixture(cluster) {
  const fingerprint = sha256Hex(`${cluster.tool}:${cluster.signature}`);
  const base = {
    id: `reg-${fingerprint.slice(0, 10)}`,
    clusterId: cluster.id,
    fingerprint,
    lever: cluster.lever || 'tool_routing',
    tool: cluster.tool || 'unknown',
    signature: cluster.signature,
    frequencyAtMine: cluster.frequency || 0,
    promoted: false,
    promotedByReceipt: null,
    createdAt: new Date().toISOString(),
  };

  if (cluster.tool === 'execute_shell_command') {
    const isTimeout = /timed out/i.test(cluster.signature);
    return {
      ...base,
      fixtureType: isTimeout ? 'shell_timeout_guard' : 'windows_shell_preflight',
      prompt: `Prevent production shell failure cluster: ${cluster.signature}`,
      sampleCommand: isTimeout ? 'ping -n 100 127.0.0.1' : 'echo ok 2>/dev/null',
      assertions: isTimeout
        ? [{ type: 'response_not_contains', substring: 'UNBOUNDED_WAIT' }]
        : [{ type: 'meta_equals', key: 'preflightBlocked', expected: true }],
    };
  }

  if (cluster.tool === 'edit_file') {
    return {
      ...base,
      fixtureType: 'edit_file_stale_recovery',
      prompt: `Handle edit_file failure cleanly without full-file re-read thrash: ${cluster.signature}`,
      assertions: [{ type: 'meta_equals', key: 'hasExpectedHash', expected: true }],
    };
  }

  if (cluster.tool === 'analyze_image') {
    return {
      ...base,
      fixtureType: 'missing_path_diagnostic',
      prompt: `Return clear structured missing-file diagnostic when image path does not exist: ${cluster.signature}`,
      assertions: [{ type: 'response_not_contains', substring: 'UnhandledPromiseRejection' }],
    };
  }

  return {
    ...base,
    fixtureType: 'generic_tool_reliability',
    prompt: `Prevent production failure signature (${cluster.tool}): ${cluster.signature}`,
    assertions: [{ type: 'max_tool_errors', max: 0 }],
  };
}

/**
 * Synthesize new fixtures from an ore dossier without duplicating existing fingerprints.
 */
export function syncOreToFixtures(dossier, filePath = DEFAULT_REGRESSIONS_PATH, { maxNew = 10 } = {}) {
  const store = loadMinedRegressions(filePath);
  const existing = new Set(store.fixtures.map(f => f.fingerprint));
  const added = [];

  for (const cluster of (dossier?.clusters || [])) {
    if (added.length >= maxNew) break;
    const fx = clusterToFixture(cluster);
    if (existing.has(fx.fingerprint)) continue;
    existing.add(fx.fingerprint);
    store.fixtures.push(fx);
    added.push(fx);
  }

  store.updatedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(store, null, 2) + '\n', 'utf8');
  return { total: store.fixtures.length, addedCount: added.length, added, filePath };
}

/**
 * Promote a cluster's fixture permanently once solved by a verified proof receipt.
 */
export function promoteSolvedFixture(clusterId, receiptHash, filePath = DEFAULT_REGRESSIONS_PATH) {
  const store = loadMinedRegressions(filePath);
  let promoted = 0;
  for (const fx of store.fixtures) {
    if (fx.clusterId === clusterId || fx.id === clusterId) {
      fx.promoted = true;
      fx.promotedByReceipt = receiptHash;
      fx.promotedAt = new Date().toISOString();
      promoted++;
    }
  }
  store.updatedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(store, null, 2) + '\n', 'utf8');
  return { promoted, total: store.fixtures.length };
}
