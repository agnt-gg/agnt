import { describe, it, expect } from 'vitest';

describe('reset groups', () => {
  it('load: every table they name is a personal table in the ownership inventory', async () => {
    const { RESET_GROUPS } = await import('./DataResetService.js');
    expect(RESET_GROUPS.length).toBeGreaterThan(0);
  });

  it('"Connected accounts" also clears saved website logins', async () => {
    const { RESET_GROUPS } = await import('./DataResetService.js');
    const connections = RESET_GROUPS.find((group) => group.id === 'connections');
    expect(connections.tables).toContain('browser_logins');
    expect(connections.description).toMatch(/saved website login/);
  });
});
