import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReflexService } from '../../localModels/reflex/ReflexService.js';
import { tryReflexFastPath, enqueueTurnShadowReceipt } from './turnReflex.js';

const tempDirs = [];

function makeReflex() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agnt-turn-reflex-'));
  tempDirs.push(dir);
  return new ReflexService({
    dataDir: dir,
    exePath: null,
    enabled: true,
    confidenceThreshold: 0.55,
    shadowTrainSteps: 0,
  });
}

afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
});

describe('turnReflex', () => {
  it('captures a verified frontier turn and serves the repeat locally via turn.runToolCall', async () => {
    const reflex = makeReflex();
    const completedTurn = {
      userId: 'u1',
      chatType: 'orchestrator',
      latestUserMessage: 'List project files in workspace',
      finalContentForLogging: 'Workspace files listed.',
      allToolCallsForLogging: [{ name: 'list_files', arguments: '{}' }],
      normalizedProvider: 'anthropic',
    };
    expect(enqueueTurnShadowReceipt(completedTurn, reflex)).toBe(true);

    const events = [];
    const runToolCall = vi.fn(async (tc) => ({
      role: 'tool',
      tool_call_id: tc.id,
      name: tc.function.name,
      content: JSON.stringify({ success: true, files: ['a.js'] }),
    }));
    const nextTurn = {
      userId: 'u1',
      chatType: 'orchestrator',
      latestUserMessage: 'List project files in workspace',
      toolSchemas: [{ function: { name: 'list_files' } }],
      messages: [{ role: 'user', content: 'List project files in workspace' }],
      runToolCall,
      sendEvent: (type, data) => events.push({ type, data }),
    };

    const handled = await tryReflexFastPath(nextTurn, reflex);
    expect(handled).toBe(true);
    expect(nextTurn.handledByReflex).toBe(true);
    expect(nextTurn.normalizedProvider).toBe('local-reflex');
    expect(runToolCall).toHaveBeenCalledTimes(1);
    expect(events.map((e) => e.type)).toEqual(['reflex_hit', 'content_delta', 'final_content']);
  });

  it('falls through cleanly to frontier if a local tool call fails', async () => {
    const reflex = makeReflex();
    reflex.enqueueShadowReceipt({
      userId: 'u1',
      origin: 'chat',
      prompt: 'Read missing file',
      toolCalls: [{ name: 'read_file', args: { path: 'nope.txt' } }],
      answer: 'File content.',
    });

    const turn = {
      userId: 'u1',
      chatType: 'orchestrator',
      latestUserMessage: 'Read missing file',
      toolSchemas: [{ function: { name: 'read_file' } }],
      runToolCall: async () => ({ content: JSON.stringify({ success: false, error: 'ENOENT' }) }),
      sendEvent: vi.fn(),
    };

    const handled = await tryReflexFastPath(turn, reflex);
    expect(handled).toBe(false);
    expect(turn.handledByReflex).toBeUndefined();
  });

  it('skips fast path when attachments or pinned providers are present', async () => {
    const reflex = makeReflex();
    const turn = {
      userId: 'u1',
      chatType: 'orchestrator',
      latestUserMessage: 'Describe this screenshot',
      files: [{ originalname: 'shot.png' }],
      toolSchemas: [],
      runToolCall: vi.fn(),
    };
    expect(await tryReflexFastPath(turn, reflex)).toBe(false);
  });
});
