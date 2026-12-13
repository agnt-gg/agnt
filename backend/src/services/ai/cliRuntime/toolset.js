/**
 * AGNT's tools as a vendor app lists them: names the app accepts, the
 * original name kept for the way back, and `use_tool` for tools the loop
 * loads after the session started (discover_tools).
 */
import { createHash } from 'node:crypto';
import { appendComputerImages } from '../../computerUse/observationImages.js';

export const USE_TOOL = 'use_tool';

/**
 * Instructions for a call AGNT sends without a system prompt (a workflow AI
 * step). The apps need some instructions, and an empty one is rejected.
 */
export const NO_SYSTEM_PROMPT = 'You are a helpful assistant.';
export const instructionsFor = (systemPrompt) => (String(systemPrompt || '').trim() ? systemPrompt : NO_SYSTEM_PROMPT);
const digest = (text, length = 12) => createHash('sha256').update(String(text)).digest('hex').slice(0, length);

function toolDefinition(tool) {
  const fn = tool?.function || tool;
  return {
    name: fn?.name,
    description: fn?.description || '',
    inputSchema: fn?.parameters || fn?.input_schema || { type: 'object', properties: {} },
  };
}

/**
 * @param {object[]} tools
 * @param {object} [options]
 * @param {number} [options.maxNameLength]
 * @param {RegExp} [options.reservedName]  names the app keeps for its own tools; such a tool is listed under another name
 * @returns {{ tools: {alias,name,description,inputSchema}[], byAlias: Map<string,string>, fingerprint: string }}
 */
export function buildToolset(tools = [], { maxNameLength = 64, reservedName = null } = {}) {
  const entries = [];
  const byAlias = new Map();
  for (const tool of tools) {
    const { name, description, inputSchema } = toolDefinition(tool);
    if (!name) continue;
    const reserved = reservedName ? reservedName.test(name) : false;
    const valid = /^[a-zA-Z0-9_-]+$/.test(name) && name.length <= maxNameLength && !reserved;
    const readable = `${reserved ? 'tool_' : ''}${name.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    const alias = valid ? name : `${readable.slice(0, maxNameLength - 13)}_${digest(name)}`;
    if (byAlias.has(alias) || alias === USE_TOOL) continue;
    byAlias.set(alias, name);
    entries.push({ alias, name, description, inputSchema: inputSchema?.type ? inputSchema : { type: 'object', ...inputSchema } });
  }
  if (entries.length) {
    entries.push({
      alias: USE_TOOL,
      name: USE_TOOL,
      description: 'Run one of your tools that is not in this list, for example one you just loaded with discover_tools. Give its exact name and its arguments.',
      inputSchema: { type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object' } }, required: ['name'] },
    });
  }
  return { tools: entries, byAlias, fingerprint: digest(entries.map((entry) => entry.alias).sort().join(','), 16) };
}

/**
 * The deferred-tool style the app transports declare (deferredTools.js): AGNT
 * sends the resident tools plus any loaded ones in the tool array, and records
 * each load in the history, so the prefix an app has cached never changes.
 */
export const APP_DEFERRED_STYLE = 'tool-array';

/** Original names of the tools a toolset lists (without use_tool). */
export const toolNamesOf = (toolset) => new Set(toolset.tools.filter((tool) => tool.alias !== USE_TOOL).map((tool) => tool.name));

/**
 * Tools in `toolset` a running session was not started with, and the note that
 * gives the model their definitions; they are called through use_tool, so the
 * session keeps its listed tools (and its cached prefix) unchanged.
 * @returns {{ names: string[], note: string }}
 */
export function newToolsNote(toolset, knownNames) {
  const added = toolset.tools.filter((tool) => tool.alias !== USE_TOOL && !knownNames.has(tool.name));
  if (!added.length) return { names: [], note: '' };
  const definitions = added.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.inputSchema }));
  return {
    names: added.map((tool) => tool.name),
    note: `[Now available through ${USE_TOOL}: call ${USE_TOOL} with the tool's name and arguments.]\n${JSON.stringify(definitions)}`,
  };
}

/** True when the session lists a tool AGNT no longer offers. */
export const toolsWithdrawn = (toolset, knownNames) => {
  const offered = toolNamesOf(toolset);
  return [...knownNames].some((name) => !offered.has(name));
};

/** The tool call AGNT's loop runs, in the OpenAI shape it uses everywhere. */
export function agntToolCall(id, alias, input, byAlias) {
  if (alias === USE_TOOL) {
    return { id, type: 'function', function: { name: String(input?.name || ''), arguments: JSON.stringify(input?.arguments || {}) } };
  }
  return { id, type: 'function', function: { name: byAlias.get(alias) || alias, arguments: JSON.stringify(input || {}) } };
}

/**
 * The screenshot AGNT's computer-use tool took this round: the same notice and
 * image every other transport sends (appendComputerImages), as `format`
 * ('anthropic' or 'openai') content blocks. Null when there is none.
 */
export function computerObservation(context, format) {
  const images = context?.computerImages;
  if (!Array.isArray(images) || !images.length) return null;
  const [message] = appendComputerImages([], images, format, true);
  return { toolCallId: images[images.length - 1].toolCallId || null, blocks: message.content };
}

/** The result a screenshot belongs to: its own call, else the last result. */
export function observationTarget(results, observation) {
  if (!observation || !results.length) return null;
  return results.some((result) => result.id === observation.toolCallId) ? observation.toolCallId : results[results.length - 1].id;
}

/** Images AGNT attached to the turn (orchestrator vision path). */
export function contextImages(context) {
  return (context?.imageData || []).filter((image) => image?.data && image?.type && !image.unsupported);
}

/** An Error carrying the HTTP-like status AGNT's fallback logic reads. */
export function providerError(provider, message, status) {
  const error = new Error(message);
  error.status = status;
  error.provider = provider;
  return error;
}

export const fingerprintOf = (text, length = 24) => digest(text, length);
