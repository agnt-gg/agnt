/**
 * Signs in to a provider that runs on this computer (Claude Code, Codex,
 * Antigravity, Grok Build, Cursor) by the method its backend advertises at
 * /providers/:id/auth/capabilities, so a new local provider needs no change
 * here. Every step asks through the caller's own dialogs (`ui`), so the
 * sign-in runs on whatever page the click happened.
 */
import providerAuthService from './providerAuthService.js';
import { escapeHtml } from '@/utils/vizError.js';

const LOOPBACK_POLL_MS = 1500;
const LOOPBACK_TIMEOUT_MS = 3 * 60 * 1000;

// Model lists cached under the provider's display key; a new sign-in can change them.
const MODEL_CACHE_KEYS = Object.freeze({ 'claude-code': 'Claude-Code_models', antigravity: 'Antigravity_models' });

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The vendor's page, in the system browser on desktop and a new tab on the web. */
export function openExternal(url) {
  if (!url) return;
  if (window.electron?.openExternalUrl) window.electron.openExternalUrl(url);
  else window.open(url, '_blank', 'noopener');
}

function forgetModelList(providerId) {
  const cacheKey = MODEL_CACHE_KEYS[providerId];
  if (cacheKey) localStorage.removeItem(cacheKey);
}

/** URL and one-time code; AGNT polls the backend once the person says they are done. */
async function signInWithDeviceCode(card, { store, ui }) {
  const providerId = card.providerId;
  const session = await store.dispatch('appAuth/startProviderDeviceAuth', providerId);
  if (!session?.success || session.state === 'error') throw new Error(session?.error || session?.message || 'Signing in could not start.');
  const code = session.deviceCode || session.userCode || '';
  const url = session.deviceUrl || '';
  if (!url && !code) throw new Error(session.message || 'No sign-in code came back yet. Try again in a moment.');
  openExternal(url);
  const steps = [
    url ? `<p>A browser window opened at <code>${escapeHtml(url)}</code>.</p>` : '',
    code ? `<p>Enter this one-time code there:</p><p><code style="font-size:16px">${escapeHtml(code)}</code></p>` : '',
    '<p>Finish signing in there, then press <strong>Done</strong>.</p>',
  ].join('');
  const done = await ui.confirm({ title: `Sign in to ${card.name}`, message: steps, confirmText: 'Done' });
  if (!done) return false;
  const result = await store.dispatch('appAuth/pollProviderDeviceAuth', { providerId, sessionId: session.sessionId });
  if (result?.state !== 'success') throw new Error(result?.message || 'Signing in did not finish.');
  return true;
}

/** The vendor's page shows a code; the person pastes it here. A pasted token is the fallback. */
async function signInWithPastedCode(card, { store, ui, capabilities }) {
  const providerId = card.providerId;
  let session;
  try {
    session = await providerAuthService.startOAuth(providerId);
    if (!session?.authUrl) throw new Error('No sign-in page came back.');
  } catch (error) {
    if (!capabilities.includes('connect-token')) throw error;
    return signInWithPastedToken(card, { store, ui });
  }
  openExternal(session.authUrl);
  const codeState = await ui.prompt({
    title: `Sign in to ${card.name}`,
    message: `<p>A browser window opened. Sign in to ${escapeHtml(card.name)}, approve AGNT, then copy the code it shows and paste it here.</p>`,
    placeholder: 'Code',
    confirmText: 'Connect',
  });
  if (!codeState || !codeState.trim()) return false;
  const result = await providerAuthService.exchangeOAuth(providerId, { sessionId: session.sessionId, codeState: codeState.trim() });
  if (!result?.success) throw new Error(result?.error || 'The code was not accepted.');
  return true;
}

async function signInWithPastedToken(card, { store, ui }) {
  const token = await ui.prompt({
    title: `Connect ${card.name}`,
    message: `Paste your ${escapeHtml(card.name)} token.`,
    placeholder: 'Token',
    secret: true,
    confirmText: 'Connect',
  });
  if (!token || !token.trim()) return false;
  const result = await store.dispatch('appAuth/connectProvider', { providerId: card.providerId, payload: { token: token.trim() } });
  if (!result?.success) throw new Error(result?.error || 'The token was not accepted.');
  return true;
}

/** The vendor's page reports back to this computer on its own; AGNT waits for it. */
async function signInWithLoopback(card, { ui }) {
  const providerId = card.providerId;
  const session = await providerAuthService.startOAuth(providerId);
  if (!session?.authUrl) throw new Error('No sign-in page came back.');
  openExternal(session.authUrl);
  ui.toast(`Finish signing in to ${card.name} in your browser.`);
  const deadline = Date.now() + LOOPBACK_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const status = await providerAuthService.pollOAuthStatus(providerId, session.sessionId);
    if (status?.status === 'success') return true;
    if (status?.status === 'error') throw new Error(status.error || 'Signing in failed.');
    await wait(LOOPBACK_POLL_MS);
  }
  throw new Error('Signing in timed out. Try again.');
}

/**
 * Connect or reconnect a provider on this computer.
 * @param {object} card   { providerId, name }
 * @param {object} deps   { store, ui: { confirm, prompt, toast } }
 * @returns {Promise<boolean>} true once connected; false when the person cancelled.
 */
export async function signInLocalProvider(card, { store, ui }) {
  const providerId = card.providerId;
  const capabilities = (await providerAuthService.getCapabilities(providerId).catch(() => null))?.capabilities || [];
  let connected;
  if (capabilities.includes('device-auth')) connected = await signInWithDeviceCode(card, { store, ui });
  else if (capabilities.includes('oauth-pkce')) connected = await signInWithPastedCode(card, { store, ui, capabilities });
  else if (capabilities.includes('oauth-loopback')) connected = await signInWithLoopback(card, { ui });
  else if (capabilities.includes('connect-token')) connected = await signInWithPastedToken(card, { store, ui });
  else throw new Error(`${card.name} signs in through its own app on this computer. Sign in there, then press Test connection.`);
  if (connected) forgetModelList(providerId);
  return connected;
}
