/**
 * The tools that need access level "full" must cover AGNT's own groups of
 * tools that work directly on the computer. A tool added to one of those
 * groups in the backend fails this test until access.js lists it too.
 */
import { describe, it, expect } from 'vitest';
import { TOOL_GROUPS } from '../../backend/src/services/orchestrator/toolSelector.js';
import { LOCAL_MACHINE_TOOLS } from '../src/access.js';

const WHOLE_GROUPS = ['shell', 'artifact_code', 'computer', 'browser', 'tool_authoring', 'plugin_authoring'];
const FROM_CORE = ['execute_javascript_code', 'file_operations'];

describe('LOCAL_MACHINE_TOOLS', () => {
  it.each(WHOLE_GROUPS)('includes every tool in the %s group', (group) => {
    expect(TOOL_GROUPS[group], `toolSelector.js has no "${group}" group`).toBeDefined();
    const missing = TOOL_GROUPS[group].filter((name) => name !== 'get_agnt_api' && !LOCAL_MACHINE_TOOLS.has(name));
    expect(missing).toEqual([]);
  });

  it('includes the code and file tools of the core group', () => {
    for (const name of FROM_CORE) expect(TOOL_GROUPS.core).toContain(name);
    expect(FROM_CORE.filter((name) => !LOCAL_MACHINE_TOOLS.has(name))).toEqual([]);
  });
});
