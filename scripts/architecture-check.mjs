#!/usr/bin/env node
/**
 * AST Architecture Ratchet Engine (Backend + Frontend).
 *
 * Uses the repo's existing TypeScript compiler AST and @vue/compiler-sfc
 * (zero extra dependencies) to enforce five structural invariants:
 *   1. Fixed subsystem layer order (static + dynamic import() treated equally)
 *   2. Zero new raw file-level circular imports (Tarjan SCC)
 *   3. File size (<= 1,000 LOC), outer function size (< 200 LOC), cyclomatic (< 30)
 *   4. No new unit tests reading app source files as raw text
 *   5. Stale baselines fail when counts drop, locking in every improvement
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..');

const require = createRequire(import.meta.url);
const ts = require(path.join(REPO_ROOT, 'node_modules', 'typescript'));

let cachedSfc = null;
function getSfc() {
  if (!cachedSfc) {
    cachedSfc = require(path.join(REPO_ROOT, 'frontend', 'node_modules', '@vue', 'compiler-sfc'));
  }
  return cachedSfc;
}

export const LIMITS = {
  maxFileLoc: 1000,
  maxFnLoc: 200,
  maxCyclomatic: 30,
};

const TEST_FILE_RE = /\.(test|spec|bdd)\.|(?:\.|\/)(integration|live|e2e|testkit)\.|(?:^|\/)(?:__tests__|__fixtures__|__guards__|tests)(?:\/|$)/i;
const GUARD_TEST_RE = /(?:^|\/)(?:__guards__|styles\/[^/]+\.spec\.js$|scripts\/[^/]+\.contract\.test\.js$)|\.contract\.test\.|\.purity\.test\.|surfaceConventions/i;
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.worktrees', 'dist', 'build', 'coverage', 'tmp', 'data',
  'public', 'vendor', 'example_workflows', 'example_workflow_embeddings', 'skills', 'scripts',
]);

// Fixed target layer order (index 0 = most foundational; an import from lower index to higher index is wrong-way).
export const BACKEND_LAYER_ORDER = [
  'FND', 'PST', 'EVT', 'ACC', 'CLD', 'OBS', 'BRW', 'WSP', 'SKL', 'PRV',
  'VOX', 'MEM', 'PLG', 'TRG', 'TOL', 'MCP', 'WFL', 'AGT', 'GOL', 'EVO',
  'DAT', 'COL', 'API', 'HST',
];

const BACKEND_RULES = [
  // A process entry point composes the layers below it. The workflow process is forked by path and
  // imported by nothing, so its entry and the port table it loads are hosts, as server.js is.
  ['HST', /^server\.js$|^src\/workflow\/(WorkflowProcess|workflowProcessPorts)\.js$|^src\/services\/RestartManager\.js$|^src\/utils\/(gracefulShutdown|installDirGuard)\.js$/],
  ['TRG', /^src\/tools\/triggers\/|^src\/tools\/utils\/SimpleIMAP|^src\/services\/scheduler\/|^src\/services\/(agntWebhooks|agntMail|mailAddressing|mobile\w+)\.js$/],
  ['CLD', /^src\/libs\/agnt2\.js$|^src\/services\/(agntServices|agntFlashAccount|agntSandbox|ActivationMilestoneService|legacyRelay|hostedPlanLimits)\.js$|^src\/services\/(wallet|wrapped)\/|^src\/services\/auth\/(licence\w*|plan\w+|connectionLimit|creationLimit)\.js$/],
  ['PRV', /^src\/services\/ai\/|^src\/services\/localModels\/|^src\/stream\/|^src\/services\/(localModelRuntime|AiService)\.js$|^src\/services\/auth\/(AuthManager|AuthDispatcher|oauthProviderAuth|CursorCliAuthManager|GrokBuildAuthManager|credentialResolver|envKeyMap|apiKey|localProviderAccess|memberAi|agntCredentialStore)\.js$|^src\/config\/oauthClients\.js$|^src\/utils\/openRouterCache\.js$/],
  ['ACC', /^src\/services\/(auth|authorization|security)\/|^src\/services\/UserService\.js$|^src\/utils\/(authGuard|secretResolver|legacySecrets|encryption|encryptionMigration)\.js$|^src\/config\/(secretsBootstrap|tenantSecretsBootstrap)\.js$/],
  ['PST', /^src\/models\/|^src\/services\/storage\//],
  ['OBS', /^src\/diagnostics\/|^src\/services\/execution\/|^src\/services\/unfirehose\//],
  ['EVT', /^src\/utils\/realtimeSync\.js$/],
  ['API', /^src\/routes\/|^src\/utils\/(socketIdentity|rateLimit|mediaRoutes|staticAssetRequest)\.js$/],
  ['GOL', /^src\/services\/goal\/|^src\/services\/GoalService\.js$/],
  ['EVO', /^src\/services\/(evolution|arena)\/|^src\/services\/(ExperimentService|EvalDatasetService)\.js$/],
  ['SKL', /^src\/services\/(SkillService|SkillDiscoveryService|SkillFolderAccess)\.js$|^src\/utils\/(skill\w+|builtinSkillBootstrap)\.js$/],
  ['MEM', /^src\/services\/learning\/|^src\/services\/MemorySearchService\.js$|^src\/utils\/memory\w+\.js$/],
  ['PLG', /^src\/plugins\/|^plugins\/lib\/|^src\/services\/(PluginGenerator|pluginContract)\.js$|^src\/utils\/pluginSlugResolver\.js$/],
  ['MCP', /^src\/services\/MCP\w+\.js$/],
  ['BRW', /^src\/services\/(browser\w+|Browser\w+|cdpConnection)\.js$|^src\/services\/computerUse\/|^src\/utils\/chrome-detector\.js$/],
  ['VOX', /^src\/services\/(realtimeVoiceService|ttsService|whisperService|voiceConnectLog)\.js$|^src\/utils\/whisper-transcriber\.js$/],
  ['WSP', /^src\/services\/(WorkspaceService|WorkspaceFileService|LayoutService|WidgetDefinitionService|widgetProvenance|ImageStorage)\.js$|^src\/services\/(images|artifactBundles)\/|^src\/utils\/(artifactPreview\w*|widgetChangeNotifier|workspaceRoot|localFile\w+)\.js$/],
  ['COL', /^src\/services\/(Team\w+|NativeTeam\w+|CloudTeamClient|RemoteAccessConfig|TailscaleServe|ReachableOrigin|NetworkIdentity|ApprovedPublication)\.js$|^src\/services\/(cluster|sharing)\//],
  ['DAT', /^src\/services\/(DataExportService|DataImportService|DataResetService)\.js$|^src\/services\/import\//],
  ['WFL', /^src\/workflow\/|^src\/services\/(Workflow\w+|LibraryWorkflowImport)\.js$/],
  ['AGT', /^src\/services\/orchestrator\/|^src\/services\/(OrchestratorService|MainChatService|ConversationManager|conversationSaveLock|RunService|AgentService|AgentImportService|AutonomousMessageService|TaskCheckpoints)\.js$|^src\/utils\/(context\w+|compactedTranscript|compressionPolicy|promptCacheTtl|cacheSavings|usageCacheFields|reportTurns|transcriptParticipants)\.js$/],
  ['TOL', /^src\/tools\/|^src\/cli\/|^src\/services\/(scrape|search)\/|^src\/services\/(ToolService|AsyncToolQueue|asyncResultInspector|NPMService)\.js$|^src\/utils\/(webScrape|youtube-[\w-]+)\.js$/],
  ['FND', /^src\/utils\/|^src\/config\/|^src\/services\//],
];

export function classifyBackend(rel) {
  for (const [id, re] of BACKEND_RULES) if (re.test(rel)) return id;
  return 'FND';
}

export const FRONTEND_LAYER_ORDER = [
  'DIRECTIVES', 'VOICE', 'UTILS_CORE', 'SERVICES', 'MOBILE', 'STORE',
  'COMPOSABLES', 'COMPONENTS', 'VIEWS', 'CANVAS', 'ROUTER', 'APP_SHELL',
];

export function classifyFrontend(rel) {
  if (/^(main\.js|App\.vue)$/.test(rel)) return 'APP_SHELL';
  if (/^(router\/|deepLinkRouting\.js$)/.test(rel)) return 'ROUTER';
  if (/^views\//.test(rel)) return 'VIEWS';
  if (/^mobile\//.test(rel)) return 'MOBILE';
  if (/^canvas\//.test(rel)) return 'CANVAS';
  if (/^voice\//.test(rel)) return 'VOICE';
  if (/^components\//.test(rel)) return 'COMPONENTS';
  if (/^composables\//.test(rel)) return 'COMPOSABLES';
  if (/^directives\//.test(rel)) return 'DIRECTIVES';
  if (/^store\//.test(rel)) return 'STORE';
  if (/^services\//.test(rel)) return 'SERVICES';
  if (/^(utils|styles|base|assets|tools)\/|^tt\.config\.js$/.test(rel)) return 'UTILS_CORE';
  return 'UTILS_CORE';
}

function walkFiles(rootDir, exts, { includeTests = false } = {}) {
  const out = [];
  if (!fs.existsSync(rootDir)) return out;
  (function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name) || ent.name.startsWith('.')) continue;
        walk(full);
      } else if (ent.isFile() && exts.test(ent.name)) {
        const rel = path.relative(rootDir, full).replace(/\\/g, '/');
        const isTest = TEST_FILE_RE.test(rel);
        if (includeTests ? isTest : !isTest) out.push(rel);
      }
    }
  })(rootDir);
  return out.sort();
}

function resolveSpec(fromRel, spec, fileSet, aliases = {}) {
  let base = null;
  for (const [prefix, targetPrefix] of Object.entries(aliases)) {
    if (spec === prefix || spec.startsWith(prefix + '/')) {
      const rest = spec.slice(prefix.length).replace(/^\//, '');
      base = path.posix.normalize(targetPrefix ? path.posix.join(targetPrefix, rest) : rest);
      break;
    }
  }
  if (base === null) {
    if (!spec.startsWith('.')) return null;
    base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
  }
  for (const c of [base, base + '.js', base + '.mjs', base + '.cjs', base + '.ts', base + '.vue', base + '/index.js', base + '/index.mjs', base + '/index.ts']) {
    if (fileSet.has(c)) return c;
  }
  return null;
}

function isFnNode(node) {
  return ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) || ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node);
}

function inspectFile(absPath, relPath) {
  const raw = fs.readFileSync(absPath, 'utf8');
  const loc = raw.split('\n').length;
  const blocks = [];

  if (relPath.endsWith('.vue')) {
    try {
      const { descriptor } = getSfc().parse(raw, { filename: relPath });
      if (descriptor.script?.content) {
        blocks.push({ code: descriptor.script.content, offset: (descriptor.script.loc?.start?.line || 1) - 1, lang: descriptor.script.lang || 'js', isSetup: false });
      }
      if (descriptor.scriptSetup?.content) {
        blocks.push({ code: descriptor.scriptSetup.content, offset: (descriptor.scriptSetup.loc?.start?.line || 1) - 1, lang: descriptor.scriptSetup.lang || 'js', isSetup: true });
      }
    } catch {
      const re = /<script\b[^>]*>([\s\S]*?)<\/script>/g;
      let m;
      while ((m = re.exec(raw))) blocks.push({ code: m[1], offset: 0, lang: 'js', isSetup: false });
    }
  } else {
    const lang = relPath.endsWith('.ts') ? 'ts' : relPath.endsWith('.tsx') ? 'tsx' : 'jsx';
    blocks.push({ code: raw, offset: 0, lang, isSetup: false });
  }

  const imports = [];
  const fnSpans = [];

  for (const blk of blocks) {
    const kind = blk.lang === 'ts' ? ts.ScriptKind.TS : blk.lang === 'tsx' ? ts.ScriptKind.TSX : ts.ScriptKind.JSX;
    const sf = ts.createSourceFile(relPath, blk.code, ts.ScriptTarget.Latest, true, kind);
    const getLine = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1 + blk.offset;
    const fnStack = [];

    const visit = (node) => {
      if (ts.isImportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        imports.push({ spec: node.moduleSpecifier.text, kind: 'static' });
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        imports.push({ spec: node.moduleSpecifier.text, kind: 'static' });
      } else if (ts.isCallExpression(node)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && (ts.isStringLiteral(node.arguments[0]) || ts.isNoSubstitutionTemplateLiteral(node.arguments[0]))) {
          imports.push({ spec: node.arguments[0].text, kind: 'dynamic' });
        } else if (ts.isIdentifier(node.expression) && node.expression.text === 'require' && node.arguments[0] && (ts.isStringLiteral(node.arguments[0]) || ts.isNoSubstitutionTemplateLiteral(node.arguments[0]))) {
          imports.push({ spec: node.arguments[0].text, kind: 'dynamic' });
        }
      }

      if (isFnNode(node)) {
        const start = getLine(node.getStart(sf));
        const end = getLine(node.getEnd());
        const item = { start, end, loc: end - start + 1, cc: 1 };
        fnSpans.push(item);
        fnStack.push(item);
        ts.forEachChild(node, visit);
        fnStack.pop();
        return;
      }

      if (fnStack.length > 0) {
        const isBranch =
          ts.isIfStatement(node) || ts.isConditionalExpression(node) ||
          ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node) ||
          ts.isWhileStatement(node) || ts.isDoStatement(node) ||
          ts.isCaseClause(node) || ts.isCatchClause(node) ||
          (ts.isBinaryExpression(node) && (
            node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
            node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
            node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
          ));
        if (isBranch) fnStack[fnStack.length - 1].cc++;
      }

      ts.forEachChild(node, visit);
    };

    if (blk.isSetup) {
      const blkLines = blk.code.split('\n').length;
      const item = { start: blk.offset + 1, end: blk.offset + blkLines, loc: blkLines, cc: 1 };
      fnSpans.push(item);
      fnStack.push(item);
      ts.forEachChild(sf, visit);
      fnStack.pop();
    } else {
      ts.forEachChild(sf, visit);
    }
  }

  const over200 = fnSpans.filter(f => f.loc >= LIMITS.maxFnLoc);
  const outerOver200 = over200.filter(f => !over200.some(o => o !== f && o.start <= f.start && o.end >= f.end && o.loc > f.loc));
  const highCcCount = fnSpans.filter(f => f.cc >= LIMITS.maxCyclomatic).length;

  return { loc, imports, outerOver200Count: outerOver200.length, highCcCount };
}

function tarjanCycleFiles(nodes, adj) {
  let idx = 0;
  const stack = [], onStack = new Set(), indices = new Map(), low = new Map(), inCycle = new Set();
  const strong = (v) => {
    indices.set(v, idx); low.set(v, idx); idx++;
    stack.push(v); onStack.add(v);
    for (const w of (adj.get(v) || [])) {
      if (!indices.has(w)) { strong(w); low.set(v, Math.min(low.get(v), low.get(w))); }
      else if (onStack.has(w)) low.set(v, Math.min(low.get(v), indices.get(w)));
    }
    if (low.get(v) === indices.get(v)) {
      const comp = []; let w;
      do { w = stack.pop(); onStack.delete(w); comp.push(w); } while (w !== v);
      if (comp.length > 1) for (const f of comp) inCycle.add(f);
    }
  };
  for (const v of nodes) if (!indices.has(v)) strong(v);
  return [...inCycle].sort();
}

function scanBrittleTests(rootDir, exts) {
  const testFiles = walkFiles(rootDir, exts, { includeTests: true });
  const READ_RE = /\b(?:readFileSync|readFile)\s*\(/;
  const SRC_REF_RE = /(?:readFileSync|readFile|join|resolve|URL)\s*\([^)]*?['"`]([\w./-]+\.(?:js|vue|mjs|cjs|ts))['"`]/g;
  const brittle = [];
  for (const rel of testFiles) {
    if (GUARD_TEST_RE.test(rel)) continue;
    const txt = fs.readFileSync(path.join(rootDir, rel), 'utf8');
    if (!READ_RE.test(txt)) continue;
    let hasAppSrcRead = false;
    for (const m of txt.matchAll(SRC_REF_RE)) {
      if (!/package\.json|fixture|mock|sample/i.test(m[1])) { hasAppSrcRead = true; break; }
    }
    if (hasAppSrcRead) brittle.push(rel);
  }
  return brittle.sort();
}

export function scanSide(side, repoRoot = REPO_ROOT) {
  const isBackend = side === 'backend';
  const baseDir = isBackend ? path.join(repoRoot, 'backend') : path.join(repoRoot, 'frontend', 'src');
  const layerOrder = isBackend ? BACKEND_LAYER_ORDER : FRONTEND_LAYER_ORDER;
  const classify = isBackend ? classifyBackend : classifyFrontend;
  const aliases = isBackend ? {} : { '@': '' };
  const pos = Object.fromEntries(layerOrder.map((l, i) => [l, i]));

  const files = isBackend
    ? ['server.js', ...walkFiles(path.join(baseDir, 'src'), /\.(m?js|cjs|ts)$/).map(f => 'src/' + f)].filter(f => fs.existsSync(path.join(baseDir, f)))
    : walkFiles(baseDir, /\.(m?js|cjs|ts|vue)$/);
  const fileSet = new Set(files);

  const adj = new Map();
  const wrongWayEdges = [];
  const filesOver1000 = {};
  const longFunctionsByFile = {};
  const highComplexityByFile = {};

  for (const f of files) {
    const info = inspectFile(path.join(baseDir, f), f);
    if (info.loc > LIMITS.maxFileLoc) filesOver1000[f] = info.loc;
    if (info.outerOver200Count > 0) longFunctionsByFile[f] = info.outerOver200Count;
    if (info.highCcCount > 0) highComplexityByFile[f] = info.highCcCount;

    const fromLayer = classify(f);
    const seen = new Set();
    const targets = new Set();
    for (const imp of info.imports) {
      if (!isBackend && (imp.spec === '@llm' || imp.spec.startsWith('@llm/'))) continue;
      const to = resolveSpec(f, imp.spec, fileSet, aliases);
      if (!to || to === f) continue;
      targets.add(to);
      const toLayer = classify(to);
      if (fromLayer !== toLayer && pos[toLayer] > pos[fromLayer]) {
        const key = `${fromLayer}->${toLayer} | ${f} -> ${to}`;
        if (!seen.has(key)) { seen.add(key); wrongWayEdges.push(key); }
      }
    }
    adj.set(f, targets);
  }

  wrongWayEdges.sort();
  const cycleFiles = tarjanCycleFiles(files, adj);
  const brittleSourceTests = scanBrittleTests(
    isBackend ? path.join(baseDir, 'src') : baseDir,
    /\.(m?js|cjs|ts)$/,
  );

  return {
    wrongWayEdges,
    cycleFiles,
    filesOver1000,
    longFunctionsByFile,
    highComplexityByFile,
    brittleSourceTests,
  };
}

export function diffAgainstBaseline(actual, baseline) {
  const errors = [];
  const stale = [];

  // 1. Set-based ratchets: wrongWayEdges, cycleFiles, brittleSourceTests
  for (const [key, label] of [
    ['wrongWayEdges', 'wrong-way layer import'],
    ['cycleFiles', 'file in circular import cycle'],
    ['brittleSourceTests', 'unit test reading app source as text'],
  ]) {
    const baseSet = new Set(baseline[key] || []);
    const actSet = new Set(actual[key] || []);
    for (const item of actSet) {
      if (!baseSet.has(item)) errors.push(`NEW ${label}: ${item}`);
    }
    for (const item of baseSet) {
      if (!actSet.has(item)) stale.push(`STALE ${key} entry (fixed — remove from baseline): ${item}`);
    }
  }

  // 2. Numeric per-file ratchets: filesOver1000, longFunctionsByFile, highComplexityByFile
  for (const [key, label, slack] of [
    ['filesOver1000', `file over ${LIMITS.maxFileLoc} LOC`, 20],
    ['longFunctionsByFile', `outer functions >= ${LIMITS.maxFnLoc} LOC`, 0],
    ['highComplexityByFile', `functions with cyclomatic >= ${LIMITS.maxCyclomatic}`, 0],
  ]) {
    const baseMap = baseline[key] || {};
    const actMap = actual[key] || {};
    for (const [file, val] of Object.entries(actMap)) {
      if (!(file in baseMap)) {
        errors.push(`NEW ${label}: ${file} (${val})`);
      } else if (val > baseMap[file]) {
        errors.push(`REGRESSED ${label}: ${file} grew from ${baseMap[file]} to ${val}`);
      } else if (val < baseMap[file] - slack) {
        stale.push(`STALE ${key} entry for ${file}: dropped ${baseMap[file]} -> ${val} (lower baseline)`);
      }
    }
    for (const file of Object.keys(baseMap)) {
      if (!(file in actMap)) stale.push(`STALE ${key} entry (resolved — remove from baseline): ${file}`);
    }
  }

  return { errors, stale };
}

/**
 * What --update-baseline may write. Lowering a count is always allowed. Raising
 * one (a new entry, or a larger number) needs a written reason.
 * @returns {{ ok: boolean, raises: string[] }}
 */
export function planBaselineUpdate(actual, baseline, reason = '') {
  const { errors: raises } = diffAgainstBaseline(actual, baseline);
  return { ok: raises.length === 0 || Boolean(reason), raises };
}

/** Append one accepted raise to the side's raises file, which is reviewed like any other change. */
export function recordRaise(raisesPath, { date, reason, raises }) {
  const log = fs.existsSync(raisesPath) ? JSON.parse(fs.readFileSync(raisesPath, 'utf8')) : [];
  log.push({ date, reason, raises });
  fs.writeFileSync(raisesPath, JSON.stringify(log, null, 2) + '\n', 'utf8');
}

// CLI mode: node scripts/architecture-check.mjs [backend|frontend|all] [--update-baseline [--allow-raise "<reason>"]]
const invoked = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invoked) {
  const update = process.argv.includes('--update-baseline');
  const raiseAt = process.argv.indexOf('--allow-raise');
  const reason = raiseAt === -1 ? '' : String(process.argv[raiseAt + 1] || '').trim();
  if (raiseAt !== -1 && reason.length < 10) {
    console.error('--allow-raise needs a reason of at least 10 characters, in quotes.');
    process.exit(1);
  }
  const sideArg = process.argv.find(a => a === 'backend' || a === 'frontend') || 'all';
  const sides = sideArg === 'all' ? ['backend', 'frontend'] : [sideArg];
  let failed = false;

  for (const side of sides) {
    const baselinePath = side === 'backend'
      ? path.join(REPO_ROOT, 'backend', 'src', 'architecture.baseline.json')
      : path.join(REPO_ROOT, 'frontend', 'src', '__guards__', 'architecture.baseline.json');
    const actual = scanSide(side, REPO_ROOT);
    if (update) {
      const plan = planBaselineUpdate(actual, JSON.parse(fs.readFileSync(baselinePath, 'utf8')), reason);
      if (!plan.ok) {
        failed = true;
        console.error(`[architecture:${side}] not updated: ${plan.raises.length} entries would be raised. Fix them, or rerun with --allow-raise "<reason>":`);
        for (const raise of plan.raises.slice(0, 30)) console.error('  -', raise);
        continue;
      }
      if (plan.raises.length) {
        recordRaise(baselinePath.replace(/baseline\.json$/, 'raises.json'), { date: new Date().toISOString().slice(0, 10), reason, raises: plan.raises });
      }
      fs.writeFileSync(baselinePath, JSON.stringify(actual, null, 2) + '\n', 'utf8');
      console.log(`Updated ${path.relative(REPO_ROOT, baselinePath)}:`, {
        wrongWay: actual.wrongWayEdges.length,
        cycleFiles: actual.cycleFiles.length,
        over1000: Object.keys(actual.filesOver1000).length,
        longFns: Object.keys(actual.longFunctionsByFile).length,
        highCc: Object.keys(actual.highComplexityByFile).length,
        brittleTests: actual.brittleSourceTests.length,
      });
    } else {
      const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
      const { errors, stale } = diffAgainstBaseline(actual, baseline);
      if (errors.length || stale.length) {
        failed = true;
        console.error(`[architecture:${side}] ${errors.length} violations, ${stale.length} stale baseline entries:`);
        for (const e of [...errors, ...stale].slice(0, 30)) console.error('  -', e);
      } else {
        console.log(`[architecture:${side}] OK`);
      }
    }
  }
  process.exit(failed ? 1 : 0);
}
