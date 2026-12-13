import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import sqlite3 from 'sqlite3';
import { initializeLearningSchema } from '../../models/database/learningSchema.js';
import { LearningCoordinator } from './LearningCoordinator.js';
import { executeWithLearning, getActivePromotedGuidance, invalidatePromotedGuidance, invalidateReadOnlyCache } from './learningRuntime.js';
import { SelfImprovementEngine } from './SelfImprovementEngine.js';
import { normalizePatchPath, verifyPatchInSandbox } from './WorktreeVerifier.js';

let db, coordinator, engine, now, tempDirs;
const DAY = 86400000;
const USER = 'account-alpha';
const OTHER = 'account-beta';

async function runSql(conn, sql, args = []) {
  return new Promise((resolve, reject) => conn.run(sql, args, err => (err ? reject(err) : resolve())));
}

async function expose(user, proposal, execution) {
  const work = await coordinator.work(user, 'agent', execution, 'completed');
  await coordinator.append(user, work.id, { eventKey: 'shown:' + execution, type: 'exposure',
    capability: 'prompt:' + proposal.id, occurredAt: now });
}

async function seedFullOperationalTables(conn) {
  const ddls = [
    `CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL, system_prompt TEXT, created_by TEXT NOT NULL, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE IF NOT EXISTS agent_memory (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, user_id TEXT NOT NULL, memory_type TEXT NOT NULL, content TEXT NOT NULL, relevance_score REAL DEFAULT 1.0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE IF NOT EXISTS agent_executions (id TEXT PRIMARY KEY, agent_id TEXT, agent_name TEXT, user_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'completed', start_time DATETIME, end_time DATETIME, model TEXT)`,
    `CREATE TABLE IF NOT EXISTS agent_tool_executions (id TEXT PRIMARY KEY, execution_id TEXT NOT NULL, tool_name TEXT NOT NULL, tool_call_id TEXT, start_time DATETIME, end_time DATETIME, status TEXT NOT NULL, input JSON, output JSON, error TEXT)`,
    `CREATE TABLE IF NOT EXISTS workflows (id TEXT PRIMARY KEY, workflow_data TEXT NOT NULL, user_id TEXT NOT NULL, status TEXT DEFAULT 'stopped', updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)`,
    `CREATE TABLE IF NOT EXISTS workflow_executions (id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, workflow_name TEXT, user_id TEXT NOT NULL, start_time DATETIME, end_time DATETIME, status TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS node_executions (id TEXT PRIMARY KEY, execution_id TEXT NOT NULL, node_id TEXT NOT NULL, start_time DATETIME, end_time DATETIME, status TEXT NOT NULL, input JSON, output JSON, error TEXT)`,
    `CREATE TABLE IF NOT EXISTS llm_calls (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, execution_id TEXT, origin TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0, cache_read_tokens INTEGER DEFAULT 0, cost_usd REAL DEFAULT 0, duration_ms INTEGER DEFAULT 0, status TEXT NOT NULL DEFAULT 'ok', ts DATETIME)`,
  ];
  for (const ddl of ddls) await runSql(conn, ddl);
}

beforeEach(async () => {
  tempDirs = [];
  invalidateReadOnlyCache();
  db = await new Promise((resolve, reject) => {
    const c = new sqlite3.Database(':memory:', e => (e ? reject(e) : resolve(c)));
  });
  await initializeLearningSchema(db);
  await seedFullOperationalTables(db);
  now = Date.parse('2026-12-06T12:00:00.000Z');
  coordinator = new LearningCoordinator(db, { clock: () => now });
  engine = new SelfImprovementEngine(coordinator);
});

afterEach(async () => {
  invalidateReadOnlyCache();
  await coordinator.queue;
  await new Promise(resolve => db.close(resolve));
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('SelfAuthoringForge, TraceEvidenceExtractor, and WorktreeVerifier', () => {
  it('mines duplicate read-only tool traces, verifies cache_read_only, isolates users, and invalidates on revert', async () => {
    // Seed 12 web_scrape calls for USER where 4 inputs repeat 3x each (67% duplicate rate)
    for (let i = 0; i < 12; i++) {
      const execId = `exec-cache-${i}`;
      const startIso = new Date(now - (12 - i) * 1000).toISOString();
      const endIso = new Date(now - (12 - i) * 1000 + 600).toISOString();
      await runSql(db, 'INSERT INTO agent_executions(id,user_id,status,start_time,end_time) VALUES(?,?,?,?,?)', [execId, USER, 'completed', startIso, endIso]);
      await runSql(
        db,
        'INSERT INTO agent_tool_executions(id,execution_id,tool_name,start_time,end_time,status,input,output) VALUES(?,?,?,?,?,?,?,?)',
        [`ate-${i}`, execId, 'web_scrape', startIso, endIso, 'completed', JSON.stringify({ url: `https://example.com/page-${i % 4}` }), JSON.stringify({ success: true, title: `Page ${i % 4}` })]
      );
    }

    const cycle = await engine.runCycle(USER, { maxProposals: 5 });
    const promoted = cycle.proposals.find(p => p.kind === 'policy' && p.patch?.candidate?.action?.type === 'cache_read_only');
    expect(promoted).toBeTruthy();
    expect(promoted.capability).toBe('web_scrape');
    // Tier 0 cache policy auto-applies immediately on verified causal replay
    expect(promoted.state).toBe('promoted');
    expect(promoted.rollback.promotedBy).toBe('auto_tier0');
    expect(promoted.verification.replay.metrics.latencyReductionPct).toBeGreaterThanOrEqual(50);
    expect(promoted.verification.replay.gate.regressions).toBe(0);

    // Live runtime: first call executes, second identical call hits cache (0ms), different user never sees cached value
    let userCalls = 0;
    let otherCalls = 0;
    const args = { url: 'https://example.com/live' };
    const r1 = await executeWithLearning({
      userId: USER, executionId: 'run-1', callId: 'c1', capability: 'web_scrape', args, coordinator,
      execute: async () => ({ success: true, body: `fresh-${++userCalls}` }),
    });
    const r2 = await executeWithLearning({
      userId: USER, executionId: 'run-1', callId: 'c2', capability: 'web_scrape', args, coordinator,
      execute: async () => ({ success: true, body: `fresh-${++userCalls}` }),
    });
    const rOther = await executeWithLearning({
      userId: OTHER, executionId: 'run-other', callId: 'c3', capability: 'web_scrape', args, coordinator,
      execute: async () => ({ success: true, body: `other-${++otherCalls}` }),
    });
    expect(userCalls).toBe(1);
    expect(r1.body).toBe('fresh-1');
    expect(r2.body).toBe('fresh-1');
    expect(otherCalls).toBe(1);
    expect(rOther.body).toBe('other-1');

    // Failing calls are never cached
    let failCalls = 0;
    const failArgs = { url: 'https://example.com/flaky' };
    await executeWithLearning({
      userId: USER, executionId: 'run-2', callId: 'f1', capability: 'web_scrape', args: failArgs, coordinator,
      execute: async () => (++failCalls === 1 ? { success: false, error: 'ETIMEDOUT' } : { success: true, body: 'recovered' }),
    });
    const rFail2 = await executeWithLearning({
      userId: USER, executionId: 'run-2', callId: 'f2', capability: 'web_scrape', args: failArgs, coordinator,
      execute: async () => (++failCalls === 1 ? { success: false, error: 'ETIMEDOUT' } : { success: true, body: 'recovered' }),
    });
    expect(failCalls).toBe(2);
    expect(rFail2.body).toBe('recovered');

    // Revert immediately invalidates cache
    const reverted = await engine.revertProposal(USER, promoted.id, { revision: promoted.revision });
    expect(reverted.restored).toBe(true);
    const rAfterRevert = await executeWithLearning({
      userId: USER, executionId: 'run-3', callId: 'c4', capability: 'web_scrape', args, coordinator,
      execute: async () => ({ success: true, body: `fresh-${++userCalls}` }),
    });
    expect(userCalls).toBe(2);
    expect(rAfterRevert.body).toBe('fresh-2');

    // Impact report captures live cache hits strictly for USER
    const impact = await engine.getImpactReport(USER);
    expect(impact.liveRuntime.cacheHits).toBeGreaterThanOrEqual(1);
    const otherImpact = await engine.getImpactReport(OTHER);
    expect(otherImpact.liveRuntime.cacheHits).toBe(0);
  });

  it('auto-launches Tier 1 orchestrator live canary, injects deterministic guidance, graduates on real savings, and ignores non-orchestrator origins', async () => {
    for (let i = 0; i < 6; i++) {
      await runSql(
        db,
        `INSERT INTO llm_calls(id,user_id,execution_id,origin,provider,model,input_tokens,output_tokens,cache_read_tokens,cost_usd,duration_ms,status,ts)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,'ok',?)`,
        [`llm-${i}`, USER, `exec-llm-${i}`, 'orchestrator', 'anthropic', 'claude-opus', 50000, 1500, 5000, 1.25, 4200, new Date(now - (i + 1) * 3600000).toISOString()]
      );
      // Non-orchestrator origin (workflow_node) must NOT generate fake prompt_patch theater
      await runSql(
        db,
        `INSERT INTO llm_calls(id,user_id,execution_id,origin,provider,model,input_tokens,output_tokens,cache_read_tokens,cost_usd,duration_ms,status,ts)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,'ok',?)`,
        [`llm-wf-${i}`, USER, null, 'workflow_node', 'anthropic', 'claude-opus', 40000, 1000, 0, 1.0, 3000, new Date(now - (i + 1) * 3600000).toISOString()]
      );
    }
    // Seed a huge llm_calls spend for OTHER to ensure USER never sees OTHER's data
    for (let i = 0; i < 5; i++) {
      await runSql(
        db,
        `INSERT INTO llm_calls(id,user_id,execution_id,origin,provider,model,input_tokens,output_tokens,cache_read_tokens,cost_usd,duration_ms,status,ts)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,'ok',?)`,
        [`llm-other-${i}`, OTHER, `exec-other-${i}`, 'orchestrator', 'openai', 'gpt-secret', 900000, 5000, 0, 99.0, 9000, new Date(now - (i + 1) * 3600000).toISOString()]
      );
    }

    const cycle = await engine.runCycle(USER, { maxProposals: 5 });
    const promoted = cycle.proposals.find(p => p.kind === 'prompt_patch');
    expect(promoted).toBeTruthy();
    expect(promoted.state).toBe('promoted');
    expect(promoted.autonomyTier).toBe('tier1_canary');
    expect(promoted.rollback.promotedBy).toBe('auto_tier1_canary');
    expect(promoted.patch.origin).toBe('orchestrator');
    expect(promoted.target_path).toContain('claude-opus');
    expect(promoted.patch.traceIds.length).toBeGreaterThan(0);
    expect(promoted.verification.canary.status).toBe('watching');
    expect(cycle.proposals.some(p => p.patch?.origin === 'workflow_node')).toBe(false);
    expect(cycle.proposals.some(p => p.patch?.model === 'gpt-secret')).toBe(false);

    // Deterministic turn-1 guidance loader returns promoted guidance immediately for USER only
    const activeGuidance = await getActivePromotedGuidance(USER, 'orchestrator', { coordinator });
    expect(activeGuidance).toHaveLength(1);
    expect(activeGuidance[0]).toContain('claude-opus');
    expect(await getActivePromotedGuidance(OTHER, 'orchestrator', { coordinator })).toEqual([]);

    // Simulate 10 real post-promotion orchestrator llm_calls with 25% lower tokens & latency -> canary graduates!
    now += 60000;
    for (let i = 0; i < 10; i++) {
      await runSql(
        db,
        `INSERT INTO llm_calls(id,user_id,execution_id,origin,provider,model,input_tokens,output_tokens,cache_read_tokens,cost_usd,duration_ms,status,ts)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,'ok',?)`,
        [`llm-post-${i}`, USER, `exec-post-${i}`, 'orchestrator', 'anthropic', 'claude-opus', 37000, 1200, 15000, 0.90, 3100, new Date(now + i * 1000).toISOString()]
      );
    }
    expect((await engine.canaryCheckUser(USER)).confirmed).toEqual([]);
    for (let i = 0; i < 10; i++) await expose(USER, promoted, 'exec-post-' + i);
    const canaryCheck = await engine.canaryCheckUser(USER, { llmMinSamples: 10 });
    expect(canaryCheck.confirmed).toContain(promoted.id);
    const graduated = await engine.ownedProposal(promoted.id, USER);
    expect(graduated.verification.verdict).toBe('verified_improvement');
    expect(graduated.verification.canary.status).toBe('confirmed');
    expect(graduated.verification.canary.measured.tokenReductionPct).toBeGreaterThanOrEqual(20);

    // Real confirmed savings appear in impact report
    const impact = await engine.getImpactReport(USER);
    expect(impact.verifiedGains.avgTokenReductionPct).toBeGreaterThanOrEqual(20);

    const flagged = await coordinator.work(USER, 'agent', 'exec-post-0');
    await coordinator.append(USER, flagged.id, { eventKey: 'correction:0', type: 'review',
      capability: 'correction', occurredAt: now, outcome: 'unknown' });
    expect((await engine.canaryCheckUser(USER)).reverted).toEqual([]);
    const pending = await engine.ownedProposal(promoted.id, USER);
    expect(pending.verification.canary).toMatchObject({
      status: 'watching', measured: null, observed: { runs: 9, excludedCorrections: 1 },
    });
    expect(await getActivePromotedGuidance(USER, 'orchestrator', { coordinator })).toEqual(activeGuidance);

    await coordinator.run("UPDATE learning_work SET state='failed' WHERE id=?", [flagged.id]);
    expect((await engine.canaryCheckUser(USER)).reverted).toContain(promoted.id);

    // Revert deletes memory row and clears deterministic guidance
    const memId = graduated.rollback.applyReceipt.memoryId;
    expect((await engine.ownedProposal(graduated.id, USER)).state).toBe('reverted');
    expect(await coordinator.get('SELECT * FROM agent_memory WHERE id=? AND user_id=?', [memId, USER])).toBeUndefined();
    expect(await getActivePromotedGuidance(USER, 'orchestrator', { coordinator })).toEqual([]);
    invalidatePromotedGuidance(USER);
  });

  it('auto-reverts Tier 1 orchestrator canary when live llm_calls regress in tokens or cost', async () => {
    for (let i = 0; i < 5; i++) {
      await runSql(
        db,
        `INSERT INTO llm_calls(id,user_id,execution_id,origin,provider,model,input_tokens,output_tokens,cache_read_tokens,cost_usd,duration_ms,status,ts)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,'ok',?)`,
        [`llm-base-${i}`, USER, `exec-base-${i}`, 'orchestrator', 'anthropic', 'claude-sonnet', 20000, 1000, 8000, 0.40, 2000, new Date(now - (i + 1) * 3600000).toISOString()]
      );
    }
    const cycle = await engine.runCycle(USER, { maxProposals: 3 });
    const canaryProp = cycle.proposals.find(p => p.kind === 'prompt_patch');
    expect(canaryProp?.state).toBe('promoted');

    // Post-promotion calls jump +40% in tokens and cost -> must auto-revert
    now += 60000;
    for (let i = 0; i < 10; i++) {
      await runSql(
        db,
        `INSERT INTO llm_calls(id,user_id,execution_id,origin,provider,model,input_tokens,output_tokens,cache_read_tokens,cost_usd,duration_ms,status,ts)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,'ok',?)`,
        [`llm-reg-${i}`, USER, `exec-reg-${i}`, 'orchestrator', 'anthropic', 'claude-sonnet', 30000, 2000, 1000, 0.75, 3500, new Date(now + i * 1000).toISOString()]
      );
    }
    for (let i = 0; i < 10; i++) await expose(USER, canaryProp, 'exec-reg-' + i);
    const check = await engine.canaryCheckUser(USER, { llmMinSamples: 10 });
    expect(check.reverted).toContain(canaryProp.id);
    const after = await engine.ownedProposal(canaryProp.id, USER);
    expect(after.state).toBe('reverted');
    expect(after.rollback.revertReason).toBe('measured_llm_regression');
    expect(await getActivePromotedGuidance(USER, 'orchestrator', { coordinator })).toEqual([]);
  });

  it('mines failing workflow nodes, authors and verifies workflow_patch, applies to owned workflow, and restores byte-exact JSON on revert', async () => {
    const originalWorkflow = JSON.stringify({
      name: 'Daily Digest Flow',
      nodes: [
        { id: 'n-fetch', type: 'http_request', data: { label: 'Fetch Feed', url: 'https://example.com' } },
        { id: 'n-save', type: 'write_file', data: { label: 'Save Digest' } },
      ],
      edges: [{ source: 'n-fetch', target: 'n-save' }],
    });
    await runSql(db, 'INSERT INTO workflows(id,workflow_data,user_id,status) VALUES(?,?,?,?)', ['wf-1', originalWorkflow, USER, 'active']);

    // Seed learning_events + node_executions for node:n-fetch
    for (let i = 0; i < 8; i++) {
      const execId = `wexec-${i}`;
      const failed = i < 5;
      const ts = new Date(now - (8 - i) * 60000).toISOString();
      const endTs = new Date(now - (8 - i) * 60000 + 300).toISOString();
      await runSql(db, 'INSERT INTO workflow_executions(id,workflow_id,workflow_name,user_id,start_time,end_time,status) VALUES(?,?,?,?,?,?,?)', [execId, 'wf-1', 'Daily Digest Flow', USER, ts, endTs, failed ? 'failed' : 'completed']);
      await runSql(db, 'INSERT INTO node_executions(id,execution_id,node_id,start_time,end_time,status,input,output,error) VALUES(?,?,?,?,?,?,?,?,?)', [`ne-${i}`, execId, 'n-fetch', ts, endTs, failed ? 'failed' : 'completed', '{}', failed ? null : '{"ok":true}', failed ? 'ETIMEDOUT' : null]);
      const w = await coordinator.work(USER, 'workflow', execId);
      await coordinator.append(USER, w.id, {
        eventKey: `node-ev-${i}`,
        type: 'tool_outcome',
        capability: 'node:n-fetch',
        outcome: failed ? 'failed' : 'succeeded',
        errorKind: failed ? 'timeout' : null,
        occurredAt: now - (8 - i) * 60000,
        payload: { attempts: 1, durationMs: 300 },
      });
    }

    const cycle = await engine.runCycle(USER, { maxProposals: 5 });
    const wfProp = cycle.proposals.find(p => p.kind === 'workflow_patch');
    expect(wfProp).toBeTruthy();
    expect(wfProp.state).toBe('verified');
    expect(wfProp.patch.workflowId).toBe('wf-1');
    expect(wfProp.patch.nodeId).toBe('n-fetch');

    // Promote mutates workflow_data with learningResilience config
    const promoted = await engine.promoteProposal(USER, wfProp.id, { revision: wfProp.revision, candidateHash: wfProp.candidate_hash });
    const updatedRow = await coordinator.get('SELECT workflow_data FROM workflows WHERE id=? AND user_id=?', ['wf-1', USER]);
    const updatedJson = JSON.parse(updatedRow.workflow_data);
    expect(updatedJson.nodes[0].data.learningResilience.retryOnFailure).toBe(true);
    expect(updatedJson.nodes[0].data.learningResilience.maxRetries).toBe(1);

    // Revert restores exact original workflow_data byte-for-byte
    await engine.revertProposal(USER, promoted.id, { revision: promoted.revision });
    const restoredRow = await coordinator.get('SELECT workflow_data FROM workflows WHERE id=? AND user_id=?', ['wf-1', USER]);
    expect(restoredRow.workflow_data).toBe(originalWorkflow);
  });

  it('runs real Vitest verification inside an isolated sandbox, blocks failing patches, and applies/reverts verified code_patch cleanly', async () => {
    // Reject disallowed paths
    expect(normalizePatchPath('../escape.js')).toBeNull();
    expect(normalizePatchPath('backend/src/routes/Middleware.js')).toBeNull();
    expect(normalizePatchPath('.env')).toBeNull();
    expect(normalizePatchPath('backend/src/services/learning/sample.js')).toBe('backend/src/services/learning/sample.js');

    // Build a minimal isolated repo fixture sharing the workspace's node_modules
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnt-forge-repo-'));
    tempDirs.push(repoDir);
    fs.mkdirSync(path.join(repoDir, 'backend', 'src', 'services'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ type: 'module' }));
    const originalCode = 'export function fastSum(nums) {\n  let total = 0;\n  for (const n of nums) total += n;\n  return total;\n}\n';
    const targetFile = path.join(repoDir, 'backend', 'src', 'services', 'mathFixture.js');
    fs.writeFileSync(targetFile, originalCode, 'utf8');

    const workspaceNodeModules = path.resolve(process.cwd(), 'node_modules');
    fs.symlinkSync(workspaceNodeModules, path.join(repoDir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');

    const passingTest = [
      "import { describe, it, expect } from 'vitest';",
      "import { fastSum } from '../backend/src/services/mathFixture.js';",
      "describe('mathFixture', () => { it('sums numbers', () => { expect(fastSum([2, 3, 5])).toBe(10); }); });",
    ].join('\n');

    const failingTest = [
      "import { describe, it, expect } from 'vitest';",
      "import { fastSum } from '../backend/src/services/mathFixture.js';",
      "describe('mathFixture', () => { it('fails on wrong expectation', () => { expect(fastSum([2, 3])).toBe(999); }); });",
    ].join('\n');

    // 1. Failing patch is rejected in sandbox and original repo stays untouched
    const repoEngine = new SelfImprovementEngine(coordinator, { repoRoot: repoDir, allowRepoWrite: true });
    const badProp = await repoEngine.submitProposal(USER, {
      kind: 'code_patch',
      title: 'Broken mathFixture change',
      capability: 'math_helper',
      targetPath: 'backend/src/services/mathFixture.js',
      diffSummary: 'Attempt a change whose verification test fails.',
      patch: {
        edits: [{ path: 'backend/src/services/mathFixture.js', search: 'let total = 0;', replace: 'let total = 1;' }],
        generatedFiles: [{ path: 'tests/mathFixture.spec.js', content: failingTest }],
      },
    });
    expect(badProp.state).toBe('rejected');
    expect(badProp.verification.verdict).toBe('verifier_failed');
    expect(fs.readFileSync(targetFile, 'utf8')).toBe(originalCode);
    await expect(repoEngine.promoteProposal(USER, badProp.id, { revision: badProp.revision, candidateHash: badProp.candidate_hash }))
      .rejects.toThrow('proposal_not_verified');

    // 2. Passing patch verifies in isolated sandbox (real Vitest!), promotes atomically, and reverts byte-exact
    const goodProp = await repoEngine.submitProposal(USER, {
      kind: 'code_patch',
      title: 'Optimize fastSum with reduce',
      capability: 'math_helper',
      targetPath: 'backend/src/services/mathFixture.js',
      diffSummary: 'Simplify fastSum while passing isolated Vitest verification.',
      patch: {
        edits: [{
          path: 'backend/src/services/mathFixture.js',
          search: 'let total = 0;\n  for (const n of nums) total += n;\n  return total;',
          replace: 'return nums.reduce((acc, n) => acc + n, 0);',
        }],
        generatedFiles: [{ path: 'tests/mathFixture.spec.js', content: passingTest }],
      },
    });
    expect(goodProp.state).toBe('verified');
    expect(goodProp.verification.externalCheck.passed).toBe(true);
    expect(goodProp.verification.externalCheck.passedTests).toBeGreaterThanOrEqual(1);
    // Verification never mutated repoDir
    expect(fs.readFileSync(targetFile, 'utf8')).toBe(originalCode);
    expect(fs.existsSync(path.join(repoDir, 'tests', 'mathFixture.spec.js'))).toBe(false);

    // Promote applies both edit and generated test file
    const promoted = await repoEngine.promoteProposal(USER, goodProp.id, { revision: goodProp.revision, candidateHash: goodProp.candidate_hash });
    expect(promoted.state).toBe('promoted');
    expect(fs.readFileSync(targetFile, 'utf8')).toContain('nums.reduce');
    expect(fs.existsSync(path.join(repoDir, 'tests', 'mathFixture.spec.js'))).toBe(true);

    // Revert restores exact original file and removes generated file
    await repoEngine.revertProposal(USER, promoted.id, { revision: promoted.revision });
    expect(fs.readFileSync(targetFile, 'utf8')).toBe(originalCode);
    expect(fs.existsSync(path.join(repoDir, 'tests', 'mathFixture.spec.js'))).toBe(false);

    // Direct sandbox helper returns structured failure on missing repo
    const missingCheck = await verifyPatchInSandbox({ repoRoot: path.join(repoDir, 'does-not-exist') });
    expect(missingCheck.passed).toBe(false);
    expect(missingCheck.reason).toBe('repo_unavailable');
  }, 30000);

  it('supports simultaneous retry + cache policies on one capability and auto-reverts cache policy on latency regression', async () => {
    for (let i = 0; i < 16; i++) {
      const w = await coordinator.work(USER, 'agent', 'dual-' + i);
      await coordinator.append(USER, w.id, {
        eventKey: 'dual-ev-' + i,
        type: 'tool_outcome',
        capability: 'web_scrape',
        outcome: i < 6 ? 'failed' : 'succeeded',
        errorKind: i < 6 ? 'timeout' : null,
        occurredAt: now - 10000 - i * 1000,
        payload: { attempts: 1, durationMs: 250 },
      });
      const execId = 'dual-exec-' + i;
      const startIso = new Date(now - (16 - i) * 1000).toISOString();
      const endIso = new Date(now - (16 - i) * 1000 + 250).toISOString();
      await runSql(db, 'INSERT INTO agent_executions(id,user_id,status,start_time,end_time) VALUES(?,?,?,?,?)', [execId, USER, 'completed', startIso, endIso]);
      await runSql(
        db,
        'INSERT INTO agent_tool_executions(id,execution_id,tool_name,start_time,end_time,status,input,output) VALUES(?,?,?,?,?,?,?,?)',
        ['dual-ate-' + i, execId, 'web_scrape', startIso, endIso, 'completed', JSON.stringify({ url: 'https://example.com/p/' + (i % 3) }), JSON.stringify({ success: true, ok: i % 3 })]
      );
    }

    const cycle = await engine.runCycle(USER, { maxProposals: 6 });
    const pRetry = cycle.proposals.find(p => p.kind === 'policy' && p.patch?.candidate?.action?.type === 'retry_read_only');
    const pCache = cycle.proposals.find(p => p.kind === 'policy' && p.patch?.candidate?.action?.type === 'cache_read_only');
    // Both Tier 0 policies auto-promote simultaneously without overlapping_trial conflict
    expect(pRetry?.state).toBe('promoted');
    expect(pCache?.state).toBe('promoted');

    // Simulate severe post-promotion latency regression (>25% slower than baseline) on cache policy trial
    const cacheTrialId = pCache.rollback.policyLink.trialId;
    now += 60000;
    for (let i = 0; i < 22; i++) {
      const w = await coordinator.work(USER, 'agent', 'slow-post-' + i);
      await coordinator.append(USER, w.id, {
        eventKey: 'slow-post-call-' + i,
        type: 'tool_outcome',
        capability: 'web_scrape',
        outcome: 'succeeded',
        trialId: cacheTrialId,
        occurredAt: now - 1000 + i * 10,
        payload: { attempts: 1, durationMs: 2500, cacheHit: false },
      });
    }
    const canary = await engine.canaryCheckUser(USER, { minimumSamples: 20 });
    expect(canary.reverted).toContain(pCache.id);
    expect((await engine.ownedProposal(pCache.id, USER)).state).toBe('reverted');
    expect((await engine.ownedProposal(pRetry.id, USER)).state).toBe('promoted');
  });

  it('keeps candidate_hash stable across telemetry drift, skips llm:* code_patch fallback, and formats targetPath/cost cleanly', async () => {
    for (let i = 0; i < 6; i++) {
      await runSql(
        db,
        `INSERT INTO llm_calls(id,user_id,execution_id,origin,provider,model,input_tokens,output_tokens,cache_read_tokens,cost_usd,duration_ms,status,ts)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,'ok',?)`,
        [`llm-fmt-${i}`, USER, `exec-fmt-${i}`, 'orchestrator', 'anthropic', 'claude-opus', 40000, 1200, 4000, 1.5, 3200, new Date(now - (i + 1) * 3600000).toISOString()]
      );
      const wLat = await coordinator.work(USER, 'agent', `run-lat-${i}`);
      await coordinator.append(USER, wLat.id, {
        eventKey: `lat-${i}`, occurredAt: now - i * 1000, type: 'tool_outcome', capability: 'execute_shell_command', outcome: 'succeeded',
        payload: { durationMs: 4500 + i * 200 },
      });
      const wCost = await coordinator.work(USER, 'agent', `run-llm-cost-${i}`);
      await coordinator.append(USER, wCost.id, {
        eventKey: `cost-${i}`, occurredAt: now - i * 1000, type: 'tool_outcome', capability: 'llm:orchestrator', outcome: 'succeeded',
        payload: { tokens: 50000, costMicros: 500000 },
      });
    }

    const first = await engine.runCycle(USER, { maxProposals: 6, autoApply: false });
    const promptProp = first.proposals.find(p => p.kind === 'prompt_patch');
    expect(promptProp.target_path).toBe('agent_memory:orchestrator:claude-opus');
    expect(promptProp.diff_summary).toContain('$9.00');
    expect(first.proposals.some(p => p.kind === 'code_patch' && p.capability === 'llm:orchestrator')).toBe(false);

    const codeBefore = first.proposals.find(p => p.kind === 'code_patch' && p.capability === 'execute_shell_command');
    expect(codeBefore).toBeTruthy();

    // Add more telemetry so evidence counters drift — must update in place, NOT duplicate rows
    const wDrift = await coordinator.work(USER, 'agent', 'run-lat-drift');
    await coordinator.append(USER, wDrift.id, {
      eventKey: 'lat-drift', occurredAt: now, type: 'tool_outcome', capability: 'execute_shell_command', outcome: 'succeeded',
      payload: { durationMs: 6200 },
    });
    const second = await engine.runCycle(USER, { maxProposals: 6, autoApply: false });
    const codeAfter = second.proposals.find(p => p.kind === 'code_patch' && p.capability === 'execute_shell_command');
    expect(codeAfter.id).toBe(codeBefore.id);
    expect(codeAfter.candidate_hash).toBe(codeBefore.candidate_hash);
    const allCodePatches = (await engine.listProposals(USER)).filter(p => p.kind === 'code_patch' && p.capability === 'execute_shell_command');
    expect(allCodePatches).toHaveLength(1);
  });

  it('ignores and supersedes legacy synthetic prompt_patch rows so Impact reports stay honest', async () => {
    const legacyVerification = JSON.stringify({
      verifiedAt: now - 10000,
      verdict: 'verified_improvement',
      replay: { metrics: { tokenReductionPct: 35, latencyReductionPct: 35 }, gate: { regressions: 0 } },
    });
    await runSql(
      db,
      `INSERT INTO learning_proposals(id,user_id,kind,title,capability,target_path,diff_summary,patch_json,candidate_hash,state,verification_json,created_at,updated_at)
       VALUES('legacy-synth-1',?,'prompt_patch','Old synthetic prompt patch','llm:goal_task','agent_memory:orchestrator:goal_task','Old synthetic','{}','legacy-hash-1','verified',?,?,?)`,
      [USER, legacyVerification, now - 10000, now - 10000]
    );

    // Even before runCycle, getImpactReport ignores legacy un-modeled synthetic prompt_patch replay numbers
    const impactBefore = await engine.getImpactReport(USER);
    expect(impactBefore.verifiedGains.avgTokenReductionPct).toBe(0);
    expect(impactBefore.verifiedGains.avgLatencyReductionPct).toBe(0);

    // runCycle supersedes legacy synthetic rows into rejected
    await engine.runCycle(USER, { maxProposals: 5 });
    const legacyAfter = await engine.ownedProposal('legacy-synth-1', USER);
    expect(legacyAfter.state).toBe('rejected');
    expect(legacyAfter.verification.verdict).toBe('superseded_synthetic');
  });
});
