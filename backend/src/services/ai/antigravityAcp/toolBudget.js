/**
 * Fits AGNT's tools into the room agy gives an ACP session's MCP tools.
 *
 * agy loads every tool from a session's MCP server up front and keeps only
 * what fits a fixed budget, dropping the largest tools entirely
 * (google-antigravity/antigravity-cli#1530). Left to agy, the biggest tools
 * (computer use, browser, code) would vanish. Instead AGNT lists tools in its
 * own order until the budget is spent; the rest stay callable through
 * `use_tool`, and `describe_tool` returns any tool's full definition.
 */

import { validateToolCall } from '../../../utils/shared/toolValidator.js';

export const USE_TOOL = 'use_tool';
export const DESCRIBE_TOOL = 'describe_tool';

/** Serialized tool-definition characters agy keeps (measured: it drops the largest past ~50k). */
export const AGY_TOOL_BUDGET_CHARS = 36_000;
const NAME_OVERHEAD_CHARS = 40;
const CATALOG_LIMIT_CHARS = 6_000;

const sizeOf = (tool) => JSON.stringify(tool).length + NAME_OVERHEAD_CHARS;
const firstSentence = (text) => {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  const end = clean.search(/[.!?](\s|$)/);
  const sentence = end === -1 ? clean : clean.slice(0, end + 1);
  return sentence.length > 100 ? `${sentence.slice(0, 99)}…` : sentence;
};

function catalogOf(deferred) {
  const described = deferred.map((tool) => `- ${tool.name}: ${firstSentence(tool.description)}`).join('\n');
  if (described.length <= CATALOG_LIMIT_CHARS) return described;
  const names = deferred.map((tool) => tool.name).join(', ');
  return names.length <= CATALOG_LIMIT_CHARS ? names : `${names.slice(0, CATALOG_LIMIT_CHARS - 40)}… (ask describe_tool for any name)`;
}

/** Room the two helper tools can take, whatever is deferred: their text plus the capped catalog. */
const HELPER_RESERVE_CHARS = JSON.stringify(helperTools([])).length + CATALOG_LIMIT_CHARS + 3 * NAME_OVERHEAD_CHARS;

function helperTools(deferred) {
  const catalog = catalogOf(deferred);
  return [
    {
      name: DESCRIBE_TOOL,
      description: `Returns the full definition (parameters) of one of your tools. Use it before use_tool for a tool not listed directly. Tools reachable this way:\n${catalog}`,
      inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'The tool name.' } }, required: ['name'] },
    },
    {
      name: USE_TOOL,
      description: 'Runs one of your tools that is not listed directly (see describe_tool for the list). Give its exact name and its arguments.',
      inputSchema: { type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object' } }, required: ['name'] },
    },
  ];
}

/**
 * @param {Array<{name, description, inputSchema}>} tools  MCP tool definitions, in AGNT's order
 * @returns {{ listed: object[], deferred: object[], byName: Map<string, object> }}
 */
export function planToolList(tools = [], { budgetChars = AGY_TOOL_BUDGET_CHARS } = {}) {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const total = tools.reduce((sum, tool) => sum + sizeOf(tool), 0);
  if (total <= budgetChars) return { listed: tools, deferred: [], byName };

  let room = budgetChars - HELPER_RESERVE_CHARS;
  const listed = [];
  const deferred = [];
  for (const tool of tools) {
    const size = sizeOf(tool);
    if (size <= room) { listed.push(tool); room -= size; } else deferred.push(tool);
  }
  return { listed: [...listed, ...helperTools(deferred)], deferred, byName };
}

/**
 * What to do with a call the model made through the relay:
 * answer it here (describe_tool, or a bad use_tool), or run `name` with `args` in AGNT.
 */
export function routeRelayCall(plan, name, args = {}) {
  if (name === DESCRIBE_TOOL && plan.deferred.length) {
    const tool = plan.byName.get(String(args.name || ''));
    if (!tool) return { answer: { text: `No tool named "${args.name}". Tools: ${[...plan.byName.keys()].join(', ')}`, isError: true } };
    return { answer: { text: JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.inputSchema }), isError: false } };
  }
  if (name === USE_TOOL && plan.deferred.length) {
    const inner = String(args.name || '');
    if (!plan.byName.has(inner)) return { answer: { text: `No tool named "${inner}". Use describe_tool to see the tools you can run.`, isError: true } };
    const innerArgs = args.arguments && typeof args.arguments === 'object' ? args.arguments : {};
    // The model has not seen this tool's parameters, so check them here, where it can
    // still correct them in the same turn, with the same validator AGNT applies.
    const tool = plan.byName.get(inner);
    const check = validateToolCall(
      { function: { name: inner, arguments: JSON.stringify(innerArgs) } },
      [{ type: 'function', function: { name: inner, parameters: tool.inputSchema } }],
    );
    if (!check.valid) {
      return { answer: {
        text: `The arguments for ${inner} were not valid (${check.errors.join('; ')}). Call use_tool again with arguments that match this definition: ${JSON.stringify({ name: inner, description: tool.description, parameters: tool.inputSchema })}`,
        isError: true,
      } };
    }
    return { run: { name: inner, args: innerArgs } };
  }
  return { run: { name, args } };
}
