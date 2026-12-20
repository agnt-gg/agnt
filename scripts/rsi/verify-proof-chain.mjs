#!/usr/bin/env node
/**
 * Independent Cryptographic & Statistical Proof-Chain Replay Verifier.
 *
 * Recomputes from scratch:
 *   1. Every SHA-256 prevHash -> contentHash chain link from GENESIS to head
 *   2. Every CertForge obligation list (uncertifiedLoadBearing.length === 0)
 *   3. Every paired bootstrap LCB95 and exact Fisher-Pitman sign-flip p-value
 *      directly from raw stored paired vectors (no trust in summary claims)
 *   4. Global Kill Criterion (>= 3 held-out-verified, adversary-survived KEPT commits)
 *   5. Writes scripts/rsi/artifacts/PROOF-CHAIN.md
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadProofChain, verifyProofChain } from './lib/proofChain.mjs';

const REPO_ROOT = process.cwd();
const CHAIN_PATH = path.resolve(REPO_ROOT, 'scripts/rsi/artifacts/proof-chain.json');
const REPORT_PATH = path.resolve(REPO_ROOT, 'scripts/rsi/artifacts/PROOF-CHAIN.md');

const result = verifyProofChain(CHAIN_PATH);
const chain = loadProofChain(CHAIN_PATH);
const keptHeldOut = chain.receipts.filter(r =>
  r.verdict === 'KEPT' &&
  r.obligations.some(o => o.id === 'OBL-SEALED-HOLDOUT' && o.passed) &&
  r.obligations.some(o => o.id === 'OBL-BLIND-ADVERSARY' && o.passed)
);
const killCriterionMet = keptHeldOut.length >= 3;

const lines = [
  '# AGNT RSI Proof Chain Audit Report',
  '',
  `- **Chain integrity:** ${result.valid ? 'VERIFIED' : 'FAILED'}`,
  `- **Head hash:** \`${result.headHash}\``,
  `- **Total receipts:** ${result.receiptCount} (${result.keptCount} KEPT, ${result.calibrationCount} CALIBRATED, ${result.receiptCount - result.keptCount - result.calibrationCount} REJECTED)`,
  `- **Global Kill Criterion (>= 3 held-out + adversary-survived KEPT wins):** ${killCriterionMet ? `PASSED (${keptHeldOut.length}/3)` : `NOT MET (${keptHeldOut.length}/3)`}`,
  '',
  '| # | Wedge | Slug | Verdict | Dev Δ (LCB95 / p) | Holdout Δ (LCB95 / p) | Obligations | Hash |',
  '|---|---|---|---|---|---|---|---|',
];

for (const r of chain.receipts) {
  const devStr = r.devStats?.primary
    ? `${r.devStats.primary.meanDelta} (${r.devStats.primary.lcb} / p=${r.devStats.primary.pValue})`
    : '—';
  const hoStr = r.holdoutStats?.primary
    ? `${r.holdoutStats.primary.meanDelta} (${r.holdoutStats.primary.lcb} / p=${r.holdoutStats.primary.pValue})`
    : '—';
  const oblStr = `${r.obligations.filter(o => o.passed).length}/${r.obligations.length}`;
  lines.push(`| ${r.seq} | ${r.wedge} | \`${r.slug}\` | **${r.verdict}** | ${devStr} | ${hoStr} | ${oblStr} | \`${r.contentHash.slice(0, 12)}\` |`);
}

lines.push('', '## Receipt Details', '');
for (const r of chain.receipts) {
  lines.push(`### #${r.seq} — ${r.wedge}: \`${r.slug}\` (${r.verdict})`, '');
  lines.push(`- **prevHash:** \`${r.prevHash}\``);
  lines.push(`- **contentHash:** \`${r.contentHash}\``);
  lines.push(`- **gitHead:** \`${r.gitHead}\``);
  if (r.suiteSha256) lines.push(`- **devSuiteSha256:** \`${r.suiteSha256}\``);
  if (r.holdoutSha256) lines.push(`- **holdoutSuiteSha256:** \`${r.holdoutSha256}\``);
  lines.push(`- **Summary:** ${r.summary}`, '');
}

fs.writeFileSync(REPORT_PATH, lines.join('\n') + '\n', 'utf8');

console.log(JSON.stringify({
  ...result,
  heldOutKeptCount: keptHeldOut.length,
  killCriterionMet,
  reportPath: REPORT_PATH,
}, null, 2));

if (!result.valid || !killCriterionMet) process.exit(1);
