#!/usr/bin/env node
/**
 * Undefined-name check.
 *
 * Finds identifiers that are used but declared nowhere: code that throws a
 * ReferenceError the first time it runs. Unit tests that mock around a module
 * do not execute such a line, so it reaches users; this check reads every
 * source file (and every Vue script block) with the TypeScript checker instead.
 *
 * Usage:
 *   node scripts/undefined-names.mjs [backend|frontend]
 *   node scripts/undefined-names.mjs [backend|frontend] --update-baseline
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

// "Cannot find name", "Cannot find name, did you mean", "No value exists in scope for the shorthand property".
const DIAGNOSTIC_CODES = new Set([2304, 2552, 18004]);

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
  backend: { root: 'backend', baseline: 'backend/src/undefinedNames.baseline.json' },
  frontend: { root: 'frontend/src', baseline: 'frontend/src/__guards__/undefinedNames.baseline.json' },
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
 * @returns {{ filesScanned: number, found: { file: string, line: number, name: string }[] }}
 */
export function scanUndefinedNames(side, repoRoot = REPO_ROOT) {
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
    noResolve: true,
    skipLibCheck: true,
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
      if (!DIAGNOSTIC_CODES.has(diagnostic.code) || diagnostic.start === undefined) continue;
      const name = sourceFile.text.slice(diagnostic.start, diagnostic.start + diagnostic.length);
      if (AMBIENT[side].has(name) || isInsideJsDoc(ts, sourceFile, diagnostic.start)) continue;
      const origin = origins.get(rootFile);
      const { line } = sourceFile.getLineAndCharacterOfPosition(diagnostic.start);
      found.push({
        file: (origin ? origin.file : rootFile).slice(root.length + 1),
        line: line + 1 + (origin ? origin.lineOffset : 0),
        name,
      });
    }
  }
  return { filesScanned: files.length, found };
}

const keyOf = (entry) => `${entry.file} :: ${entry.name}`;

/** Compare a scan with the known list: `errors` are new, `stale` are fixed and must leave the baseline. */
export function diffUndefinedNames(scan, baseline) {
  const known = new Set((baseline.known || []).map(keyOf));
  const present = new Set(scan.found.map(keyOf));
  const errors = [];
  if (scan.filesScanned < (baseline.minFilesScanned || 1)) {
    errors.push(`scanned ${scan.filesScanned} files, expected at least ${baseline.minFilesScanned}: the check is not seeing the source tree`);
  }
  for (const entry of scan.found) {
    if (!known.has(keyOf(entry))) errors.push(`${entry.file}:${entry.line} uses "${entry.name}", which nothing declares`);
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
    const scan = scanUndefinedNames(side);
    const { errors, stale } = diffUndefinedNames(scan, baseline);
    if (args.includes('--update-baseline') && errors.length === 0) {
      const present = new Set(scan.found.map(keyOf));
      baseline.known = baseline.known.filter((entry) => present.has(keyOf(entry)));
      fs.writeFileSync(file, `${JSON.stringify(baseline, null, 2)}\n`);
      console.log(`[undefined-names:${side}] baseline now lists ${baseline.known.length}`);
      continue;
    }
    if (errors.length || stale.length) {
      failed = true;
      for (const line of [...errors, ...stale]) console.error(`[undefined-names:${side}] ${line}`);
    } else {
      console.log(`[undefined-names:${side}] OK (${scan.filesScanned} files, ${baseline.known.length} known)`);
    }
  }
  process.exit(failed ? 1 : 0);
}
