import { getConnection } from '../../ai/connectionRuntime.js';
import { spawn } from '../../security/toolProcess.js';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import fetch from 'node-fetch';
import AGNT from '../../../libs/agnt2.js';
import { CODE_TOOL_HELPER, agntApiBase } from '../codeToolHelper.js';
import GrokBuildAuthManager from '../../auth/GrokBuildAuthManager.js';
import GrokBuildCliService from '../../ai/GrokBuildCliService.js';
import GrokBuildCliSessionManager from '../../ai/GrokBuildCliSessionManager.js';
import CodexCliService from '../../ai/CodexCliService.js';
import CodexCliSessionManager from '../../ai/CodexCliSessionManager.js';
import CursorCliService from '../../ai/CursorCliService.js';
import { hiddenOnThisInstance, isMissingProgramError, notInstalledMessage } from '../localCliTools.js';
import { augmentEnvPath } from '../../../utils/envPath.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.resolve(path.dirname(__filename), '..');

const responseConnection = getConnection('openai-codex');


// Cached lazy imports — resolved once, reused forever
let _codeToolsMod = null;

async function _getCodeTools() {
  if (!_codeToolsMod) _codeToolsMod = await import('../codeTools.js');
  return _codeToolsMod;
}

export const execTools = {

  execute_javascript_code: {
    schema: {
      type: 'function',
      function: {
        name: 'execute_javascript_code',
        description:
          'Executes JavaScript code in Node.js (NOT a browser — no localStorage/document/window). Code is auto-wrapped in async IIFE so top-level await works. Use console.log() for output (return does nothing). Call any AGNT tool from the code with `await agnt.tool(name, args)`: it returns the tool\'s result and throws if the tool fails. Use it to make many calls in one step (loops, Promise.all fan-out, filtering a large result) and print only what you need. For other AGNT API calls: define a fetchJSON helper using process.env.AGNT_AUTH_TOKEN (auto-provided) as Bearer token, then call it. Pattern: `async function fetchJSON(ep, opts={}) { const r = await fetch("http://localhost:' + (process.env.PORT || 3333) + '/api"+ep, {...opts, headers:{"Authorization":"Bearer "+process.env.AGNT_AUTH_TOKEN,"Content-Type":"application/json",...opts.headers}}); return r.json(); } const data = await fetchJSON("/agents/"); console.log(JSON.stringify(data,null,2));`',
        parameters: {
          type: 'object',
          properties: {
            code: {
              type: 'string',
              description:
                "JavaScript code to execute in Node.js. Top-level await works. Use console.log() for output. Call AGNT tools with await agnt.tool(name, args). For other AGNT API calls, define a fetchJSON() helper with process.env.AGNT_AUTH_TOKEN as Bearer token — never use localStorage (doesn't exist in Node.js).",
            },
            timeoutSeconds: {
              type: 'number',
              description: 'Optional. How long the script may run before it is stopped, in seconds (default 30, max 600). Raise it for scripts that wait on slow calls such as sandbox_run or long API requests.',
            },
          },
          required: ['code'],
        },
      },
    },
    execute: async ({ code: codeString, timeoutSeconds }, authToken, context) => {
      if (!codeString || typeof codeString !== 'string') {
        return JSON.stringify({ success: false, error: 'Invalid code provided. Code must be a non-empty string.' });
      }
      const abortSignal = context?.abortSignal;
      if (abortSignal?.aborted) {
        return JSON.stringify({ success: false, cancelled: true, error: 'Not run: the run was stopped.' });
      }
      console.log(`Tool call: executeJavaScriptCode with code: \n${codeString}`);

      // The helper shares the wrapper's first line, so the script's own line
      // numbers are the same as without it.
      const wrappedCode = `${CODE_TOOL_HELPER} (async () => {\n${codeString}\n})().catch(e => { console.error(e); process.exit(1); });`;

      // Restore user tool paths (Homebrew, ~/.local/bin, version managers) —
      // GUI-launched servers on macOS inherit a minimal PATH. No-op on Windows.
      const env = augmentEnvPath({ ...process.env });
      if (authToken) {
        let token = authToken;
        if (token.toLowerCase().startsWith('bearer ')) {
          token = token.substring(7);
        }
        env.AGNT_AUTH_TOKEN = token;
      }
      env.AGNT_API_BASE = agntApiBase();
      if (typeof context?.executionId === 'string' && context.executionId) env.AGNT_PARENT_EXECUTION_ID = context.executionId;
      else delete env.AGNT_PARENT_EXECUTION_ID;

      // Resolve workspace path for NODE_PATH (cached import)
      let workspaceCwd;
      try {
        const { getWorkspaceRootPath } = await _getCodeTools();
        workspaceCwd = await getWorkspaceRootPath();
        const workspaceNodeModules = path.join(workspaceCwd, 'node_modules');
        env.NODE_PATH = env.NODE_PATH
          ? workspaceNodeModules + path.delimiter + env.NODE_PATH
          : workspaceNodeModules;
      } catch (e) {
        console.warn('[execute_javascript_code] Could not resolve workspace path:', e.message);
      }

      // A script waiting on slow calls (several sandbox_run calls, each starting a cloud machine) passed the
      // fixed 30s and was killed, reported only as "Process exited with code null". Callers choose up to 600s,
      // and a timeout says that it was one.
      const limitSeconds = Math.min(Math.max(Math.round(Number(timeoutSeconds) || 30), 1), 600);
      const timeoutMs = limitSeconds * 1000;
      return new Promise((resolve) => {
        // A sandbox refusal (or a missing launcher) throws from spawn: report it as this tool's result.
        let nodeProcess;
        try {
          nodeProcess = spawn('node', ['-e', wrappedCode], { timeout: timeoutMs, env, cwd: workspaceCwd });
        } catch (error) {
          resolve(JSON.stringify({ success: false, error: error.message, ...(error.code ? { code: error.code } : {}) }));
          return;
        }
        let stdout = '';
        let stderr = '';

        // Stop ends the script, and with it any agnt.tool() calls it would still make.
        let cancelled = false;
        const onAbort = () => {
          cancelled = true;
          nodeProcess.kill();
        };
        abortSignal?.addEventListener('abort', onAbort, { once: true });
        if (abortSignal?.aborted) onAbort(); // stopped while the workspace path was resolving

        nodeProcess.stdout.on('data', (data) => {
          stdout += data.toString();
        });

        nodeProcess.stderr.on('data', (data) => {
          stderr += data.toString();
        });

        nodeProcess.on('close', (code, signal) => {
          abortSignal?.removeEventListener('abort', onAbort);
          if (cancelled) {
            resolve(JSON.stringify({ success: false, cancelled: true, stdout: stdout.trim(), stderr: 'Stopped: the run was stopped.' + (stderr.trim() ? ' ' + stderr.trim() : '') }));
          } else if (code === 0) {
            resolve(JSON.stringify({ success: true, stdout: stdout.trim(), stderr: stderr.trim() }));
          } else if (code === null) {
            resolve(JSON.stringify({ success: false, timedOut: signal === 'SIGTERM', stdout: stdout.trim(), stderr: (signal === 'SIGTERM' ? `Stopped after ${limitSeconds}s: the script ran past its time limit. Pass timeoutSeconds (up to 600) for longer scripts.` : `Stopped by signal ${signal}.`) + (stderr.trim() ? ' ' + stderr.trim() : '') }));
          } else {
            resolve(JSON.stringify({ success: false, stdout: stdout.trim(), stderr: `Process exited with code ${code}: ${stderr.trim()}` }));
          }
        });

        nodeProcess.on('error', (err) => {
          abortSignal?.removeEventListener('abort', onAbort);
          console.error('Failed to start subprocess for code execution:', err);
          resolve(JSON.stringify({ success: false, error: `Failed to start subprocess: ${err.message}` }));
        });

        nodeProcess.on('timeout', () => {
          nodeProcess.kill();
          resolve(JSON.stringify({ success: false, error: 'Code execution timed out after 30 seconds.' }));
        });
      });
    },
  },

  execute_shell_command: {
    schema: {
      type: 'function',
      function: {
        name: 'execute_shell_command',
        description:
          `Executes a shell command in a specified directory. Useful for running build tools, package managers (like npm, pip), or other system commands. Defaults to the workspace directory.

The command runs in the OS-native shell — cmd.exe on Windows, /bin/sh on macOS/Linux. The EXECUTION ENVIRONMENT section of the system prompt lists the active shell and its syntax rules; follow them. Common pitfalls:
- One logical command per call. Do NOT embed literal newlines inside a single command string on Windows cmd.exe — they will be mangled and stdout will come back empty. Chain with the shell's operator (&& / & / ;) instead.
- For multi-line scripts (Python, Node, shell), write the script to a file first with write_file, then execute the file. Avoid passing multi-line code via -c "..." on Windows.
- If stdout is empty but success is true, the command likely failed to parse in the shell — re-check the syntax against the EXECUTION ENVIRONMENT rules before retrying.`,
        parameters: {
          type: 'object',
          properties: {
            command: {
              type: 'string',
              description:
                "The shell command to execute (e.g., 'npm install', 'python --version'). Must be valid syntax for the host shell (cmd.exe on Windows, /bin/sh on POSIX) — see EXECUTION ENVIRONMENT in the system prompt.",
            },
            cwd: {
              type: 'string',
              description: 'The working directory from which to run the command. Defaults to the workspace directory. For npm install, always use the workspace.',
              default: '.',
            },
            timeoutMs: {
              type: 'number',
              default: 120000,
              description:
                'Max wall-clock time in milliseconds before the process tree is force-killed. Default 120000 (2 min). Pass 0 to disable the timeout — use this for long-running background work, ALWAYS combined with _executeAsync: true so the user keeps a Stop button. For finite long jobs (big builds, training runs, gauntlets), pass an explicit number (e.g. 3600000 for 1 hour).',
            },
          },
          required: ['command'],
        },
      },
    },
    execute: async ({ command, cwd = '.', timeoutMs, timeout }, authToken) => {
      if (!command) {
        return JSON.stringify({ success: false, error: 'Command is required.' });
      }

      // Security check for cwd
      if (cwd.includes('..')) {
        return JSON.stringify({ success: false, error: "Relative paths with '..' are not allowed in cwd." });
      }

      // Accept `timeout` as an alias for `timeoutMs`. LLMs reach for `timeout`
      // by reflex (every other SDK calls it that), and silently dropping it is
      // the exact footgun this fix is meant to eliminate. `timeoutMs` wins if
      // both are present.
      const rawTimeout = timeoutMs !== undefined ? timeoutMs : timeout;
      // Normalize: undefined → 120000, 0 / negative / non-numeric → none
      const parsedTimeout = Number(rawTimeout);
      const effectiveTimeoutMs =
        rawTimeout === undefined
          ? 120000
          : Number.isFinite(parsedTimeout) && parsedTimeout > 0
            ? parsedTimeout
            : 0;

      // Resolve workspace root as default cwd (cached import)
      let resolvedCwd = cwd;
      let workspaceRoot;
      try {
        const { getWorkspaceRootPath } = await _getCodeTools();
        workspaceRoot = await getWorkspaceRootPath();
        if (cwd === '.') {
          resolvedCwd = workspaceRoot;
        }
      } catch (e) {
        console.warn('[execute_shell_command] Could not resolve workspace path:', e.message);
      }

      // Guard: block npm install in the AGNT application directory
      const appRoot = path.resolve(__dirname, '../../../');
      const resolvedAbsCwd = path.resolve(resolvedCwd);
      if (/\bnpm\s+install\b/i.test(command) && resolvedAbsCwd.startsWith(appRoot)) {
        return JSON.stringify({
          success: false,
          error: 'npm install should not target the AGNT application directory. Use the workspace directory instead.',
          suggested_cwd: workspaceRoot || 'workspace root',
          hint: 'Skill dependencies are auto-installed when you activate a skill. For manual installs, use your workspace directory.',
        });
      }

      console.log(
        `Tool call: execute_shell_command with command: "${command}" in directory: "${resolvedCwd}"` +
          ` (timeoutMs=${effectiveTimeoutMs || 'none'})`
      );

      return new Promise((resolve) => {
        // Set NODE_PATH so spawned scripts can find workspace packages.
        // augmentEnvPath restores user tool paths (Homebrew, ~/.local/bin,
        // node version managers) that GUI-launched macOS processes lose.
        const env = augmentEnvPath({ ...process.env });
        if (workspaceRoot) {
          const workspaceNodeModules = path.join(workspaceRoot, 'node_modules');
          env.NODE_PATH = env.NODE_PATH
            ? workspaceNodeModules + path.delimiter + env.NODE_PATH
            : workspaceNodeModules;
        }
        if (authToken) {
          let token = authToken;
          if (token.toLowerCase().startsWith('bearer ')) {
            token = token.substring(7);
          }
          env.AGNT_AUTH_TOKEN = token;
        }
        // Force Python to emit UTF-8 on stdout/stderr regardless of the host
        // codepage. Without this, Windows Python writes CP1252/CP437, which the
        // UTF-8 decoder below would either mangle or silently drop. Harmless on
        // POSIX where UTF-8 is already the default.
        if (!env.PYTHONIOENCODING) env.PYTHONIOENCODING = 'utf-8';
        if (!env.PYTHONUTF8) env.PYTHONUTF8 = '1';

        // shell: true gives us '&&'/'|'/etc., but on Windows it routes through
        // cmd.exe and on POSIX through /bin/sh — both of which spawn the real
        // workload as a grandchild. We deliberately omit spawn's `timeout`
        // option here: when it fires, Node only signals the top of the tree
        // (cmd.exe / sh), leaving the actual script orphaned on Windows and
        // potentially on POSIX too. We implement timeout ourselves below with a
        // platform-aware tree kill.
        // A sandbox refusal (or a missing launcher) throws from spawn: report it as this tool's result.
        let childProcess;
        try {
        childProcess = spawn(command, {
          shell: true,
          cwd: resolvedCwd,
          env,
          // stdin: 'ignore' attaches /dev/null (immediate EOF). This tool is
          // non-interactive and never writes to stdin; leaving it as an open
          // pipe hangs any child that reads stdin (codex exec, cat, etc.) —
          // the same fix as appending `</dev/null` manually.
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        } catch (error) {
          resolve(JSON.stringify({ success: false, error: error.message, command, cwd: resolvedCwd, ...(error.code ? { code: error.code } : {}) }));
          return;
        }

        // Accumulate raw bytes, decode at the end. Per-chunk .toString() can
        // split a multi-byte UTF-8 sequence across chunk boundaries and drop
        // bytes; Windows native programs may also emit OS-codepage text that
        // isn't valid UTF-8. We try strict UTF-8 first, fall back to latin1
        // (a lossless 1-byte-per-codepoint mapping that survives CP1252/CP437
        // text without producing empty output). See decodeStream() below.
        /** @type {Buffer[]} */
        const stdoutChunks = [];
        /** @type {Buffer[]} */
        const stderrChunks = [];
        let timedOut = false;
        let timeoutId = null;

        const decodeStream = (chunks) => {
          if (chunks.length === 0) return '';
          const buf = Buffer.concat(chunks);
          try {
            // fatal: true throws on invalid UTF-8 instead of inserting U+FFFD
            return new TextDecoder('utf-8', { fatal: true }).decode(buf);
          } catch (_) {
            // Lossless byte→codepoint mapping. Better than '' for non-UTF-8
            // output; the LLM can still see what the program wrote.
            return buf.toString('latin1');
          }
        };

        const killTree = () => {
          const pid = childProcess.pid;
          if (!pid) return;
          if (process.platform === 'win32') {
            // taskkill /T walks parent→child by PID and terminates the whole
            // tree; /F is force. Without /T, cmd.exe dies and python.exe / node.exe
            // grandchildren keep running as orphans.
            try {
              spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
                windowsHide: true,
                stdio: 'ignore',
              });
            } catch (_) {
              try { childProcess.kill('SIGKILL'); } catch (__) {}
            }
          } else {
            try { childProcess.kill('SIGTERM'); } catch (_) {}
            // Escalate if the child ignores SIGTERM. unref so this timer
            // never keeps the event loop alive past process exit.
            const escalate = setTimeout(() => {
              try { childProcess.kill('SIGKILL'); } catch (_) {}
            }, 5000);
            if (typeof escalate.unref === 'function') escalate.unref();
          }
        };

        if (effectiveTimeoutMs > 0) {
          timeoutId = setTimeout(() => {
            timedOut = true;
            killTree();
          }, effectiveTimeoutMs);
        }

        childProcess.stdout.on('data', (data) => {
          stdoutChunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
        });

        childProcess.stderr.on('data', (data) => {
          stderrChunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
        });

        childProcess.on('error', (err) => {
          if (timeoutId) clearTimeout(timeoutId);
          console.error(`Failed to start shell command: ${command}`, err);
          resolve(JSON.stringify({ success: false, command, cwd, error: `Failed to start process: ${err.message}` }));
        });

        childProcess.on('close', (code, signal) => {
          if (timeoutId) clearTimeout(timeoutId);
          const stdout = decodeStream(stdoutChunks);
          const stderr = decodeStream(stderrChunks);
          if (timedOut) {
            const secs = Math.round(effectiveTimeoutMs / 1000);
            resolve(
              JSON.stringify({
                success: false,
                timedOut: true,
                command,
                cwd,
                stdout: stdout.trim(),
                stderr: stderr.trim(),
                error: `Command execution timed out after ${secs}s and the process tree was terminated. To allow longer runs pass timeoutMs explicitly, or for indefinite background work use _executeAsync: true together with timeoutMs: 0 (the Stop button remains the kill switch).`,
              })
            );
          } else if (code === 0) {
            resolve(JSON.stringify({ success: true, command, cwd, stdout: stdout.trim(), stderr: stderr.trim() }));
          } else {
            let errMsg = `Process exited with code ${code}`;
            if (signal) {
              errMsg = `Process terminated by signal: ${signal}`;
            }
            const fullStderr = `${stderr.trim()}`;
            resolve(
              JSON.stringify({
                success: false,
                command,
                cwd,
                stdout: stdout.trim(),
                stderr: `${errMsg}${fullStderr ? ': ' + fullStderr : ''}`.trim(),
              })
            );
          }
        });
      });
    },
  },

  codex_exec: {
    schema: {
      type: 'function',
      function: {
        name: 'codex_exec',
        description:
          'Runs a prompt using the local Codex CLI backend. This does not require an OpenAI API key, but does require Codex device login to be completed on this machine.',
        parameters: {
          type: 'object',
          properties: {
            prompt: {
              type: 'string',
              description: 'The prompt to run with Codex CLI.',
            },
            model: {
              type: 'string',
              description:
                "Codex CLI model to use (for example: 'gpt-5-codex' or 'gpt-5.5'). Defaults to the AGNT_CODEX_DEFAULT_MODEL env var, falling back to 'gpt-5-codex'. If the Codex account rejects the model (common with ChatGPT-backed logins), AGNT automatically retries with the account's own default model.",
            },
            cwd: {
              type: 'string',
              description: 'Working directory for the Codex CLI command. Defaults to the server process directory.',
            },
            resume: {
              type: 'boolean',
              default: true,
              description:
                'If true, resume the most recent Codex thread for this conversation (or user) when available.',
            },
            sessionScope: {
              type: 'string',
              enum: ['conversation', 'user'],
              default: 'conversation',
              description:
                "Session scope for Codex threads. 'conversation' keeps a thread per conversation; 'user' shares one thread per user.",
            },
            sessionThreadId: {
              type: 'string',
              description:
                'Optional explicit Codex thread ID to resume. If provided, it overrides the session-based resume behavior.',
            },
            fullAuto: {
              type: 'boolean',
              default: false,
              description:
                'If true, runs Codex with --full-auto. This may allow Codex to take actions without additional confirmation.',
            },
            extraArgs: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Optional extra CLI arguments to pass to codex exec. Use with caution and only when you know the Codex CLI flags.',
            },
          },
          required: ['prompt'],
        },
      },
    },
    execute: async (
      {
        prompt,
        model = CodexCliService.getDefaultModel(),
        cwd,
        resume = true,
        sessionScope = 'conversation',
        sessionThreadId = null,
        fullAuto = false,
        extraArgs = [],
      },
      _authToken,
      context
    ) => {
      try {
        const codexToken = responseConnection.getAccessToken();
        if (!codexToken) {
          return JSON.stringify({
            success: false,
            error: 'Codex CLI is not connected on this machine. Complete device login first.',
          });
        }

        const resolvedCwd = cwd ? path.resolve(cwd) : process.cwd();
        try {
          const stat = await fs.stat(resolvedCwd);
          if (!stat.isDirectory()) {
            return JSON.stringify({
              success: false,
              error: `cwd is not a directory: ${resolvedCwd}`,
            });
          }
        } catch (err) {
          return JSON.stringify({
            success: false,
            error: `cwd does not exist or is not accessible: ${resolvedCwd}`,
          });
        }

        const userId = context?.userId || null;
        const conversationId = context?.conversationId || null;

        const sessionKey = CodexCliSessionManager.getSessionKey({
          userId,
          conversationId,
          provider: 'openai-codex',
          scope: sessionScope === 'user' ? 'user' : 'conversation',
        });

        const existingThreadId = resume && !sessionThreadId ? await CodexCliSessionManager.getThreadId(sessionKey) : null;
        const resumeThreadId = sessionThreadId || existingThreadId;

        const handleEvent = (event) => {
          if (event?.type === 'thread.started' && event.thread_id) {
            CodexCliSessionManager.setThreadId(sessionKey, event.thread_id);
          }
        };

        const result = await CodexCliService.runExecStream(
          {
            prompt,
            model,
            cwd: resolvedCwd,
            resumeThreadId,
            fullAuto,
            extraArgs: Array.isArray(extraArgs) ? extraArgs : [],
            userId,
            conversationId,
            authToken: _authToken,
            provider: 'openai-codex',
          },
          { onEvent: handleEvent }
        );

        if (result?.threadId) {
          CodexCliSessionManager.setThreadId(sessionKey, result.threadId);
        }

        return JSON.stringify({
          success: true,
          provider: 'openai-codex',
          model,
          cwd: resolvedCwd,
          sessionKey,
          resumedFromThreadId: resumeThreadId || null,
          threadId: result?.threadId || resumeThreadId || null,
          text: result?.text || '',
          usage: result?.usage || null,
          exitCode: result?.exitCode ?? 0,
        });
      } catch (error) {
        console.error('codex_exec tool failed:', error);
        return JSON.stringify({
          success: false,
          error: error.message || 'codex_exec failed',
        });
      }
    },
  },


  grok_exec: {
    schema: {
      type: 'function',
      function: {
        name: 'grok_exec',
        description:
          'Runs a prompt using the local Grok Build CLI (xAI). Requires `grok` installed and authenticated (`grok login`). Best for multi-file coding tasks, refactors, and repo-aware edits inside a sandboxed workdir. Separate from the Grok AI API key provider (grokai).',
        parameters: {
          type: 'object',
          properties: {
            prompt: {
              type: 'string',
              description: 'The prompt / task for Grok Build.',
            },
            model: {
              type: 'string',
              description:
                "Grok Build model id (default from AGNT_GROK_DEFAULT_MODEL or 'grok-4.5'). If rejected, AGNT retries with the account default.",
            },
            cwd: {
              type: 'string',
              description:
                'Working directory. Defaults to AGNT_GROK_WORKDIR sandbox (never the whole home dir).',
            },
            resume: {
              type: 'boolean',
              default: true,
              description:
                'If true, resume the most recent Grok session for this conversation when available.',
            },
            sessionScope: {
              type: 'string',
              enum: ['conversation', 'user'],
              default: 'conversation',
              description:
                "Session scope. 'conversation' keeps a session per conversation; 'user' shares one session per user.",
            },
            sessionId: {
              type: 'string',
              description:
                'Optional explicit Grok session id to --resume. Overrides session-based resume.',
            },
            alwaysApprove: {
              type: 'boolean',
              default: true,
              description: 'Pass --always-approve (default true). AGNT is the outer approval layer.',
            },
            maxTurns: {
              type: 'number',
              default: 30,
              description: 'Maximum agent turns.',
            },
            effort: {
              type: 'string',
              enum: ['low', 'medium', 'high', 'xhigh', 'max'],
              description: 'Reasoning effort level.',
            },
            readOnly: {
              type: 'boolean',
              default: false,
              description:
                'If true, restrict tools to read_file/grep/list_dir/glob/web_search (no shell/edits).',
            },
            extraArgs: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional extra CLI arguments. Use with caution.',
            },
          },
          required: ['prompt'],
        },
      },
    },
    execute: async (
      {
        prompt,
        model = GrokBuildCliService.getDefaultModel(),
        cwd,
        resume = true,
        sessionScope = 'conversation',
        sessionId = null,
        alwaysApprove = true,
        maxTurns = 30,
        effort = null,
        readOnly = false,
        extraArgs = [],
      },
      _authToken,
      context
    ) => {
      try {
        const status = await GrokBuildAuthManager.checkApiUsable();
        if (status.cliUsable === false || isMissingProgramError(status.error)) {
          return JSON.stringify({ success: false, error: notInstalledMessage('grok_exec') });
        }
        if (!status.apiUsable && !GrokBuildAuthManager.getAccessToken()) {
          return JSON.stringify({
            success: false,
            error:
              'Grok Build CLI is not authenticated on this machine. Run: grok login --oauth (or connect via Settings → Grok Build).',
          });
        }

        const resolvedCwd = cwd
          ? path.resolve(cwd)
          : GrokBuildCliService.getDefaultWorkdir();
        try {
          const stat = await fs.stat(resolvedCwd);
          if (!stat.isDirectory()) {
            return JSON.stringify({
              success: false,
              error: `cwd is not a directory: ${resolvedCwd}`,
            });
          }
        } catch (err) {
          // create default sandbox if missing
          try {
            await fs.mkdir(resolvedCwd, { recursive: true });
          } catch {
            return JSON.stringify({
              success: false,
              error: `cwd does not exist or is not accessible: ${resolvedCwd}`,
            });
          }
        }

        const userId = context?.userId || null;
        const conversationId = context?.conversationId || null;

        const sessionKey = GrokBuildCliSessionManager.getSessionKey({
          userId,
          conversationId,
          provider: 'grok-build',
          scope: sessionScope === 'user' ? 'user' : 'conversation',
        });

        const existingSessionId =
          resume && !sessionId
            ? await GrokBuildCliSessionManager.getThreadId(sessionKey)
            : null;
        const resumeSessionId = sessionId || existingSessionId;

        const handleEvent = (event) => {
          if (event?.sessionId || event?.session_id) {
            GrokBuildCliSessionManager.setThreadId(
              sessionKey,
              event.sessionId || event.session_id
            );
          }
        };

        const result = await GrokBuildCliService.runExecStream(
          {
            prompt,
            model,
            cwd: resolvedCwd,
            resumeSessionId,
            alwaysApprove,
            maxTurns,
            effort,
            readOnly,
            extraArgs: Array.isArray(extraArgs) ? extraArgs : [],
            userId,
            conversationId,
            authToken: _authToken,
          },
          { onEvent: handleEvent }
        );

        if (result?.sessionId) {
          GrokBuildCliSessionManager.setThreadId(sessionKey, result.sessionId);
        }

        return JSON.stringify({
          success: true,
          provider: 'grok-build',
          model,
          cwd: resolvedCwd,
          sessionKey,
          resumedFromSessionId: resumeSessionId || null,
          sessionId: result?.sessionId || resumeSessionId || null,
          text: result?.text || '',
          usage: result?.usage || null,
          exitCode: result?.exitCode ?? 0,
        });
      } catch (error) {
        console.error('grok_exec tool failed:', error);
        return JSON.stringify({
          success: false,
          error: error.message || 'grok_exec failed',
        });
      }
    },
  },


  cursor_exec: {
    schema: {
      type: 'function',
      function: {
        name: 'cursor_exec',
        description:
          'Runs a prompt using the local Cursor Agent CLI (`cursor-agent`). Requires the CLI installed and authenticated (`cursor-agent login`). Best for coding tasks, refactors, and repo-aware edits inside a sandboxed workdir. Uses your Cursor subscription (not an API key). Default model cursor-grok-4.5-high (override with AGNT_CURSOR_DEFAULT_MODEL).',
        parameters: {
          type: 'object',
          properties: {
            prompt: {
              type: 'string',
              description: 'The prompt / task for Cursor Agent.',
            },
            model: {
              type: 'string',
              description:
                "Cursor model id (default from AGNT_CURSOR_DEFAULT_MODEL or 'cursor-grok-4.5-high'). Examples: cursor-grok-4.5-high, composer-2.5, auto, gpt-5.2, claude-opus-5-high. Anthropic models may hit subscription usage caps.",
            },
            cwd: {
              type: 'string',
              description:
                'Working directory. Defaults to AGNT_CURSOR_WORKDIR sandbox (~/services/agnt-cursor-work). Never the whole home dir.',
            },
            resume: {
              type: 'boolean',
              default: false,
              description:
                'If true, resume the previous Cursor session for this conversation (or an explicit sessionId).',
            },
            sessionScope: {
              type: 'string',
              enum: ['conversation', 'user'],
              default: 'conversation',
              description:
                "Session scope. 'conversation' keeps a session per conversation; 'user' shares one per user.",
            },
            sessionId: {
              type: 'string',
              description: 'Optional explicit Cursor session id to --resume.',
            },
            force: {
              type: 'boolean',
              default: true,
              description: 'Pass --force (auto-approve tool/command execution). AGNT is the outer approval layer.',
            },
            timeoutMs: {
              type: 'number',
              description:
                'Hard timeout in milliseconds. Defaults to AGNT_CURSOR_TIMEOUT_MS (90000 recommended, 300000 if unset).',
            },
            extraArgs: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional extra CLI arguments. Use with caution.',
            },
          },
          required: ['prompt'],
        },
      },
    },
    execute: async (
      {
        prompt,
        model = CursorCliService.getDefaultModel(),
        cwd,
        resume = false,
        sessionScope = 'conversation',
        sessionId = null,
        force = true,
        timeoutMs = undefined, // fall through to AGNT_CURSOR_TIMEOUT_MS
        extraArgs = [],
      },
      _authToken,
      context
    ) => {
      try {
        const auth = await CursorCliService.checkAuth();
        if (!auth.loggedIn && isMissingProgramError(auth.error)) {
          return JSON.stringify({ success: false, error: notInstalledMessage('cursor_exec') });
        }
        if (!auth.loggedIn) {
          return JSON.stringify({
            success: false,
            error:
              'Cursor Agent CLI is not authenticated on this machine. Run: cursor-agent login (in a terminal).',
            raw: auth.raw || null,
          });
        }

        const resolvedCwd = cwd
          ? path.resolve(cwd)
          : CursorCliService.getDefaultWorkdir();
        try {
          const stat = await fs.stat(resolvedCwd);
          if (!stat.isDirectory()) {
            return JSON.stringify({
              success: false,
              error: `cwd is not a directory: ${resolvedCwd}`,
            });
          }
        } catch {
          try {
            await fs.mkdir(resolvedCwd, { recursive: true });
          } catch {
            return JSON.stringify({
              success: false,
              error: `cwd does not exist or is not accessible: ${resolvedCwd}`,
            });
          }
        }

        const result = await CursorCliService.runExec({
          prompt,
          model,
          cwd: resolvedCwd,
          force,
          resume,
          sessionId,
          ...(timeoutMs != null ? { timeoutMs } : {}),
          extraArgs: Array.isArray(extraArgs) ? extraArgs : [],
        });

        return JSON.stringify({
          success: result.success !== false,
          provider: 'cursor-cli',
          model,
          cwd: resolvedCwd,
          sessionId: result.sessionId || null,
          requestId: result.requestId || null,
          text: result.text || '',
          usage: result.usage || null,
          durationMs: result.durationMs ?? null,
          exitCode: result.exitCode ?? 0,
          ...(result.error ? { error: result.error } : {}),
          ...(result.raw ? { raw: result.raw } : {}),
        });
      } catch (error) {
        console.error('cursor_exec tool failed:', error);
        return JSON.stringify({
          success: false,
          error: error.message || 'cursor_exec failed',
        });
      }
    },
  }
};
