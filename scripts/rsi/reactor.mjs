#!/usr/bin/env node
/**
 * Offline AGNT RSI Reactor CLI.
 *
 * Usage:
 *   node scripts/rsi/reactor.mjs --verify      # Replay & verify proof-chain.json independently
 *   node scripts/rsi/reactor.mjs --calibrate   # Boot dual PORT=0 servers + A/A null calibration
 *   node scripts/rsi/reactor.mjs --run-all     # Execute Calibration + Wedge A + Wedge B + Wedge C + Verify
 */
import { spawnSync } from 'node:child_process';

const args = new Set(process.argv.slice(2));
const cwd = process.cwd();

function runStep(label, cmdArgs) {
  console.log(`\n=== [RSI Reactor] ${label} ===`);
  const res = spawnSync(process.execPath, cmdArgs, { cwd, stdio: 'inherit' });
  if (res.status !== 0) {
    console.error(`[RSI Reactor] FAILED at ${label} (exit=${res.status})`);
    process.exit(res.status || 1);
  }
}

if (args.has('--verify')) {
  runStep('Verify Proof Chain', ['scripts/rsi/verify-proof-chain.mjs']);
} else if (args.has('--calibrate')) {
  runStep('Stage 1 A/A Dual-Server Calibration', ['scripts/rsi/calibrate-aa.mjs']);
} else if (args.has('--run-all')) {
  runStep('Stage 1 A/A Dual-Server Calibration', ['scripts/rsi/calibrate-aa.mjs']);
  runStep('Wedge A — Memory Retrieval Ablation & Ratchet', ['--import', './tests/setup/isolate-data-dir.mjs', 'scripts/rsi/wedge-a-memory.mjs']);
  runStep('Wedge B1/B2/C2 — edit_file & execute_shell_command Ratchets', ['--import', './tests/setup/isolate-data-dir.mjs', 'scripts/rsi/wedge-b-tools.mjs']);
  runStep('Wedge C1 — Dual-Kernel Formal Verification (Z3 + cvc5)', ['scripts/rsi/wedge-c-formal.mjs']);
  runStep('Independent Cryptographic Proof-Chain Replay', ['scripts/rsi/verify-proof-chain.mjs']);
} else {
  console.log('Usage: node scripts/rsi/reactor.mjs [--verify | --calibrate | --run-all]');
}
