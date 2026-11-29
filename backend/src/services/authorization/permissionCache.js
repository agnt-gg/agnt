// In-memory cache of the most recent permission map per user ID.
const lastKnown = new Map();

export function rememberPermissions(userId, permissions) {
  if (userId && permissions && typeof permissions === 'object') lastKnown.set(userId, permissions);
}

export function lastKnownPermissions(userId) {
  return lastKnown.get(userId) || null;
}
