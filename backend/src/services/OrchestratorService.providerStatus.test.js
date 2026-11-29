import { readOrchestratorSource } from './orchestrator/turn/orchestratorSource.js';
/**
 * Source contract: a `status` chunk from an adapter reaches the chat as a
 * `provider_status` event on every streaming call in a turn (first round,
 * tool loop, validation retry, empty-response follow-up). The method is too
 * large to boot in a unit test, so the wiring is pinned here.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const SRC = readOrchestratorSource();

describe('OrchestratorService provider status wiring', () => {
  it('turns a status chunk into a provider_status event in the shared chunk handler', () => {
    expect(SRC).toMatch(/const announceToolCallChunk = \(chunk\) => \{\s*if \(chunk\.type === 'status'\) \{\s*if \(chunk\.text\) sendEvent\('provider_status', \{ assistantMessageId(?:: turn\.assistantMessageId)?, text: chunk\.text \}\);\s*return;/);
  });

  it('routes status chunks there from every streaming chunk handler', () => {
    const handlers = SRC.split(/\(chunk\) => \{/).slice(1).filter((body) => /sendEvent\('content_delta'/.test(body.slice(0, 900)));
    expect(handlers.length).toBeGreaterThanOrEqual(5);
    for (const body of handlers) {
      const head = body.slice(0, 900);
      expect(/announceToolCallChunk\(chunk\)/.test(head)).toBe(true);
    }
  });
});
