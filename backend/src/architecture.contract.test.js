/**
 * Backend Architecture Ratchet Contract.
 *
 * Enforces five structural invariants on backend/src:
 *   - Fixed 24-subsystem layer order (static and dynamic imports)
 *   - No new files participating in raw circular import cycles
 *   - File size (<= 1,000 LOC), outer function size (< 200 LOC), cyclomatic (< 30)
 *   - No new unit tests reading app source files as text
 *   - Baselines fail when stale so every cleanup locks in permanently
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { diffAgainstBaseline, scanSide } from '../../scripts/architecture-check.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASELINE_PATH = path.join(HERE, 'architecture.baseline.json');

describe('backend architecture ratchet', () => {
  const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
  const actual = scanSide('backend');
  const { errors, stale } = diffAgainstBaseline(actual, baseline);

  it('introduces no new layer violations, circular imports, oversized files/functions, or source-text unit tests', () => {
    expect(errors, errors.join('\n')).toEqual([]);
  });

  it('has no stale baseline entries (lower architecture.baseline.json when fixing issues)', () => {
    expect(stale, stale.join('\n')).toEqual([]);
  });
});
