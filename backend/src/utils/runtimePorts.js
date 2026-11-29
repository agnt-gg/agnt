// Runtime port registry and domain event bus.

const ports = new Map();
const eventListeners = new Map();

export function registerPort(name, impl) {
  if (typeof name !== 'string' || !name) throw new Error('Port name must be a non-empty string');
  ports.set(name, impl);
}

export function registerDefaultPort(name, impl) {
  if (typeof name !== 'string' || !name) throw new Error('Port name must be a non-empty string');
  if (!ports.has(name)) ports.set(name, impl);
}

export function getPort(name) {
  return ports.get(name) ?? null;
}

export function requirePort(name) {
  const impl = ports.get(name);
  if (!impl) throw new Error(`Runtime port not registered: ${name}`);
  return impl;
}

export function invokePort(name, ...args) {
  const fn = requirePort(name);
  return fn(...args);
}

export function hasPort(name) {
  return ports.has(name);
}

export function clearPort(name) {
  ports.delete(name);
}

export function onDomainEvent(eventName, handler) {
  if (!eventListeners.has(eventName)) eventListeners.set(eventName, new Set());
  eventListeners.get(eventName).add(handler);
  return () => eventListeners.get(eventName)?.delete(handler);
}

export function emitDomainEvent(eventName, payload) {
  const handlers = eventListeners.get(eventName);
  if (!handlers || handlers.size === 0) return [];
  const results = [];
  for (const handler of [...handlers]) {
    try {
      results.push(handler(payload));
    } catch {
      // Listeners must not break the emitting operation.
    }
  }
  return results;
}
