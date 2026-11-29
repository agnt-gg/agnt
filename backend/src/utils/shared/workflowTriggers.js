import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const library = require('../../tools/toolLibrary.json');

export const PAID_TRIGGERS = Object.freeze(
  new Set((library.triggers || []).filter((tool) => tool.requiresPro).map((tool) => tool.type))
);

export function paidTriggersIn(workflow) {
  const nodes = Array.isArray(workflow?.nodes) ? workflow.nodes : [];
  return [...new Set(nodes.map((node) => node?.type).filter((type) => PAID_TRIGGERS.has(type)))];
}
