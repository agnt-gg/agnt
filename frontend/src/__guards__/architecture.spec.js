/**
 * Frontend Architecture Ratchet Guard.
 *
 * Enforces five structural invariants on frontend/src (JS/TS + Vue SFCs):
 *   - Fixed 12-layer dependency order (static and dynamic imports)
 *   - No new files participating in raw circular import cycles
 *   - File size (<= 1,000 LOC), outer function size (< 200 LOC), cyclomatic (< 30)
 *   - No new unit tests reading app source files as text (guards/styles exempt)
 *   - Baselines fail when stale so every cleanup locks in permanently
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { diffAgainstBaseline, scanSide } from '../../../scripts/architecture-check.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASELINE_PATH = path.join(HERE, 'architecture.baseline.json');

describe('frontend architecture ratchet', () => {
  const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
  const actual = scanSide('frontend');
  const { errors, stale } = diffAgainstBaseline(actual, baseline);

  it('introduces no new layer violations, circular imports, oversized files/functions, or source-text unit tests', () => {
    expect(errors, errors.join('\n')).toEqual([]);
  });

  it('has no stale baseline entries (lower architecture.baseline.json when fixing issues)', () => {
    expect(stale, stale.join('\n')).toEqual([]);
  });
});
