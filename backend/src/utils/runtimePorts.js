// Typed runtime port registry and lightweight domain event bus (Foundation layer).
// Lower layers consume narrow ports or emit domain events; higher layers register
// implementations at module load or from the composition root in server.js.

const ports = new Map();
const eventListeners = new Map();

export function registerPort(name, impl) {
  if (typeof name !== 'string' || !name) throw new Error('Port name must be a non-empty string');
  ports.set(name, impl);
}

export function getPort(name) {
  return ports.get(name) ?? null;
}

export function requirePort(name) {
  const impl = ports.get(name);
  if (!impl) throw new Error(`Runtime port not registered: ${name}`);
  return impl;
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
      // Domain event listeners must not break the emitting operation.
    }
  }
  return results;
}
