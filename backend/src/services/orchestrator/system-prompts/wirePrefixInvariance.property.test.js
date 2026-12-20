import { describe, it, expect, vi } from 'vitest';
import crypto from 'node:crypto';
import { buildUnifiedSystemPrompt } from './buildUnifiedPrompt.js';
import { buildGateInputs, resolveResidentElements } from './promptElements.js';
import { TOOL_GROUPS } from '../toolSelector.js';
import { buildMemoryDigest } from '../../../utils/memoryDigest.js';
import { mulberry32 } from '../../learning/ratchet/StatisticalReferee.js';

const ALL_TOOLS = [...new Set(Object.values(TOOL_GROUPS).flat())];
const toSchema = (name) => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } });
const sha256 = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');

function randomSubset(rand, pool, minSize, maxSize) {
  const copy = [...pool];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  const count = minSize + Math.floor(rand() * (maxSize - minSize + 1));
  return copy.slice(0, Math.min(count, copy.length));
}

describe('Wedge C1a: 500-seed property-based wire-prefix cache invariance', () => {
  it('holds byte-for-byte prefix hash invariance across 500 randomized multi-turn conversations', async () => {
    vi.useFakeTimers();
    const rand = mulberry32(20261220);
    const TRIALS = 500;
    let totalTurnTransitions = 0;

    try {
      for (let trial = 0; trial < TRIALS; trial++) {
        // Freeze turn-1 surfaces: tools, skills catalog, memory digest, residentElementIds
        const baseTools = randomSubset(rand, ALL_TOOLS, 2, 10);
        const turnCount = 2 + Math.floor(rand() * 5); // 2..6 turns per conversation
        const asyncToolsEnabled = rand() > 0.5;
        const provider = rand() > 0.5 ? 'claude-code' : 'openai-codex';

        const frozenMemories = Array.from({ length: Math.floor(rand() * 5) }, (_, k) => ({
          id: `mem-${trial}-${k}`,
          memory_type: ['fact', 'correction', 'preference', 'context'][k % 4],
          content: `Verified invariant ${trial}-${k}: keep prefix stable across turn growth. `.repeat(1 + (k % 3)),
        }));
        const frozenMemorySection = buildMemoryDigest(frozenMemories).text;
        const frozenSkillsCatalog = `\n<available-skills>\n- skill-${trial % 17}: deterministic check\n</available-skills>\n`;

        const gates = buildGateInputs({
          toolSchemas: baseTools.map(toSchema),
          asyncToolsEnabled,
          provider,
        });
        const residentElementIds = [...resolveResidentElements(gates).included];

        const opts = {
          skillsCatalogSection: frozenSkillsCatalog,
          memorySection: frozenMemorySection,
          customInstructionsSection: `CUSTOM-${trial % 11}`,
          workspaceSection: `WORKSPACE-${trial % 7}`,
          asyncToolsEnabled,
          residentElementIds,
        };

        let surface = [...baseTools];
        let turn0Hash = null;
        let baseTime = Date.UTC(2026, 11, 20, 23, 58, 0) + trial * 1000;

        for (let t = 0; t < turnCount; t++) {
          // Advance wall clock across midnight / hours / days
          vi.setSystemTime(new Date(baseTime + t * 3_600_000));
          // Grow tool surface monotonically (simulating discover_tools)
          const extra = randomSubset(rand, ALL_TOOLS, 0, 4);
          surface = [...new Set([...surface, ...extra])];

          const prompt = await buildUnifiedSystemPrompt(
            {
              toolSchemas: surface.map(toSchema),
              normalizedProvider: provider,
              latestUserMessage: `Turn ${t} randomized prompt payload ${Math.floor(rand() * 1e6)}`,
            },
            opts
          );
          const h = sha256(prompt);
          if (t === 0) {
            turn0Hash = h;
          } else {
            totalTurnTransitions++;
            expect(h, `prefix cache busted at trial=${trial} turn=${t}`).toBe(turn0Hash);
          }
        }
      }
      expect(totalTurnTransitions).toBeGreaterThan(1000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ANTI-VACUITY: catches planted freeze-removal mutation immediately', async () => {
    const base = ['discover_tools', 'read_file'];
    const grown = [...base, 'recall', 'list_recent', 'get_trace', 'generate_image', 'analyze_image', 'create_and_run_goal'];
    const optsUnfrozen = {
      skillsCatalogSection: '\nSKILLS\n',
      memorySection: '\nMEMORY\n',
      customInstructionsSection: 'CUSTOM',
      workspaceSection: 'WORKSPACE',
      asyncToolsEnabled: true,
      residentElementIds: null, // planted mutation: freeze removed
    };
    const p1 = await buildUnifiedSystemPrompt({ toolSchemas: base.map(toSchema), normalizedProvider: 'claude-code', latestUserMessage: 't1' }, optsUnfrozen);
    const p2 = await buildUnifiedSystemPrompt({ toolSchemas: grown.map(toSchema), normalizedProvider: 'claude-code', latestUserMessage: 't2' }, optsUnfrozen);
    expect(sha256(p1)).not.toBe(sha256(p2));
  });
});
