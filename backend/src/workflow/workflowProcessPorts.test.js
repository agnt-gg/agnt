import { describe, it, expect, vi } from 'vitest';
import { loadWorkflowProcessPorts, WORKFLOW_PROCESS_PORTS } from './workflowProcessPorts.js';

describe('loadWorkflowProcessPorts', () => {
  it('loads only the providers whose port is not registered yet', async () => {
    const registered = new Set(['already.there']);
    const loadPresent = vi.fn();
    const loadAbsent = vi.fn(async () => registered.add('not.yet'));
    const problems = await loadWorkflowProcessPorts({ 'already.there': loadPresent, 'not.yet': loadAbsent }, (name) => registered.has(name));
    expect(problems).toEqual([]);
    expect(loadPresent).not.toHaveBeenCalled();
    expect(loadAbsent).toHaveBeenCalledTimes(1);
  });

  it('reports a provider that fails to load and still loads the ones after it', async () => {
    const registered = new Set();
    const problems = await loadWorkflowProcessPorts(
      {
        'breaks.onImport': async () => { throw new Error('boom'); },
        'works.after': async () => registered.add('works.after'),
      },
      (name) => registered.has(name),
    );
    expect(problems).toEqual(['breaks.onImport: its provider failed to load (boom)']);
    expect(registered.has('works.after')).toBe(true);
  });

  it('reports a provider that loads without registering its port', async () => {
    const problems = await loadWorkflowProcessPorts({ 'never.registered': async () => {} }, () => false);
    expect(problems).toEqual(['never.registered: its provider loaded but did not register it']);
  });

  it('names each required port once', () => {
    expect(new Set(WORKFLOW_PROCESS_PORTS).size).toBe(WORKFLOW_PROCESS_PORTS.length);
    expect(WORKFLOW_PROCESS_PORTS).toEqual(expect.arrayContaining(['workspace.getRootSync', 'orchestrator.getAgentContext', 'plugins.getOAuthAccessToken']));
  });
});
