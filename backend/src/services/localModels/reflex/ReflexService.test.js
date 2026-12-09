import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReflexService } from './ReflexService.js';
import { ReflexEngram } from './ReflexEngram.js';
import { resolveDefaultBinaryPath } from './ReflexBinary.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 0, 5, 9);
const SPREAD = [T0, T0 + 10 * HOUR, T0 + 21 * HOUR];
const AFTER = T0 + 22 * HOUR;

const tempDirs = [];
const services = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnt-reflex-test-'));
  tempDirs.push(dir);
  return dir;
}

function makeService(options = {}) {
  const service = new ReflexService({ dataDir: makeTempDir(), exePath: null, ...options });
  services.push(service);
  return service;
}

/** Records the same opening message and answer once at each of the given times. */
function teach(service, prompt, answer, times = SPREAD, userId = 'u1') {
  for (const now of times) {
    service.recordChatTurn({ userId, prompt, answer, toolCallCount: 0, standalone: true, now });
  }
}

const ask = (service, prompt, now = AFTER, userId = 'u1') => service.tryChatFastPath({ userId, prompt, standalone: true, now });

afterEach(async () => {
  vi.restoreAllMocks();
  while (services.length) await services.pop().stop();
  while (tempDirs.length) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
});

describe('ReflexEngram', () => {
  it('counts consecutive identical answers and starts again on a different one', () => {
    const engram = new ReflexEngram();
    engram.observeSkill({ origin: 'chat', text: 'What is the plan?', answer: 'Plan A.', now: 1 });
    const second = engram.observeSkill({ origin: 'chat', text: 'What is the plan?', answer: 'Plan A.', now: 2 });
    expect(second).toMatchObject({ sightings: 2, firstSeenAt: 1, lastSeenAt: 2 });

    const changed = engram.observeSkill({ origin: 'chat', text: 'What is the plan?', answer: 'Plan B.', now: 3 });
    expect(changed).toMatchObject({ sightings: 1, firstSeenAt: 3, lastSeenAt: 3, answer: 'Plan B.' });
  });

  it('treats case and spacing as the same request and any other difference as a new one', () => {
    const engram = new ReflexEngram();
    engram.observeSkill({ origin: 'chat', text: 'Restart the  staging server', answer: 'ok' });
    expect(engram.getSkill('chat', 'restart the staging SERVER')).not.toBeNull();
    expect(engram.getSkill('chat', 'restart the staging server?')).toBeNull();
    expect(engram.getSkill('chat', 'do not restart the staging server')).toBeNull();
    expect(engram.getSkill('side:title', 'Restart the staging server')).toBeNull();
  });

  it('reads back what it stored', () => {
    const file = path.join(makeTempDir(), 'engram.json');
    const first = new ReflexEngram(file);
    first.observeSkill({ origin: 'chat', text: 'hello there', answer: 'Hi.', now: 5 });
    const second = new ReflexEngram(file);
    expect(second.getSkill('chat', 'hello there')).toMatchObject({ answer: 'Hi.', sightings: 1, firstSeenAt: 5 });
    expect(fs.existsSync(`${file}.tmp`)).toBe(false);
  });

  it('moves an unreadable store aside and starts empty', () => {
    const dir = makeTempDir();
    const file = path.join(dir, 'engram.json');
    fs.writeFileSync(file, '{"version":2,"skills":[{"id":"chat:1"');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const engram = new ReflexEngram(file);
    expect(engram.stats().skills).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(dir).some((name) => name.startsWith('engram.json.unreadable-'))).toBe(true);
  });

  it('ignores records written in an earlier store format', () => {
    const file = path.join(makeTempDir(), 'engram.json');
    fs.writeFileSync(file, JSON.stringify({ skills: [{ id: 'chat:abc', pattern: 'list files', answer: 'Listed.' }] }));
    expect(new ReflexEngram(file).stats().skills).toBe(0);
  });

  it('holds at most its capacity, dropping the oldest first', () => {
    const engram = new ReflexEngram();
    for (let i = 0; i <= 2000; i++) {
      engram.observeSkill({ origin: 'chat', text: `question ${i}`, answer: 'a', persist: false });
    }
    expect(engram.stats().skills).toBe(2000);
    expect(engram.getSkill('chat', 'question 0')).toBeNull();
    expect(engram.getSkill('chat', 'question 2000')).not.toBeNull();
  });
});

describe('ReflexService chat memory', () => {
  const REFUND_Q = 'What is our refund policy for annual plans?';
  const REFUND_A = 'Annual plans are refundable in full within 30 days of purchase.';

  it('repeats an opening message only after enough identical answers over enough time', () => {
    const service = makeService();
    teach(service, REFUND_Q, REFUND_A, [T0]);
    expect(ask(service, REFUND_Q)).toBeNull();
    teach(service, REFUND_Q, REFUND_A, [T0 + 10 * HOUR]);
    expect(ask(service, REFUND_Q)).toBeNull();
    teach(service, REFUND_Q, REFUND_A, [T0 + 21 * HOUR]);
    expect(ask(service, REFUND_Q)).toMatchObject({ matched: true, answer: REFUND_A, sightings: 3 });
  });

  it('does not repeat an answer seen three times within a short span', () => {
    const service = makeService();
    teach(service, REFUND_Q, REFUND_A, [T0, T0 + HOUR, T0 + 2 * HOUR]);
    expect(ask(service, REFUND_Q, T0 + 3 * HOUR)).toBeNull();
  });

  it.each([
    ['a different name', 'Please send the weekly status report for project atlas to our contact bob', 'Please send the weekly status report for project atlas to our contact alice'],
    ['a different amount', 'Transfer 500 dollars from the operating account to the vendor escrow account today', 'Transfer 9500 dollars from the operating account to the vendor escrow account today'],
    ['an added negation', 'restart the staging web server on host alpha right now', 'do not restart the staging web server on host alpha right now'],
    ['a question instead of an instruction', 'restart the staging web server on host alpha right now', 'should we restart the staging web server on host alpha right now?'],
    ['a rewording', REFUND_Q, 'Could you remind me what the refund policy is on annual plans?'],
  ])('does not match a message with %s', (_label, taught, asked) => {
    const service = makeService();
    teach(service, taught, 'Done.');
    expect(ask(service, taught)).toMatchObject({ matched: true });
    expect(ask(service, asked)).toBeNull();
  });

  it('never answers or learns from a message inside a conversation', () => {
    const service = makeService();
    teach(service, 'continue', 'Deployed build 418 to staging.');
    expect(service.tryChatFastPath({ userId: 'u1', prompt: 'continue', standalone: false, now: AFTER })).toBeNull();

    for (const now of SPREAD) {
      expect(service.recordChatTurn({ userId: 'u1', prompt: 'yes do it', answer: 'Deleted 14 workflows.', standalone: false, now })).toBe(false);
    }
    expect(ask(service, 'yes do it')).toBeNull();
  });

  it('starts counting again when the answer changes', () => {
    const service = makeService();
    const question = "What's overdue this week?";
    teach(service, question, 'Three invoices are overdue.');
    expect(ask(service, question)).toMatchObject({ matched: true });

    service.recordChatTurn({ userId: 'u1', prompt: question, answer: 'Nothing is overdue.', standalone: true, now: AFTER });
    expect(ask(service, question, AFTER + HOUR)).toBeNull();
  });

  it('forgets a message once a turn for it used tools', () => {
    const service = makeService();
    teach(service, REFUND_Q, REFUND_A);
    expect(service.recordChatTurn({ userId: 'u1', prompt: REFUND_Q, answer: REFUND_A, toolCallCount: 1, standalone: true, now: AFTER })).toBe(false);
    expect(ask(service, REFUND_Q, AFTER + HOUR)).toBeNull();
    expect(service.listSkills('u1')).toEqual([]);
  });

  it.each([
    ['an empty answer', REFUND_Q, '   '],
    ['an answer over the length limit', REFUND_Q, 'x'.repeat(2001)],
    ['a prompt over the length limit', `Explain ${'very '.repeat(100)}carefully`, 'Fine.'],
    ['a prompt redaction would alter', 'What did dev@example.com ask about?', 'About invoices.'],
    ['an answer redaction would alter', REFUND_Q, 'Write to dev@example.com for refunds.'],
  ])('does not keep %s', (_label, prompt, answer) => {
    const service = makeService();
    teach(service, prompt, answer);
    expect(ask(service, prompt)).toBeNull();
    expect(service.listSkills('u1')).toEqual([]);
  });

  it('asks a model again once the last confirmation is older than the limit, then resumes', () => {
    const service = makeService();
    teach(service, REFUND_Q, REFUND_A);
    const lastConfirmed = SPREAD.at(-1);
    expect(ask(service, REFUND_Q, lastConfirmed + 7 * DAY)).toMatchObject({ matched: true });
    expect(ask(service, REFUND_Q, lastConfirmed + 7 * DAY + 1)).toBeNull();

    const later = lastConfirmed + 8 * DAY;
    service.recordChatTurn({ userId: 'u1', prompt: REFUND_Q, answer: REFUND_A, standalone: true, now: later });
    expect(ask(service, REFUND_Q, later + HOUR)).toMatchObject({ matched: true, sightings: 4 });
  });

  it('forgets one remembered message on request', () => {
    const service = makeService();
    teach(service, REFUND_Q, REFUND_A);
    expect(service.forgetChatSkill('u1', REFUND_Q)).toBe(true);
    expect(ask(service, REFUND_Q)).toBeNull();
    expect(service.forgetChatSkill('u1', REFUND_Q)).toBe(false);
  });

  it('keeps each user’s memory separate', () => {
    const service = makeService();
    teach(service, REFUND_Q, REFUND_A, SPREAD, 'u1');
    expect(ask(service, REFUND_Q, AFTER, 'u2')).toBeNull();
    expect(service.listSkills('u2')).toEqual([]);
  });

  it('does nothing while switched off', () => {
    const service = makeService({ enabled: false });
    teach(service, REFUND_Q, REFUND_A);
    expect(service.listSkills('u1')).toEqual([]);

    const chatOff = makeService({ enableChatFastPath: false });
    teach(chatOff, REFUND_Q, REFUND_A);
    expect(ask(chatOff, REFUND_Q)).toBeNull();

    const learningOff = makeService({ enableShadowLearning: false });
    teach(learningOff, REFUND_Q, REFUND_A);
    expect(learningOff.listSkills('u1')).toEqual([]);
  });

  it('survives a restart with the same evidence', () => {
    const dataDir = makeTempDir();
    const first = new ReflexService({ dataDir, exePath: null });
    services.push(first);
    teach(first, REFUND_Q, REFUND_A);

    const second = new ReflexService({ dataDir, exePath: null });
    services.push(second);
    expect(ask(second, REFUND_Q)).toMatchObject({ matched: true, answer: REFUND_A });
  });

  it('lists what it remembers with whether each entry would be repeated', () => {
    const service = makeService();
    teach(service, REFUND_Q, REFUND_A);
    teach(service, 'What is the uptime target?', '99.9 percent.', [T0]);
    const listed = service.listSkills('u1', AFTER);
    expect(listed.map((skill) => [skill.sample, skill.sightings, skill.servable])).toEqual([
      [REFUND_Q, 3, true],
      ['What is the uptime target?', 1, false],
    ]);
    expect(service.forgetSkillById('u1', listed[0].id)).toBe(true);
    expect(service.listSkills('u1')).toHaveLength(1);
  });
});

describe('ReflexService side-call memory', () => {
  const titleMessages = (userMessage, assistantReply, system = 'You name conversations for a sidebar list.') => [
    { role: 'system', content: system },
    { role: 'user', content: JSON.stringify({ userMessage, assistantReply }) },
  ];
  const AD_OPENING = 'use your AGNT ads skill to make a cool ad about the following update, keep it under thirty seconds and use the brand colours: ';
  const TITLE = '{"title": "Calendly Plugin Launch Ad"}';

  it('repeats an answer only when every message of the call is identical', () => {
    const service = makeService();
    const taught = titleMessages(`${AD_OPENING}the new Calendly plugin`, 'Here is the Calendly ad.');
    expect(service.recordLowStake({ userId: 'u1', origin: 'title', messages: taught, answer: TITLE })).toBe(true);

    expect(service.tryLowStake({ userId: 'u1', origin: 'title', messages: titleMessages(`${AD_OPENING}the new Calendly plugin`, 'Here is the Calendly ad.') }))
      .toEqual({ text: TITLE, source: 'reflex-memory' });

    const others = [
      titleMessages(`${AD_OPENING}the Stripe billing dashboard redesign`, 'Here is the Calendly ad.'),
      titleMessages(`${AD_OPENING}the new Calendly plugin`, 'A different reply.'),
      titleMessages(`${AD_OPENING}the new Calendly plugin`, 'Here is the Calendly ad.', 'A different system prompt.'),
    ];
    for (const messages of others) {
      expect(service.tryLowStake({ userId: 'u1', origin: 'title', messages })).toBeNull();
    }
    expect(service.tryLowStake({ userId: 'u1', origin: 'suggestion', messages: taught })).toBeNull();
    expect(service.tryLowStake({ userId: 'u2', origin: 'title', messages: taught })).toBeNull();
  });

  it('only remembers the side calls it is listed for', () => {
    const service = makeService();
    const messages = [{ role: 'user', content: 'Summarise the week.' }];
    expect(service.recordLowStake({ userId: 'u1', origin: 'insight', messages, answer: 'A quiet week.' })).toBe(false);
    expect(service.tryLowStake({ userId: 'u1', origin: 'insight', messages })).toBeNull();
  });

  it('drops a remembered answer that the caller’s check rejects', () => {
    const service = makeService();
    const messages = titleMessages('hello', 'hi');
    service.recordLowStake({ userId: 'u1', origin: 'title', messages, answer: 'not json' });
    const startsWithBrace = (text) => text.startsWith('{') || 'not a title';
    expect(service.tryLowStake({ userId: 'u1', origin: 'title', messages, validate: startsWithBrace })).toBeNull();
    expect(service.listSkills('u1')).toEqual([]);
  });

  it('does not keep an answer redaction would alter', () => {
    const service = makeService();
    const messages = titleMessages('hello', 'hi');
    expect(service.recordLowStake({ userId: 'u1', origin: 'title', messages, answer: '{"title": "Mail dev@example.com"}' })).toBe(false);
    expect(service.tryLowStake({ userId: 'u1', origin: 'title', messages })).toBeNull();
  });
});

describe('ReflexService settings', () => {
  it('keeps changed settings across a restart and holds numbers inside their ranges', () => {
    const dataDir = makeTempDir();
    const first = new ReflexService({ dataDir, exePath: null });
    services.push(first);
    const saved = first.updateConfig({ enableChatFastPath: false, minSightings: 1, maxAgeDays: 500, minSpanHours: 'soon', unknown: true });
    expect(saved).toMatchObject({ enableChatFastPath: false, minSightings: 2, maxAgeDays: 90, minSpanHours: 20 });
    expect(saved).not.toHaveProperty('unknown');

    const second = new ReflexService({ dataDir, exePath: null });
    services.push(second);
    expect(second.config).toMatchObject({ enableChatFastPath: false, minSightings: 2, maxAgeDays: 90 });
  });

  it('falls back to defaults, with a warning, when the settings file is unreadable', () => {
    const dataDir = makeTempDir();
    fs.writeFileSync(path.join(dataDir, 'config.json'), '{"enabled": fal');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const service = new ReflexService({ dataDir, exePath: null });
    services.push(service);
    expect(service.config).toMatchObject({ enabled: true, minSightings: 3, minSpanHours: 20, maxAgeDays: 7 });
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('ReflexService snapshots', () => {
  it('saves and restores what it remembers without the native engine', async () => {
    const service = makeService();
    teach(service, 'What is the uptime target?', '99.9 percent.');
    const saved = await service.saveCartridge('u1', 'ops', 'Operations answers');
    expect(saved).toMatchObject({ ok: true, name: 'ops', skills: 1, loraKb: 0 });
    expect(service.listCartridges('u1')).toEqual([expect.objectContaining({ name: 'ops', skills: 1 })]);

    service.forgetChatSkill('u1', 'What is the uptime target?');
    expect(ask(service, 'What is the uptime target?')).toBeNull();

    const loaded = await service.loadCartridge('u1', 'ops');
    expect(loaded).toMatchObject({ ok: true, skills: 1 });
    expect(ask(service, 'What is the uptime target?')).toMatchObject({ matched: true });
    await expect(service.loadCartridge('u1', 'missing')).rejects.toThrow('not found');
  });

  it('reports a memory-only runtime when the native engine is absent', async () => {
    const service = makeService();
    const status = await service.getStatus('u1');
    expect(status.runtime).toMatchObject({ backend: 'memory-only', base_loaded: false });
    expect(status.engram).toMatchObject({ skills: 0, servableChatSkills: 0 });
    expect(await service.bench()).toEqual({ ok: false, error: 'native_binary_unavailable' });
  });
});

const nativeBinaryPath = resolveDefaultBinaryPath();

describe.skipIf(!nativeBinaryPath)('ReflexService with the native engine', () => {
  it('benchmarks, recovers its canary, and round-trips a snapshot', async () => {
    const service = makeService({ exePath: nativeBinaryPath });

    const bench = await service.bench();
    expect(bench.ok).toBe(true);
    expect(bench.vram_mb).toBe(0);
    expect(bench.ram_mb).toBeLessThan(20);
    expect(bench.serve_tok_s).toBeGreaterThan(200);

    const before = await service.canaryCheck({ allowRollback: false });
    await service.binary.call('corrupt_test', { scale: 3.0 });
    const after = await service.canaryCheck({ allowRollback: true });
    expect(after.rolled_back).toBe(true);
    expect(Math.abs(after.canary_nll - before.canary_nll)).toBeLessThan(0.1);

    teach(service, 'What is the uptime target?', '99.9 percent.');
    const saved = await service.saveCartridge('u1', 'ops');
    expect(saved.loraKb).toBeGreaterThan(200);
    service.forgetChatSkill('u1', 'What is the uptime target?');
    const loaded = await service.loadCartridge('u1', 'ops');
    expect(loaded).toMatchObject({ ok: true, skills: 1 });
    expect(ask(service, 'What is the uptime target?')).toMatchObject({ matched: true });
  }, 30_000);
});
