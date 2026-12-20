/**
 * HOW THIS INSTALL DECIDES A TOKEN IS GENUINE.
 *
 * One variable, read in one place. Two modules need the answer and each
 * imports the other for something else, so the parse lives here rather than
 * in either of them.
 *
 *   local          (default)  jwt.verify against JWT_SECRET. Correct only when
 *                             this process holds the issuer's signing key —
 *                             which every desktop install does, and which is
 *                             why the key shipped in the first place.
 *
 *   verify-remote             this process holds a PRIVATE JWT_SECRET that
 *                             verifies nothing, and asks api.agnt.gg whether
 *                             each token is genuine. For any install that is
 *                             reachable from a network: hosted tenants, and
 *                             every container image.
 *
 * Nothing on a desktop install sets this variable, so verify-remote is also
 * the signal that an install is a network install — see
 * services/auth/tenantOwnership.js for what follows from that.
 */

export const AUTH_MODE_ENV = 'AGNT_AUTH_MODE';
export const AUTH_MODE_VERIFY_REMOTE = 'verify-remote';

/**
 * True when this install should ask the issuer rather than verify locally.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function isRemoteVerifyMode(env = process.env) {
  return String(env[AUTH_MODE_ENV] || '').trim().toLowerCase() === AUTH_MODE_VERIFY_REMOTE;
}

/** True when local verification failed on signature or algorithm for a non-expired token. */
export function isSignatureMismatch(err, token, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!err || err.name !== 'JsonWebTokenError') return false;
  if (err.message !== 'invalid signature' && err.message !== 'invalid algorithm') return false;
  const payload = decodePayload(token);
  if (!payload) return false;
  if (payload.exp === undefined) return true;
  return typeof payload.exp === 'number' && Number.isFinite(payload.exp) && payload.exp > nowSeconds;
}

function decodePayload(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
