#!/usr/bin/env node
/**
 * Source integrity check.
 *
 * Finds code that cannot run, without running it:
 *   - undefined-name:  an identifier that is used but declared nowhere
 *   - missing-module:  a relative import (static or lazy) of a file that does not exist
 *   - missing-export:  an import of a name the target module does not export
 *
 * Each of these throws the first time the line executes. A unit test that mocks
 * around the module, or a module that is only loaded lazily, never executes it,
 * so it reaches users. This check reads every source file (and every Vue script
 * block) with the TypeScript checker instead.
 *
 * Usage:
 *   node scripts/source-integrity.mjs [backend|frontend]
 *   node scripts/source-integrity.mjs [backend|frontend] --update-baseline
 *
 * --update-baseline only removes entries that are fixed. It never adds one.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..');
const require = createRequire(import.meta.url);

const TEST_FILE_RE = /\.(test|spec|bdd)\.|(?:\.|\/)(integration|live|e2e|testkit)\.|(?:^|\/)(?:__tests__|__fixtures__|__guards__|tests)(?:\/|$)/i;
const SKIP_DIRS = new Set(['node_modules', '.git', '.worktrees', 'dist', 'build', 'coverage', 'libs', 'public', 'vendor', 'tmp', 'data']);

// TypeScript diagnostic codes, by the kind of break they mean.
const KIND_BY_CODE = new Map([
  [2304, 'undefined-name'], // Cannot find name
  [2552, 'undefined-name'], // Cannot find name, did you mean
  [18004, 'undefined-name'], // No value exists in scope for the shorthand property
  [2307, 'missing-module'], // Cannot find module
  [2305, 'missing-export'], // Module has no exported member
  [2614, 'missing-export'], // ... did you mean a default import
  [2724, 'missing-export'], // ... did you mean another member
  [1192, 'missing-export'], // Module has no default export
  [2339, 'missing-export'], // Property does not exist (reported only on a module namespace)
]);
// Imports of these are handled by the bundler or are not code.
const NON_CODE_SPECIFIER = /\.(vue|css|scss|svg|png|jpe?g|gif|webp|json|md|html|txt|mp3|wav|woff2?)(\?.*)?$/;

// Names the runtime or the build provides, so no file declares them.
const AMBIENT = {
  backend: new Set(['process', 'Buffer', 'require', 'module', 'exports', '__dirname', '__filename', 'global', 'setImmediate', 'clearImmediate']),
  frontend: new Set([
    'process', 'global', 'Buffer', 'require', 'module', '__dirname', 'setImmediate',
    // Vue <script setup> compiler macros.
    'defineProps', 'defineEmits', 'defineExpose', 'defineOptions', 'defineSlots', 'defineModel', 'withDefaults',
    // Loaded by <script> tags in frontend/index.html.
    'MathJax', 'hljs', 'showdown',
    // Loaded on demand by utils/loadScript.js.
    'html2canvas', 'jspdf',
  ]),
};

const SIDES = {
  backend: { root: 'backend', baseline: 'backend/src/sourceIntegrity.baseline.json' },
  frontend: { root: 'frontend/src', baseline: 'frontend/src/__guards__/sourceIntegrity.baseline.json' },
};

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) walk(full, out);
    } else if (/\.(m?js|cjs|ts|vue)$/.test(entry.name)) {
      out.push(full.replace(/\\/g, '/'));
    }
  }
  return out;
}

function isInsideJsDoc(ts, sourceFile, position) {
  let node = ts.getTokenAtPosition(sourceFile, position);
  for (; node; node = node.parent) {
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) return true;
  }
  return false;
}

/**
 * @param {'backend'|'frontend'} side
 * @returns {{ filesScanned: number, found: { file: string, line: number, kind: string, name: string }[] }}
 */
export function scanSourceIntegrity(side, repoRoot = REPO_ROOT) {
  const ts = require(path.join(repoRoot, 'node_modules', 'typescript'));
  const sfc = side === 'frontend' ? require(path.join(repoRoot, 'frontend', 'node_modules', '@vue', 'compiler-sfc')) : null;
  const root = repoRoot.replace(/\\/g, '/');
  const srcRoot = `${root}/${SIDES[side].root}`;
  const files = walk(srcRoot).filter((file) => !TEST_FILE_RE.test(file.slice(srcRoot.length)));

  // Each Vue script block is checked as its own virtual source file.
  const virtualSources = new Map();
  const origins = new Map();
  const roots = [];
  for (const file of files) {
    if (!file.endsWith('.vue')) {
      roots.push(file);
      continue;
    }
    const { descriptor } = sfc.parse(fs.readFileSync(file, 'utf8'), { filename: file });
    [descriptor.script, descriptor.scriptSetup].forEach((block, index) => {
      if (!block?.content) return;
      const name = `${file}.${index}.${block.lang === 'ts' ? 'ts' : 'js'}`;
      virtualSources.set(name, block.content);
      origins.set(name, { file, lineOffset: block.loc.start.line - 1 });
      roots.push(name);
    });
  }

  const options = {
    allowJs: true,
    checkJs: true,
    noEmit: true,
    skipLibCheck: true,
    maxNodeModuleJsDepth: 0,
    allowImportingTsExtensions: true,
    baseUrl: root,
    paths: { '@/*': ['frontend/src/*'] },
    strict: false,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ['lib.esnext.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
    types: [],
  };
  const host = ts.createCompilerHost(options, true);
  const readFile = host.readFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  const getSourceFile = host.getSourceFile.bind(host);
  host.readFile = (file) => (virtualSources.has(file) ? virtualSources.get(file) : readFile(file));
  host.fileExists = (file) => virtualSources.has(file) || fileExists(file);
  host.getSourceFile = (file, languageVersion, onError, shouldCreate) =>
    virtualSources.has(file)
      ? ts.createSourceFile(file, virtualSources.get(file), languageVersion, true)
      : getSourceFile(file, languageVersion, onError, shouldCreate);
  const program = ts.createProgram(roots, options, host);

  const found = [];
  for (const rootFile of roots) {
    const sourceFile = program.getSourceFile(rootFile);
    if (!sourceFile) continue;
    for (const diagnostic of program.getSemanticDiagnostics(sourceFile)) {
      const kind = KIND_BY_CODE.get(diagnostic.code);
      if (!kind || diagnostic.start === undefined) continue;
      const span = sourceFile.text.slice(diagnostic.start, diagnostic.start + diagnostic.length);
      const name = kind === 'missing-module' ? span.slice(1, -1) : span;
      if (isInsideJsDoc(ts, sourceFile, diagnostic.start)) continue;
      if (kind === 'undefined-name' && AMBIENT[side].has(name)) continue;
      if (kind === 'missing-module' && (!/^(\.{1,2}\/|@\/)/.test(name) || NON_CODE_SPECIFIER.test(name))) continue;
      if (diagnostic.code === 2339 && !/typeof import\(/.test(ts.flattenDiagnosticMessageText(diagnostic.messageText, ' '))) continue;
      const origin = origins.get(rootFile);
      const { line } = sourceFile.getLineAndCharacterOfPosition(diagnostic.start);
      found.push({
        file: (origin ? origin.file : rootFile).slice(root.length + 1),
        line: line + 1 + (origin ? origin.lineOffset : 0),
        kind,
        name,
      });
    }
  }
  return { filesScanned: files.length, found };
}

const keyOf = (entry) => `${entry.file} :: ${entry.kind} :: ${entry.name}`;

const DESCRIBE = {
  'undefined-name': (entry) => `uses "${entry.name}", which nothing declares`,
  'missing-module': (entry) => `imports "${entry.name}", which does not exist`,
  'missing-export': (entry) => `imports "${entry.name}", which the target module does not export`,
};

/** Compare a scan with the known list: `errors` are new, `stale` are fixed and must leave the baseline. */
export function diffSourceIntegrity(scan, baseline) {
  const known = new Set((baseline.known || []).map(keyOf));
  const present = new Set(scan.found.map(keyOf));
  const errors = [];
  if (scan.filesScanned < (baseline.minFilesScanned || 1)) {
    errors.push(`scanned ${scan.filesScanned} files, expected at least ${baseline.minFilesScanned}: the check is not seeing the source tree`);
  }
  for (const entry of scan.found) {
    if (!known.has(keyOf(entry))) errors.push(`${entry.file}:${entry.line} ${DESCRIBE[entry.kind](entry)}`);
  }
  const stale = [...known].filter((key) => !present.has(key)).map((key) => `fixed, remove from the baseline: ${key}`);
  return { errors: [...new Set(errors)], stale };
}

export function baselinePath(side, repoRoot = REPO_ROOT) {
  return path.join(repoRoot, SIDES[side].baseline);
}

const invoked = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invoked) {
  const args = process.argv.slice(2);
  const sides = args.filter((arg) => arg in SIDES);
  let failed = false;
  for (const side of sides.length ? sides : Object.keys(SIDES)) {
    const file = baselinePath(side);
    const baseline = JSON.parse(fs.readFileSync(file, 'utf8'));
    const scan = scanSourceIntegrity(side);
    const { errors, stale } = diffSourceIntegrity(scan, baseline);
    if (args.includes('--update-baseline') && errors.length === 0) {
      const present = new Set(scan.found.map(keyOf));
      baseline.known = baseline.known.filter((entry) => present.has(keyOf(entry)));
      fs.writeFileSync(file, `${JSON.stringify(baseline, null, 2)}\n`);
      console.log(`[source-integrity:${side}] baseline now lists ${baseline.known.length}`);
      continue;
    }
    if (errors.length || stale.length) {
      failed = true;
      for (const line of [...errors, ...stale]) console.error(`[source-integrity:${side}] ${line}`);
    } else {
      console.log(`[source-integrity:${side}] OK (${scan.filesScanned} files, ${baseline.known.length} known)`);
    }
  }
  process.exit(failed ? 1 : 0);
}
