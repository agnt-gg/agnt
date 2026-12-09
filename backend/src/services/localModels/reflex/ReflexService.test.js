import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ReflexService } from './ReflexService.js';
import { scrubReflexText, scrubToolCalls } from './ReflexScrubber.js';
import { ReflexEngram } from './ReflexEngram.js';
import { resolveDefaultBinaryPath } from './ReflexBinary.js';

const tempDirs = [];
const services = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnt-reflex-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (services.length) {
    await services.pop().stop().catch(() => {});
  }
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('ReflexScrubber', () => {
  it('redacts sensitive patterns and cleans tool arguments', () => {
    const cleaned = scrubReflexText('call with sk-abcdefghijklmnopqrstuvwxyz and dev@example.com');
    expect(cleaned).toContain('[REDACTED_KEY]');
    expect(cleaned).toContain('[EMAIL]');
    expect(cleaned).not.toContain('dev@example.com');

    const tools = scrubToolCalls([
      { name: 'read_file', args: { path: 'a.js', _internal: true, token: 'Bearer abcdef1234567890' } },
    ]);
    expect(tools).toEqual([{ name: 'read_file', args: { path: 'a.js', token: 'Bearer [REDACTED]' } }]);
  });
});

describe('ReflexEngram', () => {
  it('stores, looks up, indexes directories, and round-trips shards', () => {
    const dir = makeTempDir();
    const eng = new ReflexEngram(path.join(dir, 'engram.json'));
    eng.upsertSkill({
      origin: 'chat',
      prompt: 'Check Node.js version in workspace',
      toolCalls: [{ name: 'execute_shell_command', args: { command: 'node -v' } }],
      answer: 'Node version checked.',
    });

    const hit = eng.lookup('Check Node.js version in workspace', { origin: 'chat' });
    expect(hit.hitScore).toBe(1);
    expect(hit.bestSkill.toolCalls[0].name).toBe('execute_shell_command');
    expect(eng.stats().vramBytes).toBe(0);

    const sampleFile = path.join(dir, 'sample.js');
    fs.writeFileSync(sampleFile, 'export function computeScore() { return 1; }\n', 'utf8');
    const idx = eng.indexDirectory(dir);
    expect(idx.filesIndexed).toBeGreaterThanOrEqual(1);
    expect(eng.lookup('computeScore').facts.length).toBeGreaterThan(0);

    const shard = eng.exportShard();
    const eng2 = new ReflexEngram();
    eng2.importShard(shard);
    expect(eng2.lookup('Check Node.js version in workspace', { origin: 'chat' }).hitScore).toBe(1);
  });
});

describe('ReflexService', () => {
  it('operates cleanly in Engram-only mode when native binary is absent', async () => {
    const dir = makeTempDir();
    const svc = new ReflexService({
      dataDir: dir,
      exePath: null,
      enabled: true,
      shadowTrainSteps: 0,
    });
    services.push(svc);

    const miss = await svc.tryChatFastPath({
      userId: 'u1',
      prompt: 'List workspace files',
      availableToolNames: ['list_files'],
    });
    expect(miss).toBeNull();

    svc.enqueueShadowReceipt({
      userId: 'u1',
      origin: 'chat',
      prompt: 'List workspace files',
      toolCalls: [{ name: 'list_files', args: {} }],
      answer: 'Listed files.',
      verified: true,
    });

    const hit = await svc.tryChatFastPath({
      userId: 'u1',
      prompt: 'List workspace files',
      availableToolNames: ['list_files'],
    });
    expect(hit?.matched).toBe(true);
    expect(hit.toolCalls[0].name).toBe('list_files');

    const boot = await svc.bootstrapFromHistory('u1', async () => [
      { initial_prompt: 'Show recent status', final_response: 'Status OK', tool_name: 'recall', input: '{"query":"status"}' },
    ]);
    expect(boot.importedSkills).toBe(1);
  });

  it('runs portable CPU SIMD bench, online LoRA learning, canary rollback, and cartridge swap', async () => {
    const binPath = resolveDefaultBinaryPath();
    if (!binPath) return;

    const dir = makeTempDir();
    const svc = new ReflexService({
      dataDir: dir,
      exePath: binPath,
      enabled: true,
      shadowTrainSteps: 6,
      confidenceThreshold: 0.55,
    });
    services.push(svc);

    const bench = await svc.bench();
    expect(bench.ok).toBe(true);
    expect(bench.vram_mb).toBe(0);
    expect(bench.ram_mb).toBeLessThan(20);
    expect(bench.serve_tok_s).toBeGreaterThan(200);

    // Shadow learn a task -> wait for background drain -> verify fast-path match
    svc.enqueueShadowReceipt({
      userId: 'u-cpu',
      origin: 'chat',
      prompt: 'Check git status on the current repo',
      toolCalls: [{ name: 'list_files', args: {} }],
      answer: 'Repository files listed.',
      verified: true,
    });
    await svc.binary.call('status'); // serializes behind queued ingest_receipt

    const match = await svc.tryChatFastPath({
      userId: 'u-cpu',
      prompt: 'Check git status on the current repo',
      availableToolNames: ['list_files'],
    });
    expect(match?.matched).toBe(true);
    expect(match.modelTokS).toBeGreaterThan(200);

    // Canary Watchdog corruption -> automatic atomic rollback
    const beforeCanary = await svc.canaryCheck({ allowRollback: false });
    await svc.binary.call('corrupt_test', { scale: 3.0 });
    const afterCanary = await svc.canaryCheck({ allowRollback: true });
    expect(afterCanary.rolled_back).toBe(true);
    expect(Math.abs(afterCanary.canary_nll - beforeCanary.canary_nll)).toBeLessThan(0.1);

    // Cartridge save -> wipe -> hot-swap load
    const saved = await svc.saveCartridge('u-cpu', 'git-ops', 'Git workflows');
    expect(saved.ok).toBe(true);
    expect(saved.loraKb).toBeGreaterThan(200);
    expect(saved.loraKb).toBeLessThan(350);

    await svc.binary.call('reset_lora');
    svc.getEngram('u-cpu').importShard({ skills: [], facts: [] }, { replace: true });
    expect(await svc.tryChatFastPath({
      userId: 'u-cpu',
      prompt: 'Check git status on the current repo',
      availableToolNames: ['list_files'],
    })).toBeNull();

    const loaded = await svc.loadCartridge('u-cpu', 'git-ops');
    expect(loaded.ok).toBe(true);
    const restored = await svc.tryChatFastPath({
      userId: 'u-cpu',
      prompt: 'Check git status on the current repo',
      availableToolNames: ['list_files'],
    });
    expect(restored?.matched).toBe(true);
  }, 30_000);
});
