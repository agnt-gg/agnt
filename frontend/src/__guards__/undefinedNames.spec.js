/**
 * Frontend undefined-name guard: no identifier is used that nothing declares.
 */
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { baselinePath, diffUndefinedNames, scanUndefinedNames } from '../../../scripts/undefined-names.mjs';

describe('frontend undefined names', () => {
  const baseline = JSON.parse(fs.readFileSync(baselinePath('frontend'), 'utf8'));
  const { errors, stale } = diffUndefinedNames(scanUndefinedNames('frontend'), baseline);

  it('uses no name that nothing declares', () => {
    expect(errors, errors.join('\n')).toEqual([]);
  });

  it('has no stale baseline entries', () => {
    expect(stale, stale.join('\n')).toEqual([]);
  });
});
