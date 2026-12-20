import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { validateWindowsCmdCommand, resolvesOnPath } from './shellPreflight.js';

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

  describe('POSIX-only utilities (cmd_posix_utility)', () => {
    const absent = () => false;
    const win = { platform: 'win32', resolveCommand: absent };

    it('rejects POSIX utilities absent from PATH in any segment', () => {
      for (const [cmd, verb] of [
        ['ls -la', 'ls'],
        ['cat package.json', 'cat'],
        ['git log --oneline | head -5', 'head'],
        ['npm test || true', 'true'],
        ['rm -rf dist && npm run build', 'rm'],
        ['cd /d C:\\work & grep -r foo src', 'grep'],
        ['@which node', 'which'],
        ['(pwd)', 'pwd'],
      ]) {
        const r = validateWindowsCmdCommand(cmd, win);
        expect(r.code, cmd).toBe('cmd_posix_utility');
        expect(r.offending, cmd).toBe(verb);
        expect(r.hint, cmd).toMatch(/Windows equivalent/);
      }
    });

    it('allows POSIX utilities that resolve on PATH (e.g. Git for Windows usr/bin)', () => {
      const resolveCommand = (name) => name === 'ls' || name === 'grep';
      expect(validateWindowsCmdCommand('ls -la | grep foo', { platform: 'win32', resolveCommand })).toEqual({ ok: true });
      expect(validateWindowsCmdCommand('ls && cat x', { platform: 'win32', resolveCommand }).offending).toBe('cat');
    });

    it('ignores POSIX words in arguments, quoted strings, redirections, and sub-shells', () => {
      for (const cmd of [
        'git commit -m "rm ls cat"',
        'echo "a & cat b"',
        'findstr /s cat *.txt',
        'npm run build 2>&1',
        'dir /b >nul 2>&1 && git status',
        'echo foo ^& cat',
        'powershell -Command "ls | cat"',
        'wsl -e bash -lc "rm -rf x || true"',
        'catalog --help',
      ]) {
        expect(validateWindowsCmdCommand(cmd, win), cmd).toEqual({ ok: true });
      }
    });

    it('never fires on POSIX platforms', () => {
      expect(validateWindowsCmdCommand('ls -la | head', { platform: 'linux', resolveCommand: absent })).toEqual({ ok: true });
    });
  });

  describe('resolvesOnPath', () => {
    it('finds executables via PATH + PATHEXT and reports absence otherwise', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-'));
      try {
        fs.writeFileSync(path.join(dir, 'ls.exe'), '');
        const env = { PATH: `${dir};C:\definitely-missing-dir`, PATHEXT: '.COM;.EXE' };
        expect(resolvesOnPath('ls', env)).toBe(true);
        expect(resolvesOnPath('grep', env)).toBe(false);
        expect(resolvesOnPath('ls', { Path: dir })).toBe(true);
        expect(resolvesOnPath('ls', {})).toBe(false);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('fails open (true) when PATH inspection throws', () => {
      const env = { get PATH() { throw new Error('boom'); } };
      expect(resolvesOnPath('ls', env)).toBe(true);
    });
  });
});
