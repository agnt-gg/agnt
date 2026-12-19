/**
 * Warm lazy chunks one at a time, yielding between each chunk so background
 * preloading never saturates the browser connection pool or main thread ahead
 * of an active screen transition.
 */
export function createChunkPreloader(loaders, options = {}) {
  const {
    shouldContinue = () => true,
    schedule = (fn) => {
      if (typeof requestIdleCallback === 'function') {
        const id = requestIdleCallback(() => fn());
        return () => {
          if (typeof cancelIdleCallback === 'function') cancelIdleCallback(id);
        };
      }
      const id = setTimeout(fn, 50);
      return () => clearTimeout(id);
    },
    onError = (name, err) => console.warn(`[preload] Failed to load ${name}:`, err),
  } = options;

  let cancelled = false;
  let running = false;
  let cancelPending = null;
  let index = 0;

  const step = () => {
    cancelPending = null;
    if (cancelled || running || index >= loaders.length || !shouldContinue()) return;
    running = true;
    const [name, loader] = loaders[index++];
    Promise.resolve()
      .then(() => loader())
      .catch((err) => onError(name, err))
      .finally(() => {
        running = false;
        if (cancelled || index >= loaders.length || !shouldContinue()) return;
        cancelPending = schedule(step);
      });
  };

  return {
    start() {
      if (cancelled || running || cancelPending || index >= loaders.length || !shouldContinue()) return;
      step();
    },
    cancel() {
      cancelled = true;
      cancelPending?.();
      cancelPending = null;
    },
  };
}
