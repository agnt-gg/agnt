import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../models/WorkflowModel.js', () => ({
  default: { findOne: vi.fn(async () => ({ user_id: 'scope:w', workflow_data: '{"nodes":[],"edges":[]}' })) },
}));
const { default: runWorkflow } = await import('./run-workflow.js');

const built = [];
class EngineDouble {
  constructor(workflow, workflowId, userId) {
    this.userId = userId;
    this.actorId = null;
    built.push(this);
  }
  async _executeWorkflow() { return { success: true, outputs: {}, errors: {} }; }
  async stopWorkflowListeners() {}
  async _updateWorkflowStatus() {}
}

beforeEach(() => { built.length = 0; });

describe('run-workflow', () => {
  it('a sub-workflow carries the actor of the run that started it', async () => {
    const parent = new EngineDouble({}, 'parent', 'scope:w');
    parent.actorId = 'member-2';
    const result = await runWorkflow.execute({ workflowId: 'child' }, {}, parent);
    expect(result.success).toBe(true);
    expect(built.at(-1)).not.toBe(parent);
    expect(built.at(-1).actorId).toBe('member-2');
  });

  it('a run with no separate actor starts its sub-workflow the same way', async () => {
    const parent = new EngineDouble({}, 'parent', 'scope:w');
    const result = await runWorkflow.execute({ workflowId: 'child' }, {}, parent);
    expect(result.success).toBe(true);
    expect(built.at(-1).actorId).toBeNull();
  });

  it('reports failure for a workflow it cannot start', async () => {
    const parent = new EngineDouble({}, 'parent', 'someone-else');
    const result = await runWorkflow.execute({ workflowId: 'child' }, {}, parent);
    expect(result.success).toBe(false);
    expect(built).toHaveLength(1);
  });
});
