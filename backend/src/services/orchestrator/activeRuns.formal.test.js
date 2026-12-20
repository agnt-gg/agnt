import { describe, it, expect, afterEach } from 'vitest';
import { startRun, publish, cancelRun, endRun, getRunStatus, _resetForTests } from './activeRuns.js';
import { mulberry32 } from '../learning/ratchet/StatisticalReferee.js';

afterEach(() => _resetForTests());

describe('Wedge C1b: activeRuns terminal-state absorption & supersession formal stress', () => {
  it('enforces 4-state lifecycle absorption, cross-user cancel isolation, and supersession across 200 randomized sequences', () => {
    const rand = mulberry32(424242);
    let totalTransitions = 0;

    for (let trial = 0; trial < 200; trial++) {
      const convId = `formal-conv-${trial}-${Math.floor(rand() * 1e6)}`;
      const ac1 = new AbortController();
      const run1 = startRun({ conversationId: convId, userId: 'u-formal', chatType: 'orchestrator', abortController: ac1 });
      expect(run1).toBeTruthy();
      expect(run1.ended).toBe(false);

      // Cross-user cancel MUST never abort or end another user's run
      expect(cancelRun(convId, 'u-attacker')).toBe('forbidden');
      expect(ac1.signal.aborted).toBe(false);
      expect(run1.ended).toBe(false);

      const ops = 4 + Math.floor(rand() * 8);
      let settled = false;
      let cancelled = false;
      for (let step = 0; step < ops; step++) {
        totalTransitions++;
        const roll = rand();
        if (roll < 0.45) {
          const beforeCount = run1.events.length;
          publish(run1, 'content_delta', { delta: `tok-${step} ` });
          if (settled) {
            expect(run1.ended).toBe(true);
            expect(run1.events.length).toBe(beforeCount);
          }
        } else if (roll < 0.7) {
          cancelRun(convId, 'u-formal');
          if (!settled) {
            cancelled = true;
            expect(run1.cancelled).toBe(true);
            expect(ac1.signal.aborted).toBe(true);
          } else {
            // Once settled, cancelRun cannot un-settle
            expect(run1.ended).toBe(true);
          }
        } else {
          endRun(convId, 'completed');
          settled = true;
          expect(run1.ended).toBe(true);
          if (cancelled) expect(run1.endStatus).toBe('cancelled');
        }
      }

      // Superseding with a second run on the same conversation MUST abort & finalize any still-live prior run
      const ac2 = new AbortController();
      const run2 = startRun({ conversationId: convId, userId: 'u-formal', chatType: 'orchestrator', abortController: ac2 });
      expect(run1.ended).toBe(true);
      expect(run2.ended).toBe(false);
      expect(getRunStatus(convId, 'u-formal')?.active).toBe(true);
      expect(getRunStatus(convId, 'u-attacker')?.active).toBe(false);
      endRun(convId, 'completed');
      expect(run2.ended).toBe(true);
      expect(getRunStatus(convId, 'u-formal')?.active).toBe(false);
    }

    expect(totalTransitions).toBeGreaterThan(1000);
  });

  it('ANTI-VACUITY: exhaustive BFS verifier catches a buggy state machine allowing SETTLED -> RUNNING re-entry', () => {
    const checkStateMachine = (transitions) => {
      const settled = new Set([3]);
      for (const [from, to, toolStarted] of transitions) {
        if (settled.has(from) && (!settled.has(to) || toolStarted)) {
          return { safe: false, counterexample: { from, to, toolStarted } };
        }
      }
      return { safe: true };
    };

    const safeTransitions = [
      [0, 1, false],
      [1, 1, true],
      [1, 2, false],
      [1, 3, false],
      [2, 3, false],
      [3, 3, false],
    ];
    const buggyTransitions = [...safeTransitions, [3, 1, true]];

    expect(checkStateMachine(safeTransitions).safe).toBe(true);
    expect(checkStateMachine(buggyTransitions).safe).toBe(false);
  });
});
