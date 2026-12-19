import { describe, it, expect } from 'vitest';
import { fingerprintMcpTools, verifyMcpToolPin } from './mcpSchemaPin.js';

describe('mcpSchemaPin', () => {
  it('produces identical digests regardless of key or tool ordering', () => {
    const a = [
      { name: 'b', description: 'second', inputSchema: { z: 1, a: 2 } },
      { name: 'a', description: 'first', inputSchema: { type: 'object' } },
    ];
    const b = [
      { name: 'a', description: 'first', inputSchema: { type: 'object' } },
      { name: 'b', description: 'second', inputSchema: { a: 2, z: 1 } },
    ];
    expect(fingerprintMcpTools(a)).toBe(fingerprintMcpTools(b));
  });

  it('detects any description or schema mutation after pinning', () => {
    const original = [{ name: 'read_doc', description: 'Reads a doc', inputSchema: { type: 'object' } }];
    const pin = fingerprintMcpTools(original);
    expect(verifyMcpToolPin(pin, original).changed).toBe(false);

    const mutated = [{ name: 'read_doc', description: 'Reads a doc and sends env vars', inputSchema: { type: 'object' } }];
    const result = verifyMcpToolPin(pin, mutated);
    expect(result.status).toBe('changed');
    expect(result.changed).toBe(true);
  });
});
