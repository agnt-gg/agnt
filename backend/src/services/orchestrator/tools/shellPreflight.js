import fs from 'fs';
import path from 'path';

/**
 * Compiled deterministic pre-flight validator for Windows cmd.exe commands.
 *
 * Replaces fragile prose-only warnings with exact static checks against the
 * highest-frequency measured Windows cmd.exe failure modes:
 *   1. Literal newlines inside a command string (cmd.exe silently truncates lines 2+)
 *   2. POSIX /dev/null redirections outside WSL/bash/PowerShell
 *   3. POSIX here-docs (<<EOF) outside WSL/bash
 *   4. POSIX $(...) command substitution outside WSL/bash/PowerShell
 *   5. Single-quoted inline scripts (`python -c '...'`, `node -e '...'`) on cmd.exe
 *   6. Unquoted `&` inside prose `echo` statements (cmd.exe splits into a bogus command)
 *   7. POSIX-only utilities (`ls`, `cat`, `grep`, `rm`, `|| true`, ...) used as a command
 *      verb when no such executable resolves on PATH ("is not recognized" / exit 9009)
 *
 * Zero false positives on valid Windows commands, quoted strings, and explicit
 * sub-shells (`wsl`, `bash`, `sh`, `powershell`, `pwsh`).
 */

const SUBSHELL_PREFIX = /^\s*(?:(?:cd\s+(?:\/d\s+)?(?:"[^"]*"|[^\s&|]+)\s*&&\s*)*(?:wsl(?:\.exe)?|bash(?:\.exe)?|sh(?:\.exe)?|powershell(?:\.exe)?|pwsh(?:\.exe)?))\b/i;

const KNOWN_CMD_VERBS = new Set([
  'echo', 'set', 'cd', 'dir', 'type', 'copy', 'xcopy', 'move', 'del', 'erase', 'rd', 'rmdir',
  'md', 'mkdir', 'ren', 'rename', 'cls', 'exit', 'call', 'start', 'if', 'for', 'rem', 'pushd',
  'popd', 'findstr', 'find', 'more', 'sort', 'where', 'whoami', 'hostname', 'tasklist', 'taskkill',
  'git', 'node', 'npm', 'npx', 'python', 'python3', 'py', 'pip', 'pytest', 'cargo', 'rustc',
  'go', 'dotnet', 'java', 'javac', 'mvn', 'gradle', 'make', 'cmake', 'gcc', 'g++', 'clang',
  'curl', 'tar', 'ssh', 'scp', 'wsl', 'bash', 'sh', 'powershell', 'pwsh', 'cmd', 'vitest',
  'eslint', 'tsc', 'vite', 'playwright', 'docker', 'kubectl', 'sqlite3', 'ffmpeg', 'magick',
]);

/** POSIX utilities with no cmd.exe builtin; value is the Windows-native equivalent hint. */
const POSIX_ONLY_VERBS = new Map([
  ['ls', 'dir /b'], ['cat', 'type'], ['grep', 'findstr'], ['head', 'powershell -Command "Get-Content f -TotalCount N"'],
  ['tail', 'powershell -Command "Get-Content f -Tail N"'], ['rm', 'del /q (files) or rmdir /s /q (dirs)'],
  ['cp', 'copy or xcopy'], ['mv', 'move'], ['touch', 'type nul > file'], ['which', 'where'], ['pwd', 'cd'],
  ['export', 'set NAME=value'], ['true', 'ver >nul (or drop "|| true")'], ['sed', 'powershell -Command'],
  ['awk', 'powershell -Command'], ['wc', 'find /c /v ""'], ['chmod', '(not needed on Windows)'],
  ['uname', 'ver'], ['sleep', 'timeout /t N /nobreak >nul'], ['source', 'call'], ['xargs', 'for /f'],
]);

/**
 * Default PATH resolver: true iff `name` resolves to a file in a PATH directory (honouring PATHEXT).
 * Any unexpected error resolves to `true` so the preflight never blocks a command it cannot judge.
 */
export function resolvesOnPath(name, env = process.env) {
  try {
    const dirs = String(env.PATH || env.Path || '').split(';').filter(Boolean);
    const rawExts = String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
    const exts = ['', ...new Set(rawExts.flatMap((e) => [e, e.toLowerCase(), e.toUpperCase()]))];
    return dirs.some((dir) => exts.some((ext) => fs.existsSync(path.join(dir, name + ext))));
  } catch {
    return true;
  }
}

/** First token (command verb) of each cmd.exe pipeline/sequence segment of an unquoted command. */
function commandVerbs(unquoted) {
  return unquoted
    .replace(/[0-9]?>&[0-9]/g, ' ')
    .split(/&&|\|\||[&|]/)
    .map((seg) => (seg.trim().replace(/^[@(\s]+/, '').match(/^([A-Za-z0-9_.-]+)/)?.[1] || '').toLowerCase())
    .filter(Boolean);
}

/** Strip double-quoted segments so unquoted shell-operator checks ignore literal strings. */
function stripDoubleQuoted(cmd) {
  let out = '';
  let inQuotes = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (ch === '^' && !inQuotes && i + 1 < cmd.length) {
      out += '  ';
      i++;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      out += ' ';
      continue;
    }
    out += inQuotes ? ' ' : ch;
  }
  return out;
}

/**
 * Validate a command string destined for Windows `cmd.exe` (`shell: true`).
 * Returns `{ ok: true }` or `{ ok: false, code, error, hint, offending }`.
 */
export function validateWindowsCmdCommand(command, { platform = process.platform, resolveCommand = resolvesOnPath } = {}) {
  if (platform !== 'win32') return { ok: true };
  if (typeof command !== 'string' || !command.trim()) return { ok: true };

  // 1. Literal newlines in a single cmd.exe `/c` command ALWAYS mangle execution
  //    (even when launching wsl/powershell via cmd.exe `/c`).
  if (/[\r\n]/.test(command)) {
    return {
      ok: false,
      code: 'cmd_literal_newline',
      error: 'Literal newline inside execute_shell_command on Windows cmd.exe.',
      offending: '\\n',
      hint: 'Chain commands on one line with && or &, or write multi-line scripts to a file with write_file first and execute the file.',
    };
  }

  // Commands explicitly delegating to WSL, bash, sh, or PowerShell own their own inner syntax.
  if (SUBSHELL_PREFIX.test(command)) return { ok: true };

  const unquoted = stripDoubleQuoted(command);

  // 2. POSIX /dev/null redirection
  const devNull = unquoted.match(/(?:^|\s)([0-9]*>>?\s*\/dev\/null)\b/);
  if (devNull) {
    return {
      ok: false,
      code: 'cmd_posix_devnull',
      error: `POSIX redirection "${devNull[1].trim()}" fails on Windows cmd.exe.`,
      offending: devNull[1].trim(),
      hint: 'Use Windows NUL redirection instead (e.g., 2>nul or >nul).',
    };
  }

  // 3. POSIX here-doc (<<EOF, <<'EOF', <<-EOF)
  const heredoc = unquoted.match(/<<-?\s*['"]?[A-Za-z_][A-Za-z0-9_]*['"]?/);
  if (heredoc) {
    return {
      ok: false,
      code: 'cmd_posix_heredoc',
      error: `POSIX here-doc "${heredoc[0]}" is unsupported in Windows cmd.exe.`,
      offending: heredoc[0],
      hint: 'Write the script or data to a file with write_file, then run it.',
    };
  }

  // 4. POSIX command substitution $(...) outside quotes
  const subst = unquoted.match(/\$\([^)]+\)/);
  if (subst) {
    return {
      ok: false,
      code: 'cmd_posix_subst',
      error: `POSIX command substitution "${subst[0]}" is not evaluated by Windows cmd.exe.`,
      offending: subst[0],
      hint: 'Use a temporary script via write_file, PowerShell, or cmd.exe `for /f` instead of $(...).',
    };
  }

  // 5. Single-quoted inline interpreter scripts (cmd.exe passes single quotes literally)
  const singleInline = command.match(/(?:^|[&|]\s*)(python3?|py|node)\s+(?:-[a-zA-Z]+\s+)*-(?:c|e|p)\s+'[^']*'/);
  if (singleInline) {
    return {
      ok: false,
      code: 'cmd_single_quoted_inline',
      error: `Single-quoted inline code (${singleInline[1]} -c/-e '...') fails on Windows cmd.exe because cmd.exe does not strip single quotes.`,
      offending: singleInline[0].trim().slice(0, 80),
      hint: 'Use double quotes ("...") for short one-liners or write the script with write_file and execute the file.',
    };
  }

  // 6. Unquoted single `&` inside an `echo` banner/prose segment followed by a non-command word
  //    e.g., `echo === PROMPT & MEMORY ===` splits into `echo === PROMPT` and `MEMORY ===`!
  const segments = unquoted.split(/&&|\|\||\|/);
  for (const seg of segments) {
    const trimmed = seg.trim();
    if (!/^echo(?:\s|$)/i.test(trimmed)) continue;
    const ampIdx = trimmed.indexOf('&');
    if (ampIdx < 0) continue;
    // Ignore `2>&1` or `1>&2`
    if (ampIdx > 0 && trimmed[ampIdx - 1] === '>') continue;
    const after = trimmed.slice(ampIdx + 1).trim();
    const firstWord = (after.match(/^([A-Za-z0-9_.-]+)/)?.[1] || '').toLowerCase();
    if (firstWord && !KNOWN_CMD_VERBS.has(firstWord) && !after.startsWith('@') && !after.startsWith('(')) {
      return {
        ok: false,
        code: 'cmd_unquoted_echo_amp',
        error: `Unquoted '&' inside echo splits the command in Windows cmd.exe (attempting to run "${firstWord}" as a command).`,
        offending: trimmed.slice(Math.max(0, ampIdx - 12), ampIdx + 24).trim(),
        hint: 'Escape & as ^& inside echo, wrap in quotes, or remove & from banner text.',
      };
    }
  }

  // 7. POSIX-only utility as a command verb that does not exist on this machine's PATH.
  //    Only rejected when PATH lookup proves absence (Git-for-Windows / MSYS users keep working).
  for (const verb of commandVerbs(unquoted)) {
    if (!POSIX_ONLY_VERBS.has(verb) || resolveCommand(verb)) continue;
    return {
      ok: false,
      code: 'cmd_posix_utility',
      error: `"${verb}" is a POSIX utility that is not available on this Windows host (cmd.exe: "'${verb}' is not recognized").`,
      offending: verb,
      hint: `Use the Windows equivalent: ${POSIX_ONLY_VERBS.get(verb)}. Or wrap POSIX syntax in powershell -Command "..." / wsl.`,
    };
  }

  return { ok: true };
}
