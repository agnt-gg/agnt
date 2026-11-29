import { readOrchestratorSource } from './orchestrator/turn/orchestratorSource.js';
// Wiring assertions complement the behavioral inference/transport tests. The
// orchestrator's source-only contract tests are not discoverable by `related`.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
const source = readOrchestratorSource();

describe('local context wiring', () => {
  it('measures the loaded server before admitting tools', () => {
    const measure = source.indexOf('localContextBudget = await localInference.measure');
    const cap = source.indexOf('const capResult = capToolsToBudget');
    expect(measure).toBeGreaterThan(0);
    expect(measure).toBeLessThan(cap);
    expect(source).toMatch(/hardTokenLimit: !!(?:turn\.)?localContextBudget/);
    expect(source).toMatch(/getLocalToolBudget\((?:turn\.)?model, (?:turn\.)?localContextBudget, (?:turn\.)?messages\)/);
  });
  it('carries the loaded window through every context-management call', () => {
    const calls = [...source.matchAll(/manageContext\((?:turn\.)?messages, (?:turn\.)?model, (?:turn\.)?finalToolSchemas, (?:turn\.)?normalizedProvider, \{([\s\S]*?)\}\)/g)];
    expect(calls.length).toBeGreaterThanOrEqual(5);
    for (const call of calls) expect(call[1]).toMatch(/\.\.\.(?:turn\.)?localContextBudget/);
  });
  it('re-budgets after discovery and does not undo local context reductions for caching', () => {
    const discovery = source.indexOf('// Dynamic tool loading:');
    const rebudget = source.indexOf('localContextBudget = await localInference.measure', discovery);
    expect(rebudget).toBeGreaterThan(discovery);
    expect(rebudget).toBeLessThan(source.indexOf('let loopContextResult = manageContext', discovery));
    expect(source).toMatch(/const canRevert = (?:turn\.)?normalizedProvider !== 'openai-codex' && !(?:turn\.)?localContextBudget/);
  });
  it('keeps local on one tier and surfaces a failed local run as an error event', () => {
    expect(source).toMatch(/if \(isLocalProvider\((?:turn\.)?normalizedProvider\)\) providerChain = providerChain\.slice\(0, 1\);/);
    const recovery = source.slice(source.indexOf('LLM adapter recovered from error'), source.indexOf('LLM adapter recovered from error') + 1000);
    expect(recovery).toMatch(/isLocalProvider\((?:turn\.)?normalizedProvider\)/);
    expect(recovery).toContain("sendEvent('error'");
  });
});
