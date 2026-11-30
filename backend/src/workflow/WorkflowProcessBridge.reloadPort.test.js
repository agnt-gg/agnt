import { it, expect, vi } from 'vitest';
import workflowProcessBridge from './WorkflowProcessBridge.js';
import { getPort } from '../utils/runtimePorts.js';

// Plugin install and reload reach the workflow process through this port.
it('the workflow.reloadPlugins port reloads plugins on the bridge', async () => {
  const reload = vi.spyOn(workflowProcessBridge, 'reloadPlugins').mockResolvedValue({ success: true });
  try {
    await expect(getPort('workflow.reloadPlugins')()).resolves.toEqual({ success: true });
    expect(reload).toHaveBeenCalledTimes(1);
  } finally {
    reload.mockRestore();
  }
});
