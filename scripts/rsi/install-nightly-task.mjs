#!/usr/bin/env node
/**
 * Tier 5 (Item 13) — Optional Windows Task Scheduler Registration for Nightly RSI.
 *
 * Registers an off-process nightly schedule that invokes `node scripts/rsi/evolve.mjs`
 * during idle overnight hours without touching the Electron UI or port 3333.
 *
 * Usage:
 *   node scripts/rsi/install-nightly-task.mjs --install --time 03:00
 *   node scripts/rsi/install-nightly-task.mjs --status
 *   node scripts/rsi/install-nightly-task.mjs --remove
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const TASK_NAME = 'AGNT-RSI-Nightly-Ratchet';
const REPO_ROOT = process.cwd();

const args = process.argv.slice(2);
const get = (flag, def) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};

if (args.includes('--install')) {
  const startTime = get('--time', '03:00');
  const scriptPath = path.join(REPO_ROOT, 'scripts', 'rsi', 'evolve.mjs');
  const cmd = `"${process.execPath}" --max-old-space-size=1024 "${scriptPath}"`;
  const res = spawnSync(
    'schtasks',
    ['/Create', '/TN', TASK_NAME, '/TR', cmd, '/SC', 'DAILY', '/ST', startTime, '/F'],
    { encoding: 'utf8', shell: true }
  );
  console.log(JSON.stringify({ action: 'install', taskName: TASK_NAME, startTime, ok: res.status === 0, stdout: res.stdout?.trim(), stderr: res.stderr?.trim() }, null, 2));
  process.exit(res.status || 0);
} else if (args.includes('--remove')) {
  const res = spawnSync('schtasks', ['/Delete', '/TN', TASK_NAME, '/F'], { encoding: 'utf8', shell: true });
  console.log(JSON.stringify({ action: 'remove', taskName: TASK_NAME, ok: res.status === 0, stdout: res.stdout?.trim(), stderr: res.stderr?.trim() }, null, 2));
  process.exit(res.status || 0);
} else if (args.includes('--status')) {
  const res = spawnSync('schtasks', ['/Query', '/TN', TASK_NAME, '/FO', 'LIST'], { encoding: 'utf8', shell: true });
  console.log(JSON.stringify({ action: 'status', taskName: TASK_NAME, installed: res.status === 0, stdout: (res.stdout || '').trim().slice(0, 600) }, null, 2));
} else {
  console.log('Usage: node scripts/rsi/install-nightly-task.mjs [--install --time 03:00 | --status | --remove]');
}
