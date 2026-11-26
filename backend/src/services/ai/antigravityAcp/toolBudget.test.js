import { describe, it, expect } from 'vitest';
import { planToolList, routeRelayCall, USE_TOOL, DESCRIBE_TOOL, AGY_TOOL_BUDGET_CHARS } from './toolBudget.js';
import { buildSystemPrompt } from './transcript.js';

const tool = (name, size) => ({ name, description: `The ${name} tool. ${'x'.repeat(size)}`, inputSchema: { type: 'object', properties: { q: { type: 'string' } } } });
const sizeOfList = (tools) => tools.reduce((sum, entry) => sum + JSON.stringify(entry).length + 40, 0);

describe('planToolList', () => {
  it('lists everything when it fits', () => {
    const tools = [tool('a', 100), tool('b', 100)];
    const plan = planToolList(tools);
    expect(plan.listed).toBe(tools);
    expect(plan.deferred).toEqual([]);
  });

  it('keeps AGNT\'s order, stays under the budget, and defers what does not fit', () => {
    const tools = [tool('first_core', 2_000), tool('huge', 30_000), ...Array.from({ length: 30 }, (_, i) => tool(`small_${i}`, 700))];
    const plan = planToolList(tools);
    const listedNames = plan.listed.map((entry) => entry.name);
    expect(listedNames[0]).toBe('first_core');
    expect(plan.deferred.map((entry) => entry.name)).toContain('huge');
    expect(listedNames.slice(-2)).toEqual([DESCRIBE_TOOL, USE_TOOL]);
    expect(sizeOfList(plan.listed)).toBeLessThanOrEqual(AGY_TOOL_BUDGET_CHARS);
    expect(plan.listed.find((entry) => entry.name === DESCRIBE_TOOL).description).toContain('- huge: The huge tool.');
  });

  it('stays under the budget even with hundreds of deferred tools', () => {
    const tools = Array.from({ length: 400 }, (_, i) => tool(`tool_with_a_fairly_long_name_${i}`, 1_200));
    expect(sizeOfList(planToolList(tools).listed)).toBeLessThanOrEqual(AGY_TOOL_BUDGET_CHARS);
  });
});

describe('buildSystemPrompt', () => {
  it('names the tools reached through use_tool, and says nothing when there are none', () => {
    expect(buildSystemPrompt('Be Annie.', { deferredToolNames: ['computer_use', 'browser'] })).toContain('not listed directly: computer_use, browser. Run any of them with mcp_agnt_use_tool');
    expect(buildSystemPrompt('Be Annie.')).not.toContain('use_tool');
  });
});

describe('routeRelayCall', () => {
  const plan = planToolList([tool('core', 2_000), tool('huge', 40_000)]);

  it('describes a deferred tool without calling AGNT', () => {
    const route = routeRelayCall(plan, DESCRIBE_TOOL, { name: 'huge' });
    expect(JSON.parse(route.answer.text)).toMatchObject({ name: 'huge', parameters: { type: 'object' } });
  });

  it('turns use_tool into a call to the real tool', () => {
    expect(routeRelayCall(plan, USE_TOOL, { name: 'huge', arguments: { q: 'x' } })).toEqual({ run: { name: 'huge', args: { q: 'x' } } });
    expect(routeRelayCall(plan, 'core', { q: 'y' })).toEqual({ run: { name: 'core', args: { q: 'y' } } });
  });

  it('answers bad use_tool arguments with the definition, so the model can fix them in the same turn', () => {
    const strict = { name: 'screen', description: 'Screen tool.', inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['observe', 'click'] } }, required: ['action'] } };
    const withStrict = planToolList([tool('core', 2_000), { ...strict, description: `${strict.description} ${'y'.repeat(40_000)}` }]);
    const bad = routeRelayCall(withStrict, USE_TOOL, { name: 'screen', arguments: { action: 'screenshot' } });
    expect(bad.answer.isError).toBe(true);
    expect(bad.answer.text).toMatch(/not valid \(.*allowed values.*\).*"enum":\["observe","click"\]/s);
    expect(routeRelayCall(withStrict, USE_TOOL, { name: 'screen', arguments: { action: 'observe' } })).toEqual({ run: { name: 'screen', args: { action: 'observe' } } });
  });

  it('refuses an unknown tool name', () => {
    expect(routeRelayCall(plan, USE_TOOL, { name: 'nope' }).answer.isError).toBe(true);
    expect(routeRelayCall(plan, DESCRIBE_TOOL, { name: 'nope' }).answer.isError).toBe(true);
  });
});
