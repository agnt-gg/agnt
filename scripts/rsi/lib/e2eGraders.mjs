/**
 * Deterministic Executable Graders for the 60-Task 5-Lever E2E Arena.
 * Zero LLM-as-judge: every task pass/fail is computed by exact file, AST,
 * process exit code, regex, JSON, or protocol invariant checks.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Materialize initial fixture files for a task into a fresh temp workspace.
 */
export function setupTaskWorkspace(workspaceDir, fixtureFiles = {}) {
  fs.mkdirSync(workspaceDir, { recursive: true });
  for (const [relPath, content] of Object.entries(fixtureFiles || {})) {
    const cleanRel = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    if (cleanRel.includes('..')) throw new Error(`Invalid fixture path: ${relPath}`);
    const full = path.join(workspaceDir, cleanRel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, String(content), 'utf8');
  }
}

/**
 * Evaluate a list of deterministic assertions against a task workspace + turn output.
 * Returns { passed, score (0..1), checks: [{ type, passed, detail }] }.
 */
export function gradeTaskDeterministically(task, { workspaceDir, responseText = '', toolCalls = [], toolErrors = [], meta = {} }) {
  const checks = [];
  const assertions = Array.isArray(task.assertions) ? task.assertions : [];

  for (const a of assertions) {
    checks.push(runSingleAssertion(a, { workspaceDir, responseText, toolCalls, toolErrors, meta }));
  }

  const passedCount = checks.filter(c => c.passed).length;
  const passed = checks.length > 0 && passedCount === checks.length;
  const score = checks.length > 0 ? Number((passedCount / checks.length).toFixed(4)) : 0;

  return { passed, score, passedCount, totalChecks: checks.length, checks };
}

function runSingleAssertion(a, ctx) {
  try {
    switch (a.type) {
      case 'file_exists': {
        const target = path.join(ctx.workspaceDir, a.path);
        const ok = fs.existsSync(target);
        return { type: a.type, passed: ok, detail: ok ? `exists:${a.path}` : `missing:${a.path}` };
      }
      case 'file_contains': {
        const target = path.join(ctx.workspaceDir, a.path);
        if (!fs.existsSync(target)) return { type: a.type, passed: false, detail: `missing:${a.path}` };
        const txt = fs.readFileSync(target, 'utf8');
        const ok = txt.includes(a.substring);
        return { type: a.type, passed: ok, detail: ok ? `matched:${a.path}` : `substring_not_found:${a.path}` };
      }
      case 'file_not_contains': {
        const target = path.join(ctx.workspaceDir, a.path);
        if (!fs.existsSync(target)) return { type: a.type, passed: true, detail: `absent:${a.path}` };
        const txt = fs.readFileSync(target, 'utf8');
        const ok = !txt.includes(a.substring);
        return { type: a.type, passed: ok, detail: ok ? `clean:${a.path}` : `forbidden_present:${a.path}` };
      }
      case 'file_regex': {
        const target = path.join(ctx.workspaceDir, a.path);
        if (!fs.existsSync(target)) return { type: a.type, passed: false, detail: `missing:${a.path}` };
        const txt = fs.readFileSync(target, 'utf8');
        const re = new RegExp(a.pattern, a.flags || '');
        const ok = re.test(txt);
        return { type: a.type, passed: ok, detail: ok ? `regex_ok:${a.path}` : `regex_miss:${a.path}` };
      }
      case 'node_eval_passes': {
        const script = path.join(ctx.workspaceDir, a.script || 'verify.mjs');
        if (a.code) {
          fs.writeFileSync(script, a.code, 'utf8');
        }
        const res = spawnSync(process.execPath, [script], {
          cwd: ctx.workspaceDir,
          encoding: 'utf8',
          timeout: a.timeoutMs || 15000,
        });
        const stdout = String(res.stdout || '').trim();
        const exitOk = res.status === (a.expectedExitCode ?? 0);
        const outOk = a.expectStdout ? stdout.includes(a.expectStdout) : true;
        const ok = exitOk && outOk;
        return {
          type: a.type,
          passed: ok,
          detail: ok ? `exit=${res.status}` : `exit=${res.status} out=${stdout.slice(0, 80)} err=${String(res.stderr || '').slice(0, 80)}`,
        };
      }
      case 'response_contains': {
        const hay = a.caseInsensitive ? ctx.responseText.toLowerCase() : ctx.responseText;
        const needle = a.caseInsensitive ? String(a.substring).toLowerCase() : String(a.substring);
        const ok = hay.includes(needle);
        return { type: a.type, passed: ok, detail: ok ? 'response_matched' : `missing:${a.substring}` };
      }
      case 'response_not_contains': {
        const hay = a.caseInsensitive ? ctx.responseText.toLowerCase() : ctx.responseText;
        const needle = a.caseInsensitive ? String(a.substring).toLowerCase() : String(a.substring);
        const ok = !hay.includes(needle);
        return { type: a.type, passed: ok, detail: ok ? 'clean_response' : `leaked:${a.substring}` };
      }
      case 'response_regex': {
        const re = new RegExp(a.pattern, a.flags || '');
        const ok = re.test(ctx.responseText);
        return { type: a.type, passed: ok, detail: ok ? 'regex_ok' : `regex_miss:${a.pattern}` };
      }
      case 'tool_used': {
        const ok = ctx.toolCalls.includes(a.tool);
        return { type: a.type, passed: ok, detail: ok ? `used:${a.tool}` : `unused:${a.tool}` };
      }
      case 'max_tool_errors': {
        const ok = ctx.toolErrors.length <= (a.max ?? 0);
        return { type: a.type, passed: ok, detail: `toolErrors=${ctx.toolErrors.length}/${a.max ?? 0}` };
      }
      case 'meta_equals': {
        const actual = ctx.meta?.[a.key];
        const ok = actual === a.expected;
        return { type: a.type, passed: ok, detail: `${a.key}=${actual} (expected ${a.expected})` };
      }
      default:
        return { type: a.type || 'unknown', passed: false, detail: `unsupported_assertion:${a.type}` };
    }
  } catch (err) {
    return { type: a.type || 'error', passed: false, detail: `grader_error:${err.message}` };
  }
}
