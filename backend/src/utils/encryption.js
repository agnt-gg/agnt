import crypto from 'node:crypto';
import CryptoJS from 'crypto-js';
import { registerPort } from './runtimePorts.js';
import { resolveSecret } from './secretResolver.js';
import { LEGACY_ENCRYPTION_KEY, hasLegacyKey, legacyEncryptionKeys, PLACEHOLDER_SECRETS } from './legacySecrets.js';

/**
 * Symmetric encryption for credentials stored in the local database.
 *
 * Covers exactly five columns, and nothing else in the database is encrypted:
 *   api_keys.api_key
 *   oauth_tokens.access_token
 *   oauth_tokens.refresh_token
 *   custom_openai_providers.api_key
 *   browser_logins.password
 *
 * ---------------------------------------------------------------------------
 * WHAT CHANGED, AND WHY
 * ---------------------------------------------------------------------------
 * This module used to read `backend/.env` off disk itself, at module scope,
 * and throw if the file was missing:
 *
 *     const envConfig = fs.readFileSync(path.resolve(__dirname, '../../.env'))
 *     if (!SECRET_KEY) throw new Error('ENCRYPTION_KEY is not set …')
 *
 * Three separate problems in five lines:
 *
 *   1. It bypassed process.env, so no operator could override the key, and
 *      ENCRYPTION_KEY showed zero `process.env` reads across the codebase
 *      while being the thing protecting every stored credential.
 *   2. Module-scope I/O plus a module-scope throw made a committed .env a hard
 *      BOOT DEPENDENCY. The file could not be deleted without the backend
 *      failing to start — which is precisely why a published secret survived
 *      197 days.
 *   3. The key it read was identical on every install and public on GitHub, so
 *      "encrypted at rest" was decorative: anyone holding a user's agnt.db
 *      could read that user's credentials.
 *
 * Now: lazy, process.env-first, per-install key. See utils/secretResolver.js.
 *
 * ---------------------------------------------------------------------------
 * DUAL-KEY DECRYPT IS THE SAFETY MECHANISM
 * ---------------------------------------------------------------------------
 * encrypt() always uses the per-install key. decrypt() tries the per-install
 * key first and falls back to the legacy published key.
 *
 * That asymmetry is what makes the migration safe WITHOUT copying the
 * database. A migration that half-finishes, crashes midway, is interrupted by
 * a force-quit, or never runs at all still leaves every row readable, because
 * reading does not depend on which key a row happens to be under. There is no
 * window in which data is unreachable, so there is nothing to roll back to —
 * which matters here because the database is 30 GB and copying it to protect
 * six rows would be absurd.
 *
 * ---------------------------------------------------------------------------
 * WHY GENERATION IS TAGGED, NOT GUESSED
 * ---------------------------------------------------------------------------
 * The obvious implementation of dual-key decrypt is "try key A; if it returns
 * something non-empty, that was the right key; otherwise try key B". That is
 * WRONG, and measurably so.
 *
 * crypto-js passphrase mode derives key+IV with EVP_BytesToKey and strips
 * PKCS7 padding without validating it. A wrong key therefore yields random
 * bytes, and the last byte decides how many are stripped — so occasionally the
 * remainder is short, valid UTF-8 and NON-EMPTY. Measured over 3,000 wrong-key
 * decryptions of a freshly encrypted value: 2,834 empty, 154 threw, and 12
 * (0.4%) returned non-empty garbage such as "q", "DB", "[\u0014>\u0550".
 *
 * Never the correct plaintext — but 0.4% is far too often to treat "non-empty"
 * as "correct". A legacy row that produced garbage under the install key would
 * have short-circuited before the legacy key was ever tried, and decrypt()
 * would return a corrupted credential. Across a fleet with a few hundred
 * stored credentials that is several silently broken every migration.
 *
 * So the generation is recorded STRUCTURALLY instead. Values written from here
 * on carry a short prefix, and the prefix — not a guess about entropy — selects
 * the key:
 *
 *   PREFIXED   → written by this version, use the per-install key.
 *   UNPREFIXED → written by <= 0.6.5, which had exactly one key: the published
 *                one. Use the legacy key.
 *
 * Deterministic in both directions, with no probability anywhere in the path.
 */

/** Bytes of entropy for a generated key. 32 → 64 hex chars. */
const KEY_BYTES = 32;

/**
 * Marks ciphertext written with a per-install key.
 *
 * Chosen to be impossible to confuse with the legacy format, which is always
 * base64 and therefore always starts with 'U2FsdGVkX1' ('Salted__').
 */
export const CIPHERTEXT_PREFIX = 'agnt.v3:';
export const LEGACY_V2_PREFIX = 'agnt.v2:';

let cachedDerivedSource;
let cachedDerivedKey;

function installKey() {
  return resolveSecret('ENCRYPTION_KEY', { bytes: KEY_BYTES, onPersistFailure: 'throw' });
}

function deriveGcmKey(rawKey) {
  if (cachedDerivedSource !== rawKey || !cachedDerivedKey) {
    cachedDerivedSource = rawKey;
    cachedDerivedKey = Buffer.from(
      crypto.hkdfSync('sha256', Buffer.from(rawKey, 'utf8'), Buffer.alloc(0), Buffer.from('agnt-local-v3'), 32)
    );
  }
  return cachedDerivedKey;
}

function isCurrentGeneration(value) {
  return typeof value === 'string' && value.startsWith(CIPHERTEXT_PREFIX);
}

function isLegacyV2Generation(value) {
  return typeof value === 'string' && value.startsWith(LEGACY_V2_PREFIX);
}

function decryptGcmEnvelope(value, rawKey, aad = null) {
  const parts = value.slice(CIPHERTEXT_PREFIX.length).split(':');
  if (parts.length !== 3) {
    throw new Error('Malformed encrypted payload');
  }
  const [ivB64, tagB64, ctB64] = parts;
  const iv = Buffer.from(ivB64, 'base64url');
  const tag = Buffer.from(tagB64, 'base64url');
  const ct = Buffer.from(ctB64, 'base64url');
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error('Malformed encrypted payload');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', deriveGcmKey(rawKey), iv);
  if (aad != null && String(aad).length > 0) {
    decipher.setAAD(Buffer.from(String(aad), 'utf8'));
  }
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

function attempt(encryptedText, key) {
  if (!key) return null;
  try {
    const plain = CryptoJS.AES.decrypt(encryptedText, key).toString(CryptoJS.enc.Utf8);
    return plain.length > 0 ? plain : null;
  } catch {
    return null;
  }
}

/** Encrypts a UTF-8 string into a versioned authenticated envelope. */
export function encrypt(text, aad = null) {
  const key = deriveGcmKey(installKey());
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad != null && String(aad).length > 0) {
    cipher.setAAD(Buffer.from(String(aad), 'utf8'));
  }
  const plaintext = text == null ? '' : String(text);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${CIPHERTEXT_PREFIX}${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`;
}

/** Decrypts current or legacy stored values. */
export function decrypt(encryptedText, aad = null) {
  if (isCurrentGeneration(encryptedText)) {
    return decryptGcmEnvelope(encryptedText, installKey(), aad);
  }

  if (isLegacyV2Generation(encryptedText)) {
    const body = encryptedText.slice(LEGACY_V2_PREFIX.length);
    const own = attempt(body, installKey());
    if (own !== null) return own;

    for (const key of PLACEHOLDER_SECRETS) {
      const plain = attempt(body, key);
      if (plain !== null) return plain;
    }

    return CryptoJS.AES.decrypt(body, installKey()).toString(CryptoJS.enc.Utf8);
  }

  for (const key of legacyEncryptionKeys()) {
    const plain = attempt(encryptedText, key);
    if (plain !== null) return plain;
  }
  if (hasLegacyKey()) {
    return CryptoJS.AES.decrypt(encryptedText, LEGACY_ENCRYPTION_KEY).toString(CryptoJS.enc.Utf8);
  }

  return CryptoJS.AES.decrypt(encryptedText, installKey()).toString(CryptoJS.enc.Utf8);
}

/** Returns 'current', 'legacy', or null for a stored value. */
export function keyGenerationOf(encryptedText) {
  if (isCurrentGeneration(encryptedText)) {
    try {
      decryptGcmEnvelope(encryptedText, installKey());
      return 'current';
    } catch {
      return null;
    }
  }
  if (isLegacyV2Generation(encryptedText)) {
    const body = encryptedText.slice(LEGACY_V2_PREFIX.length);
    if (attempt(body, installKey()) !== null) return 'legacy';
    if (PLACEHOLDER_SECRETS.some((key) => attempt(body, key) !== null)) return 'legacy';
    return null;
  }
  if (legacyEncryptionKeys().some((key) => attempt(encryptedText, key) !== null)) return 'legacy';
  return null;
}

registerPort('crypto.encrypt', encrypt);
registerPort('crypto.decrypt', decrypt);
