import { sha256Hex } from './proofChain.mjs';
import { recordDeadEnd } from './graveyard.mjs';

/**
 * Blind Adversary Runner.
 * Attacks a candidate implementation using ONLY its public interface + invariant contract
 * (never trusts proposer narrative). Any discovered falsification is recorded permanently
 * into the graveyard and rejects the candidate.
 */
export async function runBlindAdversary({ wedge, target, attacks, graveyardPath }) {
  const results = [];
  for (const attack of attacks) {
    let survived = false;
    let counterexample = null;
    try {
      const verdict = await attack.attempt();
      survived = verdict === true || (verdict && verdict.survived === true);
      if (!survived) {
        counterexample = (verdict && verdict.counterexample) || 'invariant_violated';
      }
    } catch (err) {
      survived = false;
      counterexample = `uncaught_error:${err.message}`;
    }
    results.push({
      id: attack.id,
      vector: attack.vector,
      survived,
      counterexample,
    });
    if (!survived) {
      recordDeadEnd({
        wedge,
        target,
        hypothesis: `${wedge}:${target}:${attack.id}:${counterexample}`,
        minimalObstruction: `blind_adversary_falsified:${attack.id}:${counterexample}`,
        failingCaseIds: [attack.id],
      }, graveyardPath);
    }
  }
  const broken = results.filter(r => !r.survived);
  return {
    survived: results.length > 0 && broken.length === 0,
    totalAttacks: results.length,
    survivedCount: results.length - broken.length,
    brokenIds: broken.map(b => b.id),
    results,
    evidenceSha256: sha256Hex(results),
  };
}
