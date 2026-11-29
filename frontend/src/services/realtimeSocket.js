// Shared singleton realtime Socket.IO handle and low-level emitters.
// Kept in services/ so Vuex stores and services can read or emit without
// depending upward on composables/useRealtimeSync.js.
let socket = null;

export function getRealtimeSocket() {
  return socket;
}

export function setRealtimeSocket(nextSocket) {
  socket = nextSocket;
}

export function ensureRealtimeConnected() {
  if (socket && !socket.connected) socket.connect();
}

export function emitSteer(conversationId, content) {
  return new Promise((resolve) => {
    if (!socket || !socket.connected) {
      resolve({ ok: false, error: 'disconnected' });
      return;
    }
    const timeout = setTimeout(() => resolve({ ok: false, error: 'timeout' }), 5000);
    socket.emit('steer', { conversationId, content }, (resp) => {
      clearTimeout(timeout);
      resolve(resp || { ok: false, error: 'no_response' });
    });
  });
}

export function emitClearSteer(conversationId) {
  return new Promise((resolve) => {
    if (!socket || !socket.connected) {
      resolve({ ok: false, error: 'disconnected' });
      return;
    }
    const timeout = setTimeout(() => resolve({ ok: false, error: 'timeout' }), 3000);
    socket.emit('clear_steer', { conversationId }, (resp) => {
      clearTimeout(timeout);
      resolve(resp || { ok: false, error: 'no_response' });
    });
  });
}
