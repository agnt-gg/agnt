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

/**
 * Did local verification fail ONLY because this install cannot check the
 * signature — as opposed to the token being expired, malformed or unsigned?
 *
 * WHY THIS EXISTS. A desktop install verifies cloud tokens with a copy of the
 * issuer's signing key. When the issuer signs with anything else — a rotated
 * JWT_SECRET, a different algorithm — every genuine token fails here, every
 * session is rejected, and re-signing-in cannot help: the new token fails the
 * same way. "Signed in, but this computer's AGNT backend rejected the session."
 *
 * In exactly that case the issuer is asked instead, which is the check hosted
 * tenants already rely on and is STRICTER than the local one (it also checks
 * the server-only proof claim). It does not switch the install into
 * verify-remote mode, so none of that mode's other effects (tenant membership,
 * private JWT_SECRET, strict sockets) apply to a desktop.
 *
 * Deliberately narrow:
 *   - An expired token is never referred. jsonwebtoken checks the signature
 *     BEFORE expiry, so an expired token with a foreign signature arrives here
 *     as 'invalid signature', not TokenExpiredError — hence the explicit exp
 *     check on the payload. Expiry must stay final and offline.
 *   - 'jwt malformed' / 'jwt signature is required' are not referred — there
 *     is nothing genuine to ask about.
 *   - 'invalid algorithm' IS referred, so an issuer moving to asymmetric keys
 *     (api.agnt.gg now publishes an Ed25519 JWKS) cannot lock desktops out.
 *
 * @param {unknown} err the error thrown by jwt.verify
 * @param {string} [token] the token that failed, for the expiry check
 * @param {number} [nowSeconds]
 */
export function isSignatureMismatch(err, token, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!err || err.name !== 'JsonWebTokenError') return false;
  if (err.message !== 'invalid signature' && err.message !== 'invalid algorithm') return false;
  const exp = unverifiedExpiry(token);
  // No readable exp means we cannot prove it is live; the issuer decides.
  return exp === null || exp > nowSeconds;
}

/** The exp claim of a compact JWS, read WITHOUT verification. Null if absent. */
function unverifiedExpiry(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const exp = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))?.exp;
    return typeof exp === 'number' ? exp : null;
  } catch {
    return null;
  }
}
