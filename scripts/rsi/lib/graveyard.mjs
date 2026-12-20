import fs from 'node:fs';
import path from 'node:path';
import { sha256Hex } from './proofChain.mjs';

export const DEFAULT_GRAVEYARD_PATH = path.resolve(process.cwd(), 'scripts/rsi/artifacts/graveyard.jsonl');

export function recordDeadEnd(entry, graveyardPath = DEFAULT_GRAVEYARD_PATH) {
  fs.mkdirSync(path.dirname(graveyardPath), { recursive: true });
  const record = {
    recordedAt: new Date().toISOString(),
    hypothesisHash: entry.hypothesisHash || sha256Hex(entry.hypothesis || entry.slug || ''),
    wedge: entry.wedge || 'unknown',
    target: entry.target || 'unknown',
    minimalObstruction: String(entry.minimalObstruction || 'unspecified'),
    failingCaseIds: Array.isArray(entry.failingCaseIds) ? entry.failingCaseIds : [],
  };
  fs.appendFileSync(graveyardPath, JSON.stringify(record) + '\n', 'utf8');
  return record;
}

export function loadDeadEnds(graveyardPath = DEFAULT_GRAVEYARD_PATH) {
  if (!fs.existsSync(graveyardPath)) return [];
  return fs
    .readFileSync(graveyardPath, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map(line => {
      try { return JSON.parse(line); } catch { return null; }
    })
    .filter(Boolean);
}

export function hasPriorDeadEnd(hypothesis, graveyardPath = DEFAULT_GRAVEYARD_PATH) {
  const hash = sha256Hex(hypothesis);
  return loadDeadEnds(graveyardPath).some(e => e.hypothesisHash === hash);
}

/**
 * Run a list of planted-negative assertions.
 * Every single planted negative MUST pass (100% fail-closed rate).
 */
export async function runPlantedNegatives(negatives) {
  const results = [];
  for (const neg of negatives) {
    let passed = false;
    let detail = '';
    try {
      const out = await neg.run();
      passed = out === true || (out && out.passed === true);
      detail = out && typeof out === 'object' ? (out.detail || '') : '';
    } catch (err) {
      passed = false;
      detail = `threw unexpectedly: ${err.message}`;
    }
    results.push({ id: neg.id, description: neg.description, passed, detail });
  }
  const failed = results.filter(r => !r.passed);
  return {
    passed: results.length > 0 && failed.length === 0,
    total: results.length,
    passedCount: results.length - failed.length,
    failedIds: failed.map(f => f.id),
    results,
    evidenceSha256: sha256Hex(results),
  };
}
