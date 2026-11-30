import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { REPO_ROOT, diffSourceIntegrity, scanSourceIntegrity } from './source-integrity.mjs';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'agnt-source-integrity-'));
const write = (file, lines) => {
  fs.mkdirSync(path.dirname(path.join(fixture, file)), { recursive: true });
  fs.writeFileSync(path.join(fixture, file), [...lines, ''].join('\n'));
};
fs.mkdirSync(path.join(fixture, 'node_modules'), { recursive: true });
fs.symlinkSync(path.join(REPO_ROOT, 'node_modules', 'typescript'), path.join(fixture, 'node_modules', 'typescript'), 'junction');
write('backend/src/ok.js', [
  "import fs from 'node:fs';",
  "import { helper } from './lib/helper.js';",
  '/** @param {NotAType} value */',
  'export function size(value) { return fs.statSync(value).size + process.pid + helper(); }',
  "export const lazy = async () => (await import('./lib/helper.js')).helper();",
]);
write('backend/src/lib/helper.js', ['export function helper() { return 1; }']);
write('backend/src/broken.js', [
  'class Bridge { reload() { return 1; } }',
  'export default new Bridge();',
  'export const port = () => bridge.reload();',
  "import { helper, missing } from './lib/helper.js';",
  "export const moved = async () => (await import('./helper.js')).helper();",
  'export const use = () => helper() + missing();',
]);
afterAll(() => fs.rmSync(fixture, { recursive: true, force: true }));

describe('source integrity check', () => {
  const scan = scanSourceIntegrity('backend', fixture);

  it('reports each kind of code that cannot run, with its file and line', () => {
    expect(scan.filesScanned).toBe(3);
    expect(scan.found).toEqual([
      { file: 'backend/src/broken.js', line: 3, kind: 'undefined-name', name: 'bridge' },
      { file: 'backend/src/broken.js', line: 4, kind: 'missing-export', name: 'missing' },
      { file: 'backend/src/broken.js', line: 5, kind: 'missing-module', name: './helper.js' },
    ]);
  });

  it('fails on a new finding, passes when it is known, and reports a fixed one as stale', () => {
    const known = scan.found.map(({ file, kind, name }) => ({ file, kind, name }));
    expect(diffSourceIntegrity(scan, { known: [] }).errors).toEqual([
      'backend/src/broken.js:3 uses "bridge", which nothing declares',
      'backend/src/broken.js:4 imports "missing", which the target module does not export',
      'backend/src/broken.js:5 imports "./helper.js", which does not exist',
    ]);
    expect(diffSourceIntegrity(scan, { known })).toEqual({ errors: [], stale: [] });
    expect(diffSourceIntegrity({ filesScanned: 3, found: [] }, { known: known.slice(0, 1) }).stale).toEqual([
      'fixed, remove from the baseline: backend/src/broken.js :: undefined-name :: bridge',
    ]);
  });

  it('fails when it scans far fewer files than expected', () => {
    expect(diffSourceIntegrity({ filesScanned: 3, found: [] }, { known: [], minFilesScanned: 50 }).errors).toEqual([
      'scanned 3 files, expected at least 50: the check is not seeing the source tree',
    ]);
  });
});
