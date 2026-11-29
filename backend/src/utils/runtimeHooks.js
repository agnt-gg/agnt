// Lightweight registry for cross-layer runtime callbacks, avoiding circular imports.
const hooks = new Map();

export function registerRuntimeHook(name, fn) {
  hooks.set(name, fn);
}

export function getRuntimeHook(name) {
  return hooks.get(name) || null;
}

export function invokeRuntimeHook(name, ...args) {
  const fn = hooks.get(name);
  if (!fn) {
    throw new Error(`Runtime hook not registered: ${name}`);
  }
  return fn(...args);
}
