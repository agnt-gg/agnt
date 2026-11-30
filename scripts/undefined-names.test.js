import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { REPO_ROOT, diffUndefinedNames, scanUndefinedNames } from './undefined-names.mjs';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'agnt-undefined-names-'));
fs.mkdirSync(path.join(fixture, 'backend', 'src'), { recursive: true });
fs.mkdirSync(path.join(fixture, 'node_modules'), { recursive: true });
fs.symlinkSync(path.join(REPO_ROOT, 'node_modules', 'typescript'), path.join(fixture, 'node_modules', 'typescript'), 'junction');
fs.writeFileSync(path.join(fixture, 'backend', 'src', 'ok.js'), [
  "import fs from 'node:fs';",
  '/** @param {NotAType} value */',
  'export function size(value) { return fs.statSync(value).size + process.pid; }',
  '',
].join('\n'));
fs.writeFileSync(path.join(fixture, 'backend', 'src', 'broken.js'), [
  'class Bridge { reload() { return 1; } }',
  'export default new Bridge();',
  'export const port = () => bridge.reload();',
  '',
].join('\n'));
afterAll(() => fs.rmSync(fixture, { recursive: true, force: true }));

describe('undefined-name check', () => {
  const scan = scanUndefinedNames('backend', fixture);

  it('reports a name nothing declares, with its file and line', () => {
    expect(scan.filesScanned).toBe(2);
    expect(scan.found).toEqual([{ file: 'backend/src/broken.js', line: 3, name: 'bridge' }]);
  });

  it('fails on a new name, passes when it is known, and reports a fixed one as stale', () => {
    const known = [{ file: 'backend/src/broken.js', name: 'bridge' }];
    expect(diffUndefinedNames(scan, { known: [] }).errors).toEqual(['backend/src/broken.js:3 uses "bridge", which nothing declares']);
    expect(diffUndefinedNames(scan, { known })).toEqual({ errors: [], stale: [] });
    expect(diffUndefinedNames({ filesScanned: 2, found: [] }, { known }).stale).toEqual(['fixed, remove from the baseline: backend/src/broken.js :: bridge']);
  });

  it('fails when it scans far fewer files than expected', () => {
    expect(diffUndefinedNames(scan, { known: [{ file: 'backend/src/broken.js', name: 'bridge' }], minFilesScanned: 50 }).errors).toEqual([
      'scanned 2 files, expected at least 50: the check is not seeing the source tree',
    ]);
  });
});
