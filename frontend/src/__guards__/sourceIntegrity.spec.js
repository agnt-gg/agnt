/**
 * Frontend source integrity guard: no undefined names, no imports of files
 * that do not exist, no imports of names the target does not export.
 */
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { baselinePath, diffSourceIntegrity, scanSourceIntegrity } from '../../../scripts/source-integrity.mjs';

describe('frontend source integrity', () => {
  const baseline = JSON.parse(fs.readFileSync(baselinePath('frontend'), 'utf8'));
  const { errors, stale } = diffSourceIntegrity(scanSourceIntegrity('frontend'), baseline);

  it('has no code that cannot run', () => {
    expect(errors, errors.join('\n')).toEqual([]);
  });

  it('has no stale baseline entries', () => {
    expect(stale, stale.join('\n')).toEqual([]);
  });
});
