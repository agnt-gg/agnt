import { DEFAULTS as SEARCH_DEFAULTS } from './fileSearch.js';
const PATH_PARAM_DESC =
  'Path to the file. Relative paths resolve against the workspace (e.g. "my-project/index.js"). ' +
  'Absolute paths are also accepted and may point anywhere on disk (e.g. "C:\\\\path\\\\to\\\\file.js" or "/path/to/file.js").';

export const MAX_READ_CHARS = 80_000;

/**
 * Get tool schemas for code chat context
 */
export function getCodeToolSchemas() {
  return [
    {
      type: 'function',
      function: {
        name: 'read_file',
        description:
          'Read a file from the workspace. Returns the exact text plus size, line count and a content hash. ' +
          `Reads are capped at ${MAX_READ_CHARS.toLocaleString('en-US')} characters — use offset/limit to page through anything larger. ` +
          'Text returned here is byte-exact and safe to copy verbatim into an edit_file search string.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: PATH_PARAM_DESC },
            offset: {
              type: 'integer',
              description: 'Optional 1-based line number to start reading from. Use with limit to page through a large file.',
            },
            limit: {
              type: 'integer',
              description: 'Optional number of lines to return, starting at offset.',
            },
          },
          required: ['path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'write_file',
        description:
          'Write content to a file in the workspace. Creates the file and any parent directories if they do not exist. ' +
          'Use this only for creating NEW files or complete rewrites — it replaces the entire file. ' +
          'For targeted changes use edit_file, which cannot destroy content it was not shown.',
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: 'Path to the file. Relative paths resolve against the workspace (e.g. "my-project/hello.py"). Absolute paths are also accepted and may point anywhere on disk.',
            },
            content: {
              type: 'string',
              description: 'The full file content to write',
            },
          },
          required: ['path', 'content'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'edit_file',
        description:
          'Apply surgical search/replace edits to an existing file. Each edit is a { search, replace } pair. ' +
          'Search strings must match text that is actually in the file right now — read it first if you are not certain. ' +
          'Edits are ALL-OR-NOTHING: if any search misses, nothing is written and the response tells you what the file actually says. ' +
          'A search that matches more than once is refused rather than applied to the first hit; add surrounding context or set replace_all.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: PATH_PARAM_DESC },
            edits: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  search: { type: 'string', description: 'Exact string to find in the current file content' },
                  replace: { type: 'string', description: 'Replacement string' },
                  replace_all: {
                    type: 'boolean',
                    description: 'Replace every occurrence instead of failing when the search string is not unique. Default false.',
                  },
                },
                required: ['search', 'replace'],
              },
              description: 'Array of search/replace pairs to apply sequentially',
            },
            description: {
              type: 'string',
              description: 'Brief summary of what these edits accomplish (optional, used only to label the result)',
            },
            expectedHash: {
              type: 'string',
              description: 'Optional compare-and-swap content hash (stale.currentHash) after inspecting staleRecovery.',
            },
          },
          // `description` is deliberately NOT required: it is read only at the
          // end of the case body to label the success message (`Applied N/M
          // edits to <path>: <description>`). The edit itself succeeds
          // identically without it, and 3 real production calls did exactly
          // that. `required` should describe what execution depends on.
          //
          // This is schema hygiene, not a safety control — the pre-execution
          // guard blocks only calls where EVERY required parameter is absent
          // (see toolArgGuard.js), so an omitted description was never at risk
          // of being blocked. Stating it accurately anyway keeps the array
          // meaningful for the model and for any future consumer.
          required: ['path', 'edits'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'list_files',
        description: 'List files and directories in the workspace at the given path (one level). Use glob_files to search recursively.',
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: 'Directory path. Relative paths resolve against the workspace (e.g. "my-project/src"). Absolute paths are also accepted and may point anywhere on disk. Defaults to workspace root.',
            },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'grep_files',
        description:
          'Search file CONTENTS for a regular expression, recursively. Returns matching lines with their file path and line number. ' +
          'Use this instead of shelling out to grep/findstr/rg — it is platform independent, skips node_modules/dist/.git and binaries, and returns structured results.',
        parameters: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: 'JavaScript regular expression to search for (or a literal string when literal=true).' },
            path: { type: 'string', description: 'File or directory to search. Defaults to the workspace root.' },
            glob: { type: 'string', description: 'Only search files whose path matches this glob, e.g. "**/*.js" or "*.test.js".' },
            literal: { type: 'boolean', description: 'Treat pattern as a literal string rather than a regex. Default false.' },
            ignore_case: { type: 'boolean', description: 'Case-insensitive search. Default false.' },
            context: { type: 'integer', description: 'Lines of surrounding context to include with each match (0-3). Default 0.' },
            max_results: { type: 'integer', description: `Maximum matching lines to return. Default ${SEARCH_DEFAULTS.maxResults}, cap ${SEARCH_DEFAULTS.maxResultsCap}.` },
          },
          required: ['pattern'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'glob_files',
        description:
          'Find files by PATH pattern, recursively, sorted most-recently-modified first. Supports **, *, ? and {a,b}. ' +
          'A pattern with no "/" matches the file name at any depth, so "*.test.js" finds every test file.',
        parameters: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: 'Glob pattern, e.g. "**/*.vue", "src/**/index.js" or "*.test.js".' },
            path: { type: 'string', description: 'Directory to search under. Defaults to the workspace root.' },
            max_results: { type: 'integer', description: `Maximum files to return. Default ${SEARCH_DEFAULTS.maxGlobResults}, cap ${SEARCH_DEFAULTS.maxGlobResultsCap}.` },
          },
          required: ['pattern'],
        },
      },
    },
  ];
}
