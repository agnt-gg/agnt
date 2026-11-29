import { readOrchestratorSource } from '../turn/orchestratorSource.js';
// The system prompt must be CONSTANT within a conversation, not merely monotonic.
//
// ── WHAT THIS CATCHES, AND WHY THE OLD TEST DIDN'T ────────────────────────
// promptElements.test.js asserts monotonicity: adding tools never REMOVES a
// resident block. That property held, and the prompt still changed on turns 2
// and 3 of a real conversation, because a block switching ON is also a change.
// The system block is a cache prefix: Anthropic caches `tools -> system ->
// messages`, so rewriting it invalidates every cached message after it.
// Monotonic is cheap to satisfy and worth nothing; only CONSTANT is free.
//
// Measured on the conversation that exposed it (2026-08-01, claude-opus-5):
// the three turns that ran discover_tools read 48.3% / 48.7% / 26.1% from
// cache and rewrote 33.6k / 43.5k / 145.7k tokens. The one turn that loaded no
// tools read 94.6%.
//
// So this file asserts the invariant directly — replay a conversation whose
// tool surface GROWS and require the prompt bytes not to move — and pairs it
// with an anti-vacuity control proving the same fixture DOES move when the
// freeze is removed.
import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { buildUnifiedSystemPrompt } from './buildUnifiedPrompt.js';
import {
  buildGateInputs,
  resolveResidentElements,
  getGuidanceForTools,
  ORCHESTRATOR_RESIDENT_GROUPS,
  ON_INTENT_GROUPS,
  DEFERRED_MODE_RESIDENT_TOOLS,
  RESIDENT_GATED_ELEMENTS,
} from './promptElements.js';
import { TOOL_GROUPS } from '../toolSelector.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tool = (name) => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } });

// A surface that grows exactly the way discover_tools grows one: append-only,
// pulling in tools that several gated blocks key on.
const TURN_SURFACES = [
  ['discover_tools', 'web_search', 'read_file'],
  ['discover_tools', 'web_search', 'read_file', 'recall', 'list_recent', 'get_trace'],
  ['discover_tools', 'web_search', 'read_file', 'recall', 'list_recent', 'get_trace', 'generate_image'],
  ['discover_tools', 'web_search', 'read_file', 'recall', 'list_recent', 'get_trace', 'generate_image', 'analyze_image', 'create_and_run_goal'],
];

const ctxFor = (names) => ({
  toolSchemas: names.map(tool),
  normalizedProvider: 'claude-code',
  latestUserMessage: 'anything',
});

const OPTS = {
  skillsCatalogSection: '\nSKILLS\n',
  memorySection: '\nMEMORY\n',
  customInstructionsSection: 'CUSTOM',
  workspaceSection: 'WORKSPACE',
  asyncToolsEnabled: true,
};

// Freeze on turn 1, exactly as chatConfigs.loadFrozenPromptGates does.
function freezeFromTurnOne() {
  const gates = buildGateInputs({
    toolSchemas: TURN_SURFACES[0].map(tool),
    asyncToolsEnabled: true,
    provider: 'claude-code',
  });
  return [...resolveResidentElements(gates).included];
}

describe('the system prompt is byte-stable while the tool surface grows', () => {
  it('keeps clock guidance static across midnight without enabling tools', async () => {
    vi.useFakeTimers();
    try {
      const context = ctxFor([]);
      vi.setSystemTime(new Date('2026-09-08T23:59:59Z'));
      const before = await buildUnifiedSystemPrompt(context, OPTS);
      vi.setSystemTime(new Date('2026-09-09T00:00:01Z'));
      const after = await buildUnifiedSystemPrompt(context, OPTS);
      expect(after).toBe(before);
      expect(after).toContain('verify it using an available clock-capable tool');
      expect(after).toContain('Respect tool restrictions');
      expect(after).not.toContain('2026-09-08');
      expect(after).not.toContain('2026-09-09');
      expect(context.toolSchemas).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
  it('is IDENTICAL on every turn when the gate decisions are frozen', async () => {
    const residentElementIds = freezeFromTurnOne();
    const prompts = [];
    for (const names of TURN_SURFACES) {
      prompts.push(await buildUnifiedSystemPrompt(ctxFor(names), { ...OPTS, residentElementIds }));
    }
    for (let i = 1; i < prompts.length; i++) {
      expect(prompts[i], `system prompt changed on turn ${i + 1} — that rewrites every cached message`).toBe(prompts[0]);
    }
  });

  it('ANTI-VACUITY: the same fixture DOES change without the freeze', async () => {
    // If this passes trivially, the test above proves nothing — the surfaces
    // would simply not be exercising any gate.
    const prompts = [];
    for (const names of TURN_SURFACES) {
      prompts.push(await buildUnifiedSystemPrompt(ctxFor(names), { ...OPTS, residentElementIds: null }));
    }
    const distinct = new Set(prompts);
    expect(distinct.size).toBeGreaterThan(1);
  });

  it('the frozen set really is smaller than the fully-grown set', async () => {
    // Otherwise "frozen" and "live" coincide and the first test is vacuous.
    const frozen = freezeFromTurnOne();
    const grown = resolveResidentElements(buildGateInputs({
      toolSchemas: TURN_SURFACES.at(-1).map(tool), asyncToolsEnabled: true, provider: 'claude-code',
    })).included;
    expect(frozen.length).toBeLessThan(grown.size);
  });

  it('an explicit empty frozen set omits every gated block', async () => {
    const none = await buildUnifiedSystemPrompt(ctxFor(TURN_SURFACES.at(-1)), { ...OPTS, residentElementIds: [] });
    const all = await buildUnifiedSystemPrompt(ctxFor(TURN_SURFACES.at(-1)), { ...OPTS, residentElementIds: null });
    expect(none.length).toBeLessThan(all.length);
  });
});

describe('freezing strands nothing — guidance follows the tool', () => {
  it('a tool discovered after the freeze still gets its prose', () => {
    const frozen = freezeFromTurnOne();
    const late = getGuidanceForTools(['generate_image', 'analyze_image'], frozen);
    expect(late.length).toBeGreaterThan(0);
    for (const g of late) {
      expect(g.text.length).toBeGreaterThan(50);
      expect(frozen).not.toContain(g.id);
    }
  });

  it('does NOT repeat prose that is already resident', () => {
    const everything = RESIDENT_GATED_ELEMENTS.map((e) => e.id);
    expect(getGuidanceForTools(['generate_image', 'analyze_image', 'recall'], everything)).toEqual([]);
  });

  it('returns nothing for a tool no block is keyed to', () => {
    expect(getGuidanceForTools(['some_unrelated_plugin_tool'], [])).toEqual([]);
  });

  it('every tool-keyed element carries deliverable text', () => {
    // An element with tools but no text would be silently unreachable once
    // frozen out of the prompt.
    for (const el of RESIDENT_GATED_ELEMENTS) {
      if (!el.tools) continue;
      expect(el.text, `"${el.id}" is tool-keyed but has no text to deliver`).toBeTruthy();
    }
  });
});

describe('the resident floor keeps discovery rare', () => {
  it('covers every static tool group, except the ones named as on-intent', () => {
    // Anything left out is a discovery waiting to happen, and one discovery
    // costs more than the whole group costs to keep resident — so leaving a
    // group out must be a NAMED decision (ON_INTENT_GROUPS), never a gap.
    for (const group of Object.keys(TOOL_GROUPS)) {
      if (ON_INTENT_GROUPS.includes(group)) continue;
      expect(ORCHESTRATOR_RESIDENT_GROUPS, `group "${group}" is not resident`).toContain(group);
    }
  });

  it('never makes the browser or the desktop resident', () => {
    // Resident, the model drove a visible browser on turns that never asked
    // for one (measured 2026-10-06). They load on intent or discovery only.
    expect(ON_INTENT_GROUPS).toEqual(expect.arrayContaining(['browser', 'computer']));
    for (const group of ON_INTENT_GROUPS) {
      expect(Object.keys(TOOL_GROUPS), `on-intent group "${group}" must exist`).toContain(group);
      expect(ORCHESTRATOR_RESIDENT_GROUPS).not.toContain(group);
      for (const tool of TOOL_GROUPS[group]) expect(DEFERRED_MODE_RESIDENT_TOOLS).not.toContain(tool);
    }
  });

  it('does NOT include the dynamic MCP category', () => {
    // 78 tools that only matter when the user names them; this is the tail the
    // gating was actually for.
    expect(ORCHESTRATOR_RESIDENT_GROUPS).not.toContain('mcp');
    expect(ORCHESTRATOR_RESIDENT_GROUPS).not.toContain('installed');
  });
});

describe('wiring contract', () => {
  const CHAT = fs.readFileSync(path.join(HERE, '..', 'chatConfigs.js'), 'utf8') + '\n' + fs.readFileSync(path.join(HERE, '..', 'chatToolSurface.js'), 'utf8');
  const ORCH = readOrchestratorSource();
  const TOOLS = fs.readFileSync(path.join(HERE, '..', 'tools', 'webAndDataTools.js'), 'utf8');

  it('chatConfigs freezes the gates and passes them to the builder', () => {
    expect(CHAT).toMatch(/function loadFrozenPromptGates\(/);
    expect(CHAT).toMatch(/context\._frozenPromptGates = \[\.\.\.included\]/);
    expect(CHAT).toMatch(/residentElementIds: loadFrozenPromptGates\(/);
  });

  it('the freeze is memoised, not recomputed each turn', () => {
    expect(CHAT).toMatch(/if \(Array\.isArray\(context\._frozenPromptGates\)\) return context\._frozenPromptGates;/);
  });

  it('OrchestratorService restores the freeze across turns', () => {
    // Memoising on a per-turn context object does nothing unless the value
    // survives into the next turn.
    expect(ORCH).toMatch(/priorContext\._frozenPromptGates/);
    expect(ORCH).toMatch(/conversationContext\._frozenPromptGates = priorContext\._frozenPromptGates/);
  });

  it('chatConfigs seeds the resident groups into the surface, except for a lean deferred conversation or AGNT Flash', () => {
    // Legacy transports pay a full prefix rewrite per discovery, so they keep
    // the floor. A conversation that STARTED deferred with the lean profile
    // discovers for free and gets DEFERRED_MODE_RESIDENT_TOOLS instead.
    // AGNT Flash starts keyword-matched: its cold turns bill every fresh token
    // at full rate and its upstream has no cache-write premium
    // (chatConfigs.agntFlashSurface.test.js).
    expect(CHAT).toMatch(/\.\.\.\(leanSurface \|\| keywordResident \? \[\] : ORCHESTRATOR_RESIDENT_GROUPS\)/);
    expect(CHAT).toMatch(/const leanSurface = deferredMode && context\._residentProfile === 'lean';/);
    expect(CHAT).toMatch(/const keywordResident = !deferredMode && isKeywordResidentProvider\(context\.normalizedProvider\);/);
  });

  it('the resident profile is chosen with the loading mode and frozen with it', () => {
    expect(ORCH).toMatch(/conversationContext\._residentProfile = conversationContext\._toolLoadingMode === 'deferred' \? 'lean' : 'full';/);
    // A conversation that predates profiles keeps the surface it was built with.
    expect(ORCH).toMatch(/conversationContext\._residentProfile = priorContext\._residentProfile \|\| 'full';/);
  });

  it('discover_tools delivers late guidance in its result', () => {
    expect(TOOLS).toMatch(/getGuidanceForTools\(admitted, context\?\._frozenPromptGates \|\| \[\]\)/);
  });
});
