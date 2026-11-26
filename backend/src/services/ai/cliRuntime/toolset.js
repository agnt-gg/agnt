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

/** @returns {{ tools: {alias,name,description,inputSchema}[], byAlias: Map<string,string>, fingerprint: string }} */
export function buildToolset(tools = [], { maxNameLength = 64 } = {}) {
  const entries = [];
  const byAlias = new Map();
  for (const tool of tools) {
    const { name, description, inputSchema } = toolDefinition(tool);
    if (!name) continue;
    const valid = /^[a-zA-Z0-9_-]+$/.test(name) && name.length <= maxNameLength;
    const alias = valid ? name : `${name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, maxNameLength - 13)}_${digest(name)}`;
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
