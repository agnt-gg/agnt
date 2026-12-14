import { describe, it, expect } from 'vitest';
import {
  textOf,
  imageBlocksOf,
  splitSystemMessages,
  trailingToolResults,
  toMcpTools,
  buildSystemPrompt,
  renderPrompt,
  renderTurn,
  renderFollowing,
  toOpenAiUsage,
  resolveModelSelection,
  relayToolNameOf,
  toolCallLabel,
  RELAY_TOOL_PREFIX,
} from './transcript.js';

const call = (id, name, args = '{}') => ({ id, type: 'function', function: { name, arguments: args } });

describe('relayToolNameOf / toolCallLabel', () => {
  // Shape captured from agy 1.5.27 session/request_permission.
  const mcpCall = (ServerName, ToolName = 'list_files') => {
    const input = { Arguments: { path: '.' }, ServerName, ToolName };
    return { toolCallId: 'call_1', name: 'call_mcp_tool', args: input, rawInput: input, title: `MCP Tool ${ToolName}`, kind: 'execute' };
  };

  it('recognises the legacy mcp_agnt_ prefix', () => {
    expect(relayToolNameOf({ name: `${RELAY_TOOL_PREFIX}web_search`, title: `Run ${RELAY_TOOL_PREFIX}web_search` })).toBe('web_search');
  });

  it('recognises call_mcp_tool on the agnt server, with or without the in-use suffix', () => {
    expect(relayToolNameOf(mcpCall('agnt'))).toBe('list_files');
    expect(relayToolNameOf(mcpCall('agnt_e7cc5871'))).toBe('list_files');
    expect(relayToolNameOf({ name: 'call_mcp_tool', args: { ServerName: 'agnt', ToolName: 'use_tool' } })).toBe('use_tool');
  });

  it('rejects built-ins, other servers and lookalike names', () => {
    for (const toolCall of [
      { name: 'run_command', title: 'echo probe' },
      { name: 'read_file', title: 'File C:/secret.txt' },
      mcpCall('chrome_devtools', 'evaluate_script'),
      mcpCall('agnt_evil'),
      mcpCall('agnt_E7CC5871'),
      mcpCall('xagnt'),
      mcpCall('agnt', ''),
      { name: 'call_mcp_tool' },
      { title: 'Run mcp_agnt_lookup' },
      {},
    ]) expect(relayToolNameOf(toolCall)).toBeNull();
  });

  it('labels refused calls by server and tool', () => {
    expect(toolCallLabel(mcpCall('chrome_devtools', 'evaluate_script'))).toBe('chrome_devtools/evaluate_script');
    expect(toolCallLabel({ name: 'run_command', title: 'echo probe' })).toBe('run_command');
    expect(toolCallLabel({ title: 'File C:/x' })).toBe('File C:/x');
    expect(toolCallLabel({})).toBe('a built-in tool');
  });
});

describe('textOf / imageBlocksOf', () => {
  it('flattens strings and content parts, marking images', () => {
    expect(textOf('hi')).toBe('hi');
    expect(textOf([{ type: 'text', text: 'a' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }, { type: 'text', text: 'b' }])).toBe('a\n[image]\nb');
    expect(textOf(null)).toBe('');
  });

  it('turns data: image URLs into ACP image blocks and ignores remote URLs', () => {
    const blocks = imageBlocksOf([
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD' } },
      { type: 'image_url', image_url: { url: 'https://example.com/x.png' } },
    ]);
    expect(blocks).toEqual([{ type: 'image', mimeType: 'image/jpeg', data: 'QUJD' }]);
  });
});

describe('splitSystemMessages', () => {
  it('joins system and developer messages and keeps the rest in order', () => {
    const { systemText, conversation } = splitSystemMessages([
      { role: 'system', content: 'one' },
      { role: 'user', content: 'u' },
      { role: 'developer', content: [{ type: 'text', text: 'two' }] },
      null,
    ]);
    expect(systemText).toBe('one\n\ntwo');
    expect(conversation).toEqual([{ role: 'user', content: 'u' }]);
  });
});

describe('trailingToolResults', () => {
  it('finds the results after the last assistant tool call, plus later messages', () => {
    const conversation = [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: '', tool_calls: [call('c1', 'a'), call('c2', 'b')] },
      { role: 'tool', tool_call_id: 'c1', content: 'r1' },
      { role: 'tool', tool_call_id: 'c2', content: [{ type: 'text', text: 'r2' }] },
      { role: 'user', content: 'steer' },
    ];
    expect(trailingToolResults(conversation)).toEqual({
      toolResults: [{ toolCallId: 'c1', text: 'r1' }, { toolCallId: 'c2', text: 'r2' }],
      following: [{ role: 'user', content: 'steer' }],
    });
  });

  it('is null when the conversation ends with a user turn or an answer', () => {
    expect(trailingToolResults([{ role: 'user', content: 'q' }])).toBeNull();
    expect(trailingToolResults([{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }])).toBeNull();
  });

  it('is null for tool results with no assistant tool call before them', () => {
    expect(trailingToolResults([{ role: 'tool', tool_call_id: 'x', content: 'r' }])).toBeNull();
  });
});

describe('toMcpTools', () => {
  it('maps OpenAI function tools to MCP definitions with a default schema', () => {
    expect(toMcpTools([
      { type: 'function', function: { name: 'web_search', description: 'Search', parameters: { type: 'object', properties: { q: { type: 'string' } } } } },
      { type: 'function', function: { name: 'bare' } },
      { type: 'function', function: {} },
    ])).toEqual([
      { name: 'web_search', description: 'Search', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } },
      { name: 'bare', description: '', inputSchema: { type: 'object', properties: {} } },
    ]);
  });
});

describe('buildSystemPrompt', () => {
  it('puts AGNT instructions first in precedence and names the tool prefix', () => {
    const prompt = buildSystemPrompt('You are Annie.');
    expect(prompt).toContain('<agnt_instructions>\nYou are Annie.\n</agnt_instructions>');
    expect(prompt).toContain(`${RELAY_TOOL_PREFIX}web_search`);
    expect(prompt).toMatch(/take precedence/);
  });
});

describe('renderPrompt', () => {
  it('sends a lone user message as-is, with its images', () => {
    const blocks = renderPrompt([{ role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }] }]);
    expect(blocks).toEqual([{ type: 'text', text: 'look\n[image]' }, { type: 'image', mimeType: 'image/png', data: 'AAA' }]);
  });

  it('renders history with tool calls and results, then the latest user message', () => {
    const [history, latest] = renderPrompt([
      { role: 'user', content: 'find it' },
      { role: 'assistant', content: 'Looking.', tool_calls: [call('c1', 'web_search', '{"query":"x"}')] },
      { role: 'tool', tool_call_id: 'c1', content: 'found x' },
      { role: 'assistant', content: 'It is x.' },
      { role: 'user', content: 'thanks' },
    ]);
    expect(history.text).toContain('<turn role="user">\nfind it\n</turn>');
    expect(history.text).toContain('[called tool web_search with {"query":"x"}]');
    expect(history.text).toContain('<turn role="tool_result" tool="web_search">\nfound x\n</turn>');
    expect(latest).toEqual({ type: 'text', text: 'Latest user message:\nthanks' });
  });

  it('asks the model to continue when the conversation ends in tool results', () => {
    const blocks = renderPrompt([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: '', tool_calls: [call('c1', 't')] },
      { role: 'tool', tool_call_id: 'c1', content: 'done' },
    ]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].text).toMatch(/Continue from the latest tool results/);
  });

  it('never sends an empty prompt', () => {
    expect(renderPrompt([])).toEqual([{ type: 'text', text: '(empty message)' }]);
  });

  it('clips very large historical tool results', () => {
    const [history] = renderPrompt([
      { role: 'assistant', content: '', tool_calls: [call('c1', 't')] },
      { role: 'tool', tool_call_id: 'c1', content: 'x'.repeat(70_000) },
      { role: 'user', content: 'next' },
    ]);
    expect(history.text).toMatch(/\[\.\.\. 66000 more characters\]/);
  });

  it('keeps the newest turns of a very long history', () => {
    const turns = Array.from({ length: 400 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `turn ${i} ${'y'.repeat(1_000)}` }));
    const [history, latest] = renderPrompt([...turns, { role: 'user', content: 'now' }]);
    expect(history.text).toContain('[earlier conversation omitted]');
    expect(history.text).toContain('turn 399 ');
    expect(history.text).not.toContain('turn 0 ');
    expect(history.text.length).toBeLessThan(160_000);
    expect(latest.text).toMatch(/now$/);
  });
});

describe('renderTurn', () => {
  it('sends only the new user messages, with their images', () => {
    expect(renderTurn([{ role: 'user', content: 'a' }, { role: 'user', content: [{ type: 'text', text: 'b' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }] }]))
      .toEqual([{ type: 'text', text: 'a' }, { type: 'text', text: 'b\n[image]' }, { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' }]);
    expect(renderTurn([])).toEqual([{ type: 'text', text: '(empty message)' }]);
  });
});

describe('renderFollowing', () => {
  it('joins the text of messages appended after tool results', () => {
    expect(renderFollowing([{ role: 'user', content: 'a' }, { role: 'user', content: [{ type: 'text', text: 'b' }] }])).toBe('a\n\nb');
  });
});

describe('toOpenAiUsage', () => {
  it('counts cached reads inside prompt tokens and keeps reasoning tokens', () => {
    expect(toOpenAiUsage({ inputTokens: 24592, outputTokens: 1516, cachedReadTokens: 30421, thoughtTokens: 1181 })).toEqual({
      prompt_tokens: 55013,
      completion_tokens: 1516,
      total_tokens: 56529,
      prompt_tokens_details: { cached_tokens: 30421 },
      completion_tokens_details: { reasoning_tokens: 1181 },
    });
    expect(toOpenAiUsage(null)).toBeUndefined();
  });
});

describe('resolveModelSelection', () => {
  const available = ['gemini-4-neon', 'gemini-3.8-flash', 'gpt-oss-120b-medium'];

  it('keeps an offered base id and maps the reasoning effort', () => {
    expect(resolveModelSelection('gemini-4-neon', 'medium', available)).toEqual({ model: 'gemini-4-neon', level: 'medium' });
    expect(resolveModelSelection('gemini-4-neon', 'max', available)).toEqual({ model: 'gemini-4-neon', level: 'xhigh' });
    expect(resolveModelSelection('gemini-4-neon', 'default', available)).toEqual({ model: 'gemini-4-neon', level: null });
  });

  it('splits a level-suffixed id, and an explicit effort wins over the suffix', () => {
    expect(resolveModelSelection('gemini-3.8-flash-low', undefined, available)).toEqual({ model: 'gemini-3.8-flash', level: 'low' });
    expect(resolveModelSelection('gemini-3.8-flash-low', 'high', available)).toEqual({ model: 'gemini-3.8-flash', level: 'high' });
  });

  it('does not split an id that is itself offered', () => {
    expect(resolveModelSelection('gpt-oss-120b-medium', undefined, available)).toEqual({ model: 'gpt-oss-120b-medium', level: null });
  });

  it('leaves an unknown id untouched for the caller to reject', () => {
    expect(resolveModelSelection('gpt-9', undefined, available)).toEqual({ model: 'gpt-9', level: null });
  });
});
