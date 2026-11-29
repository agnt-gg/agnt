import { describe, expect, it } from 'vitest';
import { diffAgainstBaseline } from './architecture-check.mjs';

describe('architecture-check diffAgainstBaseline', () => {
  const base = {
    wrongWayEdges: ['PST->AGT | src/models/A.js -> src/services/B.js'],
    cycleFiles: ['src/a.js', 'src/b.js'],
    filesOver1000: { 'src/big.js': 1200 },
    longFunctionsByFile: { 'src/big.js': 2 },
    highComplexityByFile: { 'src/big.js': 1 },
    brittleSourceTests: ['src/big.test.js'],
  };

  it('passes when actual matches baseline', () => {
    const { errors, stale } = diffAgainstBaseline(structuredClone(base), base);
    expect(errors).toEqual([]);
    expect(stale).toEqual([]);
  });

  it('rejects new wrong-way edges, new cycles, growing files, and new brittle tests', () => {
    const worse = structuredClone(base);
    worse.wrongWayEdges.push('FND->API | src/utils/u.js -> src/routes/r.js');
    worse.cycleFiles.push('src/c.js');
    worse.filesOver1000['src/big.js'] = 1250;
    worse.filesOver1000['src/newBig.js'] = 1050;
    worse.longFunctionsByFile['src/newBig.js'] = 1;
    worse.highComplexityByFile['src/big.js'] = 2;
    worse.brittleSourceTests.push('src/newBrittle.test.js');
    const { errors } = diffAgainstBaseline(worse, base);
    expect(errors.length).toBe(7);
  });

  it('flags stale baseline entries when violations are fixed', () => {
    const cleaner = {
      wrongWayEdges: [],
      cycleFiles: [],
      filesOver1000: { 'src/big.js': 1100 },
      longFunctionsByFile: { 'src/big.js': 1 },
      highComplexityByFile: {},
      brittleSourceTests: [],
    };
    const { errors, stale } = diffAgainstBaseline(cleaner, base);
    expect(errors).toEqual([]);
    expect(stale.length).toBeGreaterThanOrEqual(6);
  });
});
