import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveToolCapabilities } from './toolCapabilities.js';

const library = join(dirname(fileURLToPath(import.meta.url)), '../../tools/library');

/** Built-in node types with no entry yet. Adding a node type means registering it, or listing it here on purpose. */
const UNREGISTERED = new Set([
  'computer-use', 'run-sandbox', 'slop-connector', 'gmail-api',
  'audio-preview', 'chart-preview', 'code-preview', 'html-preview', 'image-preview', 'markdown-preview', 'media-preview', 'pdf-preview',
]);

function builtInNodeTypes() {
  const types = [];
  for (const category of ['actions', 'controls', 'utilities', 'triggers', 'widgets']) {
    for (const file of readdirSync(join(library, category)).filter((name) => name.endsWith('.js') && !name.includes('.test.'))) {
      const type = /static schema = \{[\s\S]*?\btype:\s*'([^']+)'/.exec(readFileSync(join(library, category, file), 'utf8'))?.[1];
      if (type) types.push(type);
    }
  }
  return types;
}

describe('built-in workflow node types', () => {
  const types = builtInNodeTypes();

  it('are found in the library', () => {
    expect(types.length).toBeGreaterThan(20);
    for (const type of ['for-loop', 'parallel-execution', 'run-workflow', 'delay']) expect(types).toContain(type);
  });

  it('are each registered, or listed as unregistered', () => {
    const missing = types.filter((type) => !resolveToolCapabilities(type, {}) && !UNREGISTERED.has(type));
    expect(missing).toEqual([]);
  });

  it('leave no stale name in the unregistered list', () => {
    const stale = [...UNREGISTERED].filter((type) => !types.includes(type) || resolveToolCapabilities(type, {}));
    expect(stale).toEqual([]);
  });

  it('register every flow-control node', () => {
    for (const type of ['delay', 'for-loop', 'parallel-execution', 'run-workflow']) expect(resolveToolCapabilities(type, {}), type).not.toBeNull();
  });
});
