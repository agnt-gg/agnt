import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { judgeCandidate } from '../../../backend/src/services/learning/ratchet/StatisticalReferee.js';

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

export function sha256Hex(input) {
  const buf = typeof input === 'string' || Buffer.isBuffer(input) ? input : canonicalJson(input);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function sha256File(filePath) {
  return sha256Hex(fs.readFileSync(filePath));
}

/**
 * CertForge obligation-list gate: never a gameable fraction.
 * certified <=> uncertifiedLoadBearing.length === 0.
 */
export function evaluateObligations(obligations = []) {
  if (!Array.isArray(obligations) || obligations.length === 0) {
    return {
      certified: false,
      total: 0,
      loadBearingCount: 0,
      uncertifiedLoadBearing: ['NO_OBLIGATIONS_PROVIDED'],
    };
  }
  const loadBearing = obligations.filter(o => o && o.loadBearing !== false);
  const uncertifiedLoadBearing = loadBearing
    .filter(o => o.passed !== true)
    .map(o => o.id || 'UNNAMED_OBLIGATION');
  return {
    certified: loadBearing.length > 0 && uncertifiedLoadBearing.length === 0,
    total: obligations.length,
    loadBearingCount: loadBearing.length,
    uncertifiedLoadBearing,
  };
}

/**
 * Re-score raw paired per-case vectors independently using StatisticalReferee.
 * Guarantees a receipt cannot misreport LCB or sign-flip p-value.
 */
export function scorePairedSplit({
  incumbent,
  candidate,
  higherIsBetter = true,
  guards = [],
  alpha = 0.05,
  deltaMin = 0,
  seed = 1337,
  invariantPassed = true,
}) {
  const contract = {
    alpha,
    deltaMin,
    primary: { name: 'primary', direction: higherIsBetter ? 'higher' : 'lower' },
    guards: guards.map(g => ({
      name: g.name,
      direction: g.higherIsBetter === false ? 'lower' : 'higher',
      tolerance: g.tolerance ?? 0,
    })),
  };
  const incMetrics = { primary: incumbent };
  const candMetrics = { primary: candidate };
  for (const g of guards) {
    incMetrics[g.name] = g.incumbent;
    candMetrics[g.name] = g.candidate;
  }
  const res = judgeCandidate(
    contract,
    { metrics: incMetrics, invariantPassed: true },
    { metrics: candMetrics, invariantPassed },
    { resamples: 4000, seed }
  );
  return {
    keep: res.kept,
    verdict: res.verdict,
    reason: (res.reasons || []).join(',') || 'kept',
    reasons: res.reasons || [],
    n: res.n,
    minCases: res.minCases,
    alpha: res.alpha,
    deltaMin: res.deltaMin,
    primary: res.primary ? { ...res.primary, mean: res.primary.meanDelta } : null,
    guards: res.guards || [],
  };
}

export function loadProofChain(chainPath) {
  if (!fs.existsSync(chainPath)) return { schemaVersion: 1, receipts: [] };
  const parsed = JSON.parse(fs.readFileSync(chainPath, 'utf8'));
  return {
    schemaVersion: parsed.schemaVersion || 1,
    receipts: Array.isArray(parsed.receipts) ? parsed.receipts : [],
  };
}

export function appendProofReceipt(chainPath, receiptInput) {
  const dir = path.dirname(chainPath);
  fs.mkdirSync(dir, { recursive: true });
  const chain = loadProofChain(chainPath);
  const seq = chain.receipts.length;
  const prevHash = seq === 0 ? 'GENESIS' : chain.receipts[seq - 1].contentHash;

  const oblCheck = evaluateObligations(receiptInput.obligations);
  const verdict = receiptInput.verdict;
  if (verdict === 'KEPT' && !oblCheck.certified) {
    throw new Error(
      `Refusing KEPT receipt with uncertified load-bearing obligations: ${oblCheck.uncertifiedLoadBearing.join(', ')}`
    );
  }

  const body = {
    seq,
    slug: receiptInput.slug,
    wedge: receiptInput.wedge,
    createdAt: receiptInput.createdAt || new Date().toISOString(),
    gitHead: receiptInput.gitHead,
    targetFiles: receiptInput.targetFiles || [],
    suiteSha256: receiptInput.suiteSha256 || null,
    holdoutSha256: receiptInput.holdoutSha256 || null,
    graveyardSha256: receiptInput.graveyardSha256 || null,
    verdict,
    obligationGate: oblCheck,
    obligations: receiptInput.obligations,
    devStats: receiptInput.devStats || null,
    holdoutStats: receiptInput.holdoutStats || null,
    devVectors: receiptInput.devVectors || null,
    holdoutVectors: receiptInput.holdoutVectors || null,
    summary: receiptInput.summary || '',
    prevHash,
  };
  const contentHash = sha256Hex(body);
  const fullReceipt = { ...body, contentHash };

  chain.receipts.push(fullReceipt);
  fs.writeFileSync(chainPath, JSON.stringify(chain, null, 2) + '\n', 'utf8');
  const receiptFile = path.join(dir, `receipt-${String(seq).padStart(3, '0')}-${receiptInput.slug}.json`);
  fs.writeFileSync(receiptFile, JSON.stringify(fullReceipt, null, 2) + '\n', 'utf8');
  return { receipt: fullReceipt, receiptFile };
}

/**
 * Independent cryptographic & statistical replay verifier over the full proof chain.
 * Never trusts stored summary booleans: recomputes every hash, every obligation list,
 * and every paired bootstrap LCB + exact sign-flip p-value from raw paired vectors.
 */
export function verifyProofChain(chainPath) {
  const chain = loadProofChain(chainPath);
  const errors = [];
  let expectedPrev = 'GENESIS';

  for (let i = 0; i < chain.receipts.length; i++) {
    const r = chain.receipts[i];
    if (r.seq !== i) errors.push(`receipt[${i}]: seq mismatch (${r.seq})`);
    if (r.prevHash !== expectedPrev) {
      errors.push(`receipt[${i}] (${r.slug}): prevHash broken (expected ${expectedPrev.slice(0, 12)}, got ${String(r.prevHash).slice(0, 12)})`);
    }
    const { contentHash, ...body } = r;
    const recomputed = sha256Hex(body);
    if (recomputed !== contentHash) {
      errors.push(`receipt[${i}] (${r.slug}): contentHash tampered (expected ${recomputed.slice(0, 12)}, got ${String(contentHash).slice(0, 12)})`);
    }
    expectedPrev = contentHash;

    const obl = evaluateObligations(r.obligations);
    if (r.verdict === 'KEPT' && !obl.certified) {
      errors.push(`receipt[${i}] (${r.slug}): KEPT verdict has uncertified load-bearing obligations: ${obl.uncertifiedLoadBearing.join(', ')}`);
    }

    for (const [splitName, vecs, claimed] of [
      ['dev', r.devVectors, r.devStats],
      ['holdout', r.holdoutVectors, r.holdoutStats],
    ]) {
      if (!vecs || !claimed) continue;
      const replayed = scorePairedSplit({
        incumbent: vecs.incumbent,
        candidate: vecs.candidate,
        higherIsBetter: vecs.higherIsBetter !== false,
        guards: vecs.guards || [],
        alpha: vecs.alpha ?? 0.05,
        deltaMin: vecs.deltaMin ?? 0,
        seed: vecs.seed ?? 1337,
      });
      if (replayed.keep !== claimed.keep) {
        errors.push(`receipt[${i}] (${r.slug}) ${splitName}: replayed keep=${replayed.keep} !== claimed ${claimed.keep}`);
      }
      if (Math.abs((replayed.primary?.lcb ?? 0) - (claimed.primary?.lcb ?? 0)) > 1e-6) {
        errors.push(`receipt[${i}] (${r.slug}) ${splitName}: replayed LCB ${replayed.primary?.lcb} !== claimed ${claimed.primary?.lcb}`);
      }
      if (Math.abs((replayed.primary?.pValue ?? 1) - (claimed.primary?.pValue ?? 1)) > 1e-6) {
        errors.push(`receipt[${i}] (${r.slug}) ${splitName}: replayed pValue ${replayed.primary?.pValue} !== claimed ${claimed.primary?.pValue}`);
      }
      if (r.verdict === 'KEPT' && !replayed.keep) {
        errors.push(`receipt[${i}] (${r.slug}) ${splitName}: KEPT receipt failed StatisticalReferee replay (${replayed.reason})`);
      }
    }
  }

  return {
    valid: errors.length === 0 && chain.receipts.length > 0,
    receiptCount: chain.receipts.length,
    keptCount: chain.receipts.filter(r => r.verdict === 'KEPT').length,
    calibrationCount: chain.receipts.filter(r => r.verdict === 'CALIBRATED').length,
    headHash: expectedPrev,
    errors,
  };
}
