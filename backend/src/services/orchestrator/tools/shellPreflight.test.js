import { describe, it, expect } from 'vitest';
import { validateWindowsCmdCommand } from './shellPreflight.js';

describe('validateWindowsCmdCommand', () => {
  it('catches measured Windows cmd.exe failure modes before spawn', () => {
    expect(validateWindowsCmdCommand('echo line1\necho line2', { platform: 'win32' }).code).toBe('cmd_literal_newline');
    expect(validateWindowsCmdCommand('dir foo 2>/dev/null', { platform: 'win32' }).code).toBe('cmd_posix_devnull');
    expect(validateWindowsCmdCommand('python - <<EOF && echo ok', { platform: 'win32' }).code).toBe('cmd_posix_heredoc');
    expect(validateWindowsCmdCommand('echo $(git rev-parse HEAD)', { platform: 'win32' }).code).toBe('cmd_posix_subst');
    expect(validateWindowsCmdCommand("python -c 'print(1)'", { platform: 'win32' }).code).toBe('cmd_single_quoted_inline');
    expect(validateWindowsCmdCommand("node -e 'console.log(1)'", { platform: 'win32' }).code).toBe('cmd_single_quoted_inline');
    expect(validateWindowsCmdCommand('echo === PROMPT & MEMORY ===', { platform: 'win32' }).code).toBe('cmd_unquoted_echo_amp');
  });

  it('has zero false positives on valid Windows commands, quoted strings, and explicit sub-shells', () => {
    const valid = [
      'git status -sb && npm test',
      'cd /d "C:\\Users\\Studio\\repo" && dir /b 2>nul',
      'echo "PROMPT & MEMORY" && dir /b',
      'echo === A === & dir /b',
      'echo hello 2>&1',
      'python -c "import sys; print(sys.version)"',
      'node -e "console.log(1 + 2)"',
      'wsl -u tudio -e bash -lc "ls -la 2>/dev/null && echo $(date)"',
      'powershell -NoProfile -Command "Get-ChildItem | Select-Object -First 5"',
      'echo foo ^& bar',
    ];
    for (const cmd of valid) {
      expect(validateWindowsCmdCommand(cmd, { platform: 'win32' }), cmd).toEqual({ ok: true });
    }
  });

  it('is a no-op on POSIX platforms', () => {
    expect(validateWindowsCmdCommand('echo $(date) 2>/dev/null\necho done', { platform: 'linux' })).toEqual({ ok: true });
  });
});
