import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { diffAgainstBaseline, planBaselineUpdate, recordRaise } from './architecture-check.mjs';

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

describe('architecture-check baseline updates', () => {
  const empty = { wrongWayEdges: [], cycleFiles: [], brittleSourceTests: [], filesOver1000: {}, highComplexityByFile: {} };
  const baseline = { ...empty, longFunctionsByFile: { 'src/a.js': 1 } };

  it('refuses to raise a count without a reason', () => {
    const grown = { ...empty, longFunctionsByFile: { 'src/a.js': 2 } };
    expect(planBaselineUpdate(grown, baseline)).toEqual({
      ok: false,
      raises: ['REGRESSED outer functions >= 200 LOC: src/a.js grew from 1 to 2'],
    });
  });

  it('refuses a new entry without a reason', () => {
    const added = { ...empty, longFunctionsByFile: { 'src/a.js': 1, 'src/b.js': 1 } };
    expect(planBaselineUpdate(added, baseline).ok).toBe(false);
  });

  it('allows a raise that comes with a reason, and reports what was raised', () => {
    const grown = { ...empty, longFunctionsByFile: { 'src/a.js': 2 } };
    expect(planBaselineUpdate(grown, baseline, 'split in progress')).toEqual({
      ok: true,
      raises: ['REGRESSED outer functions >= 200 LOC: src/a.js grew from 1 to 2'],
    });
  });

  it('lowers a count freely', () => {
    expect(planBaselineUpdate({ ...empty, longFunctionsByFile: {} }, baseline)).toEqual({ ok: true, raises: [] });
  });

  it('appends each accepted raise to the raises file', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'agnt-raises-')), 'architecture.raises.json');
    try {
      recordRaise(file, { date: '2026-01-01', reason: 'first reason', raises: ['x'] });
      recordRaise(file, { date: '2026-01-02', reason: 'second reason', raises: ['y', 'z'] });
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual([
        { date: '2026-01-01', reason: 'first reason', raises: ['x'] },
        { date: '2026-01-02', reason: 'second reason', raises: ['y', 'z'] },
      ]);
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });
});
