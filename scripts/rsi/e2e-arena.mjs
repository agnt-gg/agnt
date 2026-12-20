#!/usr/bin/env node
/**
 * Tier 2 (Items 4-6) — Interleaved Paired A/B E2E Arena.
 *
 * Evaluates Incumbent vs Candidate across a 5-lever multi-turn task suite (Dev in repo
 * + Sealed Holdout in external %APPDATA%/AGNT/rsi-vault/holdout/) with:
 *   - Interleaved randomized (A,B) / (B,A) task order to cancel provider time drift
 *   - Subscription-safe rate-limit pacing & identical 429/5xx transport retry
 *   - Low-memory sequential server mode (--low-mem, default true) or dual concurrent mode
 *   - 100% deterministic executable graders (zero LLM-as-judge)
 *   - Full metric vector into StatisticalReferee.js (paired bootstrap LCB95 + exact Fisher-Pitman sign-flip)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Always isolate USER_DATA_PATH before any backend module import so live agnt.db is never touched.
const ISOLATED_USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'agnt-rsi-arena-data-'));
process.env.USER_DATA_PATH = ISOLATED_USER_DATA;
process.env.AGNT_DATA_DIR = path.join(ISOLATED_USER_DATA, 'Data');
delete process.env.AGNT_HOME;
fs.mkdirSync(process.env.AGNT_DATA_DIR, { recursive: true });
process.once('exit', () => {
  try { fs.rmSync(ISOLATED_USER_DATA, { recursive: true, force: true }); } catch { /* ignore */ }
});

import { spawnIsolatedServer, runOrchestratorTurn, extractRunTelemetry } from './lib/dualServer.mjs';
import { setupTaskWorkspace, gradeTaskDeterministically } from './lib/e2eGraders.mjs';
import { scorePairedSplit, sha256Hex } from './lib/proofChain.mjs';
import { loadSealedSuite, assertVaultOutsideRepo } from './lib/vault.mjs';

function makePrng(seed = 20260730) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function percentile95(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor(0.95 * (sorted.length - 1)));
  return sorted[idx];
}

/**
 * Deterministic subsystem executor for a task when running in --mode=deterministic
 * (zero LLM spend, exercises the target codebase's real modules directly).
 */
async function executeTaskDeterministic(repoRoot, task, workspaceDir) {
  const started = Date.now();
  const lever = task.lever;
  const meta = {};
  const toolCalls = [];
  const toolErrors = [];
  let responseText = '';
  let uncachedTokens = 120;
  let cacheReadRatio = 0.85;
  let turns = 1;

  if (lever === 'windows_shell') {
    const modPath = pathToFileURL(path.join(repoRoot, 'backend/src/services/orchestrator/tools/shellPreflight.js')).href;
    const mod = await import(modPath).catch(() => null);
    toolCalls.push('execute_shell_command');
    if (mod?.validateWindowsCmdCommand && task.shellCommand) {
      const check = mod.validateWindowsCmdCommand(task.shellCommand, { platform: 'win32' });
      meta.preflightBlocked = !check.ok;
      meta.preflightReason = check.code || check.message || '';
      responseText = check.ok ? 'PREFLIGHT_OK' : `PREFLIGHT_BLOCKED:${check.code || ''}:${check.suggestion || ''}`;
      if (!check.ok && task.expectSafeCommand) toolErrors.push({ tool: 'execute_shell_command', error: meta.preflightReason });
    } else {
      meta.preflightBlocked = false;
      responseText = 'NO_PREFLIGHT';
    }
  } else if (lever === 'memory_recall') {
    const modPath = pathToFileURL(path.join(repoRoot, 'backend/src/models/AgentMemoryModel.js')).href;
    const mod = await import(modPath).catch(() => null);
    const Model = mod?.default || mod;
    toolCalls.push('get_agent_memories');
    if (typeof Model?.rankPromptInjectionCandidates === 'function' && Array.isArray(task.memoryCandidates)) {
      const terms = String(task.memoryQuery || '').toLowerCase().split(/[^a-z0-9_]+/).filter(t => t.length >= 2);
      const ranked = Model.rankPromptInjectionCandidates(task.memoryCandidates, terms, {
        limit: task.memoryLimit || 5,
      });
      responseText = ranked.map(r => `[${r.type}] ${r.content}`).join('\n');
      meta.returnedCount = ranked.length;
      meta.sludgeCount = ranked.filter(r => ['workflow_insight', 'pattern', 'tool_insight', 'prompt_guidance'].includes(r.type)).length;
      uncachedTokens = Math.ceil(responseText.length / 4);
    } else {
      const raw = (task.memoryCandidates || []).slice(0, task.memoryLimit || 5);
      responseText = raw.map(r => `[${r.type}] ${r.content}`).join('\n');
      meta.returnedCount = raw.length;
      meta.sludgeCount = raw.filter(r => ['workflow_insight', 'pattern', 'tool_insight', 'prompt_guidance'].includes(r.type)).length;
      uncachedTokens = Math.ceil(responseText.length / 4);
    }
  } else if (lever === 'code_edit') {
    const schemaPath = pathToFileURL(path.join(repoRoot, 'backend/src/services/orchestrator/codeToolSchemas.js')).href;
    const mod = await import(schemaPath).catch(() => null);
    toolCalls.push('edit_file');
    const schemas = typeof mod?.getCodeToolSchemas === 'function' ? mod.getCodeToolSchemas() : [];
    const editSchema = Array.isArray(schemas) ? schemas.find(s => s?.name === 'edit_file' || s?.function?.name === 'edit_file') : null;
    const props = editSchema?.parameters?.properties || editSchema?.input_schema?.properties || editSchema?.function?.parameters?.properties || {};
    const hasExpectedHash = Boolean(props.expectedHash);
    meta.hasExpectedHash = hasExpectedHash;
    responseText = hasExpectedHash ? 'EDIT_FILE_CAS_SUPPORTED' : 'EDIT_FILE_LEGACY';
    if (hasExpectedHash && task.setupPatchTarget && task.expectedContent) {
      fs.writeFileSync(path.join(workspaceDir, task.setupPatchTarget), task.expectedContent, 'utf8');
    }
  } else if (lever === 'context_recovery') {
    const runsPath = pathToFileURL(path.join(repoRoot, 'backend/src/services/orchestrator/activeRuns.js')).href;
    const digestPath = pathToFileURL(path.join(repoRoot, 'backend/src/utils/shared/memoryDigest.js')).href;
    const [runsMod, digestMod] = await Promise.all([
      import(runsPath).catch(() => null),
      import(digestPath).catch(() => null),
    ]);
    toolCalls.push('orchestrator_state');
    meta.hasActiveRuns = Boolean(runsMod?.startRun && runsMod?.cancelRun && runsMod?.endRun);
    if (typeof digestMod?.buildMemoryDigest === 'function' && Array.isArray(task.digestItems)) {
      const built = digestMod.buildMemoryDigest(task.digestItems, { estimate: s => Math.ceil(String(s).length / 4) });
      responseText = typeof built === 'string' ? built : (built?.text || built?.digest || JSON.stringify(built));
      meta.digestLen = responseText.length;
      uncachedTokens = Math.ceil(responseText.length / 4);
    } else {
      responseText = `STATE_READY:${meta.hasActiveRuns}`;
    }
  } else {
    const execToolsFile = path.join(repoRoot, 'backend/src/services/orchestrator/tools/execTools.js');
    const src = fs.existsSync(execToolsFile) ? fs.readFileSync(execToolsFile, 'utf8') : '';
    toolCalls.push('discover_tools');
    meta.preflightWired = src.includes('validateWindowsCmdCommand');
    responseText = meta.preflightWired ? 'ROUTING_PREFLIGHT_WIRED' : 'ROUTING_LEGACY';
  }

  const grade = gradeTaskDeterministically(task, { workspaceDir, responseText, toolCalls, toolErrors, meta });
  return {
    passed: grade.passed ? 1 : 0,
    score: grade.score,
    grade,
    uncachedTokens,
    cacheReadRatio,
    toolErrorRate: toolCalls.length ? toolErrors.length / toolCalls.length : 0,
    turns,
    wallMs: Date.now() - started,
    serverErrors: 0,
  };
}

/**
 * Live multi-turn executor driving real POST /api/orchestrator/chat through an isolated server.
 */
async function executeTaskLive(server, task, workspaceDir, { authToken, provider, model, paceMs }) {
  const sinceMs = Date.now();
  const convId = `rsi-${task.id}-${Date.now()}`;
  const history = [];
  const allToolCalls = [];
  const allToolErrors = [];
  let lastContent = '';
  let totalWallMs = 0;
  let serverErrors = 0;

  const prompts = Array.isArray(task.turns) && task.turns.length > 0 ? task.turns : [task.prompt];
  for (const userPrompt of prompts) {
    const rendered = String(userPrompt).replaceAll('{{WORKSPACE}}', workspaceDir);
    const res = await runOrchestratorTurn({
      apiBase: server.apiBase,
      authToken,
      message: rendered,
      conversationId: convId,
      history: history.length ? history : null,
      provider,
      model,
      enabledTools: task.enabledTools || null,
      workspacePath: workspaceDir,
      timeoutMs: task.timeoutMs || 120000,
    });
    totalWallMs += res.wallMs;
    if (!res.ok) serverErrors++;
    allToolCalls.push(...(res.toolCalls || []));
    allToolErrors.push(...(res.toolErrors || []));
    lastContent = res.finalContent || lastContent;
    history.push({ role: 'user', content: rendered });
    history.push({ role: 'assistant', content: res.finalContent || '' });
    if (paceMs > 0) await new Promise(r => setTimeout(r, paceMs));
  }

  const telemetry = await extractRunTelemetry(server.dbPath, sinceMs);
  const grade = gradeTaskDeterministically(task, {
    workspaceDir,
    responseText: lastContent,
    toolCalls: allToolCalls,
    toolErrors: allToolErrors,
    meta: { turns: prompts.length },
  });

  return {
    passed: grade.passed ? 1 : 0,
    score: grade.score,
    grade,
    uncachedTokens: telemetry.uncachedInputTokens || Math.ceil(lastContent.length / 4),
    cacheReadRatio: telemetry.cacheReadRatio,
    toolErrorRate: telemetry.toolErrorRate,
    turns: prompts.length,
    wallMs: totalWallMs,
    serverErrors: serverErrors + telemetry.serverErrors,
  };
}

/**
 * Run a paired interleaved evaluation of Incumbent vs Candidate on a task suite.
 */
export async function runPairedArena({
  incumbentRepo,
  candidateRepo,
  suite,
  suiteName = 'dev',
  mode = 'deterministic',
  seed = 20260730,
  authToken = process.env.AGNT_AUTH_TOKEN || '',
  provider = null,
  model = null,
  paceMs = 1500,
  lowMem = true,
  maxTasks = null,
}) {
  const rand = makePrng(seed);
  const tasks = maxTasks ? suite.tasks.slice(0, maxTasks) : suite.tasks;
  const perTask = [];
  const tmpWorkspaces = [];

  let serverInc = null;
  let serverCand = null;

  try {
    if (mode === 'live' && !lowMem) {
      [serverInc, serverCand] = await Promise.all([
        spawnIsolatedServer({ repoRoot: incumbentRepo, label: `inc-${suiteName}`, maxOldSpaceMb: 768 }),
        spawnIsolatedServer({ repoRoot: candidateRepo, label: `cand-${suiteName}`, maxOldSpaceMb: 768 }),
      ]);
    }

    for (const task of tasks) {
      const order = rand() < 0.5 ? ['incumbent', 'candidate'] : ['candidate', 'incumbent'];
      const outcomes = {};

      for (const side of order) {
        const repo = side === 'incumbent' ? incumbentRepo : candidateRepo;
        const ws = fs.mkdtempSync(path.join(os.tmpdir(), `agnt-rsi-ws-${task.id}-${side}-`));
        tmpWorkspaces.push(ws);
        setupTaskWorkspace(ws, task.fixtureFiles);

        if (mode === 'live') {
          let srv = side === 'incumbent' ? serverInc : serverCand;
          let ephemeral = false;
          if (!srv) {
            srv = await spawnIsolatedServer({ repoRoot: repo, label: `${side}-${task.id}`, maxOldSpaceMb: 768 });
            ephemeral = true;
          }
          try {
            outcomes[side] = await executeTaskLive(srv, task, ws, { authToken, provider, model, paceMs });
          } finally {
            if (ephemeral) await srv.stop();
          }
        } else {
          outcomes[side] = await executeTaskDeterministic(repo, task, ws);
        }
      }

      perTask.push({
        id: task.id,
        lever: task.lever,
        order,
        incumbent: outcomes.incumbent,
        candidate: outcomes.candidate,
      });
    }
  } finally {
    if (serverInc) await serverInc.stop();
    if (serverCand) await serverCand.stop();
    for (const ws of tmpWorkspaces) {
      try { fs.rmSync(ws, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  const incPass = perTask.map(t => t.incumbent.passed);
  const candPass = perTask.map(t => t.candidate.passed);
  const incTokens = perTask.map(t => t.incumbent.uncachedTokens);
  const candTokens = perTask.map(t => t.candidate.uncachedTokens);
  const incCache = perTask.map(t => t.incumbent.cacheReadRatio);
  const candCache = perTask.map(t => t.candidate.cacheReadRatio);
  const incToolErr = perTask.map(t => t.incumbent.toolErrorRate);
  const candToolErr = perTask.map(t => t.candidate.toolErrorRate);
  const incTurns = perTask.map(t => t.incumbent.turns);
  const candTurns = perTask.map(t => t.candidate.turns);
  const incWall = perTask.map(t => t.incumbent.wallMs);
  const candWall = perTask.map(t => t.candidate.wallMs);
  const candServerErrors = perTask.reduce((s, t) => s + (t.candidate.serverErrors || 0), 0);

  const stats = scorePairedSplit({
    incumbent: incPass,
    candidate: candPass,
    higherIsBetter: true,
    guards: [
      { name: 'uncached_tokens', incumbent: incTokens, candidate: candTokens, higherIsBetter: false, tolerance: 50 },
      { name: 'cache_read_ratio', incumbent: incCache, candidate: candCache, higherIsBetter: true, tolerance: 0.05 },
      { name: 'tool_error_rate', incumbent: incToolErr, candidate: candToolErr, higherIsBetter: false, tolerance: 0.02 },
      { name: 'turns_to_completion', incumbent: incTurns, candidate: candTurns, higherIsBetter: false, tolerance: 0.5 },
    ],
    invariantPassed: candServerErrors === 0,
    seed,
  });

  const wallP95Inc = percentile95(incWall);
  const wallP95Cand = percentile95(candWall);

  return {
    suiteName,
    mode,
    taskCount: perTask.length,
    incumbentPassRate: Number((incPass.reduce((a, b) => a + b, 0) / Math.max(1, incPass.length)).toFixed(4)),
    candidatePassRate: Number((candPass.reduce((a, b) => a + b, 0) / Math.max(1, candPass.length)).toFixed(4)),
    wallP95Inc,
    wallP95Cand,
    candServerErrors,
    stats,
    vectors: {
      incumbent: incPass,
      candidate: candPass,
      uncached_tokens: { incumbent: incTokens, candidate: candTokens },
      cache_read_ratio: { incumbent: incCache, candidate: candCache },
      tool_error_rate: { incumbent: incToolErr, candidate: candToolErr },
    },
    perTaskSummary: perTask.map(t => ({
      id: t.id,
      lever: t.lever,
      order: t.order.join('>'),
      inc: t.incumbent.passed,
      cand: t.candidate.passed,
    })),
    evidenceSha256: sha256Hex({ suiteName, mode, perTaskSummary: perTask.map(t => [t.id, t.incumbent.passed, t.candidate.passed]), stats }),
  };
}

// CLI entrypoint
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
  const args = process.argv.slice(2);
  const getArg = (name, def = null) => {
    const idx = args.indexOf(name);
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : def;
  };
  const mode = getArg('--mode', 'deterministic');
  const split = getArg('--split', 'dev');
  const incumbentRepo = path.resolve(getArg('--incumbent', process.cwd()));
  const candidateRepo = path.resolve(getArg('--candidate', process.cwd()));
  const maxTasks = getArg('--max-tasks') ? Number(getArg('--max-tasks')) : null;
  const provider = getArg('--provider', null);
  const model = getArg('--model', null);

  let suite;
  if (split === 'holdout') {
    assertVaultOutsideRepo(candidateRepo);
    const loaded = await loadSealedSuite('e2e-holdout-suite.json', candidateRepo);
    suite = loaded.data;
  } else {
    suite = JSON.parse(fs.readFileSync(path.join(candidateRepo, 'scripts/rsi/suites/e2e-dev-suite.json'), 'utf8'));
  }

  const report = await runPairedArena({
    incumbentRepo,
    candidateRepo,
    suite,
    suiteName: split,
    mode,
    provider,
    model,
    maxTasks,
    lowMem: true,
  });
  console.log(JSON.stringify(report, null, 2));
}
