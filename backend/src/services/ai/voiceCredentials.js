// Resolves available credentials for realtime voice calls.
import { isLocalProviderDisconnected } from '../auth/localProviderAccess.js';
import { subscriptionConnectionFor } from './memberConnections.js';
import AuthManager from '../auth/AuthManager.js';

const tokenText = (value) => (typeof value === 'string' ? value.trim() : '');

export const VOICE_CREDENTIAL_SOURCE = Object.freeze({ PLATFORM: 'openai', CHATGPT: 'openai-codex' });

async function voiceSubscriptionConnection(userId) {
  return subscriptionConnectionFor(userId, 'openai-codex');
}

export async function resolveVoiceCredentials(userId, dependencies = {}) {
  const resolveConnection = dependencies.subscriptionConnection || voiceSubscriptionConnection;
  let connection = dependencies.connection || null;
  if (!connection) {
    try { connection = await resolveConnection(userId); } catch (error) { console.warn(`[speech] ChatGPT sign-in lookup failed: ${error.message}`); }
  }
  const isDisconnected = dependencies.isLocalProviderDisconnected || isLocalProviderDisconnected;
  const codexDisconnected = userId ? await isDisconnected(userId, 'openai-codex') : false;
  const candidates = [];
  const seen = new Set();
  const add = (candidate) => { if (!seen.has(candidate.token)) { seen.add(candidate.token); candidates.push(candidate); } };

  if (connection) {
    try {
      const token = codexDisconnected ? '' : tokenText(await connection.ensureValidOAuthToken());
      if (token) {
        let accountId = null;
        try { accountId = connection.getChatGptAccountId() || null; } catch { /* Optional claim. */ }
        add(token.startsWith('sk-') ? { token, source: VOICE_CREDENTIAL_SOURCE.PLATFORM, accountId: null } : { token, source: VOICE_CREDENTIAL_SOURCE.CHATGPT, accountId });
      }
    } catch { /* Discovery is optional; the platform candidate remains usable. */ }
  }
  try {
    const manager = dependencies.authManager || AuthManager;
    const token = tokenText(await manager.getValidAccessToken(userId, 'openai'));
    if (token) add({ token, source: VOICE_CREDENTIAL_SOURCE.PLATFORM, accountId: null });
  } catch { /* Unavailable vaults do not make a capability probe fatal. */ }
  return candidates;
}

export async function resolveVoiceCredential(userId) {
  return (await resolveVoiceCredentials(userId))[0] ?? null;
}

export async function hasVoiceCredential(userId) {
  return (await resolveVoiceCredentials(userId)).length > 0;
}

export function isBorrowedCredential(source) {
  return source === VOICE_CREDENTIAL_SOURCE.CHATGPT;
}
