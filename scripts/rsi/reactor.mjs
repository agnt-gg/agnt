#!/usr/bin/env node
/**
 * Offline AGNT RSI Reactor CLI.
 *
 * Usage:
 *   node scripts/rsi/reactor.mjs --verify      # Replay & verify proof-chain.json independently
 *   node scripts/rsi/reactor.mjs --calibrate   # Boot dual PORT=0 servers + A/A null calibration
 *   node scripts/rsi/reactor.mjs --mine        # Read-only live telemetry ore mining
 *   node scripts/rsi/reactor.mjs --arena       # Interleaved paired Dev + Sealed Vault Holdout arena
 *   node scripts/rsi/reactor.mjs --evolve      # Run one full closed-loop autonomous RSI cycle
 *   node scripts/rsi/reactor.mjs --canary      # Run 24h vs 7d live production canary check
 *   node scripts/rsi/reactor.mjs --run-all     # Calibration + Wedges A/B/C + Mine + Verify
 */
import { spawnSync } from 'node:child_process';

const rawArgs = process.argv.slice(2);
const args = new Set(rawArgs);
const cwd = process.cwd();

function runStep(label, cmdArgs) {
  console.log(`\n=== [RSI Reactor] ${label} ===`);
  const env = { ...process.env, NODE_OPTIONS: '--max-old-space-size=1024' };
  delete env.ELECTRON_RUN_AS_NODE;
  const res = spawnSync(process.execPath, cmdArgs, { cwd, stdio: 'inherit', env });
  if (res.status !== 0) {
    console.error(`[RSI Reactor] FAILED at ${label} (exit=${res.status})`);
    process.exit(res.status || 1);
  }
}

if (args.has('--verify')) {
  runStep('Verify Proof Chain', ['scripts/rsi/verify-proof-chain.mjs']);
} else if (args.has('--calibrate')) {
  runStep('Stage 1 A/A Dual-Server Calibration', ['scripts/rsi/calibrate-aa.mjs']);
} else if (args.has('--mine')) {
  runStep('Mine Production Telemetry Ore (Read-Only)', ['scripts/rsi/mine-ore.mjs']);
} else if (args.has('--arena')) {
  const passThrough = rawArgs.filter(a => a !== '--arena');
  runStep('Interleaved Paired E2E Arena', ['scripts/rsi/e2e-arena.mjs', ...passThrough]);
} else if (args.has('--evolve')) {
  const passThrough = rawArgs.filter(a => a !== '--evolve');
  runStep('Autonomous Closed-Loop RSI Cycle', ['scripts/rsi/evolve.mjs', ...passThrough]);
} else if (args.has('--canary')) {
  const passThrough = rawArgs.filter(a => a !== '--canary');
  runStep('Live Production Canary Watchdog', ['scripts/rsi/canary-watch.mjs', ...passThrough]);
} else if (args.has('--run-all')) {
  runStep('Stage 1 A/A Dual-Server Calibration', ['scripts/rsi/calibrate-aa.mjs']);
  runStep('Wedge A — Memory Retrieval Ablation & Ratchet', ['--import', './tests/setup/isolate-data-dir.mjs', 'scripts/rsi/wedge-a-memory.mjs']);
  runStep('Wedge B1/B2/C2 — edit_file & execute_shell_command Ratchets', ['--import', './tests/setup/isolate-data-dir.mjs', 'scripts/rsi/wedge-b-tools.mjs']);
  runStep('Wedge C1 — Dual-Kernel Formal Verification (Z3 + cvc5 + Lean 4)', ['scripts/rsi/wedge-c-formal.mjs']);
  runStep('Mine Production Telemetry Ore (Read-Only)', ['scripts/rsi/mine-ore.mjs']);
  runStep('Independent Cryptographic Proof-Chain Replay', ['scripts/rsi/verify-proof-chain.mjs']);
} else {
  console.log('Usage: node scripts/rsi/reactor.mjs [--verify | --calibrate | --mine | --arena | --evolve | --canary | --run-all]');
}
