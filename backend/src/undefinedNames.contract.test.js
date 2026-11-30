/**
 * Backend undefined-name contract: no identifier is used that nothing declares.
 */
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { baselinePath, diffUndefinedNames, scanUndefinedNames } from '../../scripts/undefined-names.mjs';

describe('backend undefined names', () => {
  const baseline = JSON.parse(fs.readFileSync(baselinePath('backend'), 'utf8'));
  const { errors, stale } = diffUndefinedNames(scanUndefinedNames('backend'), baseline);

  it('uses no name that nothing declares', () => {
    expect(errors, errors.join('\n')).toEqual([]);
  });

  it('has no stale baseline entries', () => {
    expect(stale, stale.join('\n')).toEqual([]);
  });
});
