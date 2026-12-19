import { describe, expect, it, vi } from 'vitest';
import { createChunkPreloader } from './chunkPreloader.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('createChunkPreloader', () => {
  it('loads one chunk at a time and yields between chunks instead of bursting all imports at once', async () => {
    const first = deferred();
    const second = deferred();
    const started = [];
    const scheduled = [];

    const preloader = createChunkPreloader(
      [
        ['SettingsScreen', () => { started.push('SettingsScreen'); return first.promise; }],
        ['AgentsScreen', () => { started.push('AgentsScreen'); return second.promise; }],
        ['ToolsScreen', () => { started.push('ToolsScreen'); return Promise.resolve(); }],
      ],
      {
        schedule: (fn) => {
          scheduled.push(fn);
          return () => {};
        },
      },
    );

    preloader.start();
    await flushMicrotasks();
    expect(started).toEqual(['SettingsScreen']);
    expect(scheduled).toHaveLength(0);

    first.resolve();
    await flushMicrotasks();
    expect(started).toEqual(['SettingsScreen']);
    expect(scheduled).toHaveLength(1);

    scheduled.shift()();
    await flushMicrotasks();
    expect(started).toEqual(['SettingsScreen', 'AgentsScreen']);

    second.resolve();
    await flushMicrotasks();
    scheduled.shift()();
    await flushMicrotasks();
    expect(started).toEqual(['SettingsScreen', 'AgentsScreen', 'ToolsScreen']);
  });

  it('continues past a rejected loader without stopping remaining chunks', async () => {
    const onError = vi.fn();
    const started = [];
    const scheduled = [];

    const preloader = createChunkPreloader(
      [
        ['BrokenScreen', () => { started.push('BrokenScreen'); return Promise.reject(new Error('boom')); }],
        ['NextScreen', () => { started.push('NextScreen'); return Promise.resolve(); }],
      ],
      {
        schedule: (fn) => {
          scheduled.push(fn);
          return () => {};
        },
        onError,
      },
    );

    preloader.start();
    await flushMicrotasks();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toBe('BrokenScreen');
    expect(scheduled).toHaveLength(1);

    scheduled.shift()();
    await flushMicrotasks();
    expect(started).toEqual(['BrokenScreen', 'NextScreen']);
  });

  it('stops scheduling further chunks when shouldContinue turns false and resumes on start()', async () => {
    let allow = true;
    const first = deferred();
    const started = [];
    const scheduled = [];

    const preloader = createChunkPreloader(
      [
        ['SettingsScreen', () => { started.push('SettingsScreen'); return first.promise; }],
        ['AgentsScreen', () => { started.push('AgentsScreen'); return Promise.resolve(); }],
      ],
      {
        shouldContinue: () => allow,
        schedule: (fn) => {
          scheduled.push(fn);
          return () => {};
        },
      },
    );

    preloader.start();
    await flushMicrotasks();
    allow = false;
    first.resolve();
    await flushMicrotasks();

    expect(started).toEqual(['SettingsScreen']);
    expect(scheduled).toHaveLength(0);

    allow = true;
    preloader.start();
    await flushMicrotasks();
    expect(started).toEqual(['SettingsScreen', 'AgentsScreen']);
  });

  it('cancels pending work on cancel()', async () => {
    const first = deferred();
    const started = [];
    const cancelSpy = vi.fn();
    let pendingFn = null;

    const preloader = createChunkPreloader(
      [
        ['SettingsScreen', () => { started.push('SettingsScreen'); return first.promise; }],
        ['AgentsScreen', () => { started.push('AgentsScreen'); return Promise.resolve(); }],
      ],
      {
        schedule: (fn) => {
          pendingFn = fn;
          return cancelSpy;
        },
      },
    );

    preloader.start();
    await flushMicrotasks();
    first.resolve();
    await flushMicrotasks();
    expect(pendingFn).toBeTypeOf('function');

    preloader.cancel();
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    pendingFn();
    await flushMicrotasks();
    expect(started).toEqual(['SettingsScreen']);
  });
});
