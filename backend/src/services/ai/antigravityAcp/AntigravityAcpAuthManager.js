/**
 * Connection status, model list and sign-in for the Antigravity provider,
 * answered by Google's Antigravity CLI.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AcpConnection, getSharedAcpConnection, AUTH_REQUIRED_CODE } from './acpConnection.js';
import { agyWorkspaceDir, agyAppDataDir, agyAcpArgs, removeAgySessionFiles } from './agyCli.js';

const PROBE_TTL_MS = 60_000;
const LOGIN_TIMEOUT_MS = 10 * 60_000;
const LOGIN_SESSION_TTL_MS = 15 * 60_000;
const AUTH_URL_WAIT_MS = 4_000;
const SIGN_IN_INFO_URL = 'https://antigravity.google/docs/install?tab=cli';
const CONNECTED_MARKER = 'antigravity-cli-session';

export class AntigravityAcpAuthManager {
  constructor({ connection = null, createLoginConnection = null } = {}) {
    this.connectionOverride = connection;
    this.createLoginConnection = createLoginConnection;
    this.probeCache = null;
    this.probeInFlight = null;
    this.loginSessions = new Map();
  }

  get connection() {
    return this.connectionOverride || getSharedAcpConnection();
  }

  /** Open and immediately close an empty session: proves sign-in and reports tier and models. */
  async probe({ forceRefresh = false } = {}) {
    const now = Date.now();
    if (!forceRefresh && this.probeCache && now - this.probeCache.at < PROBE_TTL_MS) return this.probeCache.value;
    if (this.probeInFlight) return this.probeInFlight;
    this.probeInFlight = this.#runProbe()
      .then((value) => {
        this.probeCache = { at: Date.now(), value };
        return value;
      })
      .finally(() => { this.probeInFlight = null; });
    return this.probeInFlight;
  }

  async #runProbe() {
    const connection = this.connection;
    if (!connection.isInstalled()) return { installed: false, signedIn: false };
    try {
      await connection.ensureStarted();
      const session = await connection.request('session/new', { cwd: agyWorkspaceDir(), mcpServers: [] });
      const modelOption = (session.configOptions || []).find((option) => option.id === 'model');
      const models = (modelOption?.options || []).map((option) => ({ id: option.value, name: option.name || option.value }));
      const tier = session._meta?.antigravity?.tier || null;
      connection.request('session/close', { sessionId: session.sessionId }, 10_000)
        .catch(() => {})
        .finally(() => removeAgySessionFiles(session.sessionId));
      return { installed: true, signedIn: true, tier, models, defaultModel: modelOption?.currentValue || null };
    } catch (error) {
      if (error?.code === AUTH_REQUIRED_CODE || /authentication required/i.test(error?.message || '')) {
        return { installed: true, signedIn: false };
      }
      return { installed: true, signedIn: false, error: error?.message || String(error) };
    }
  }

  invalidate() {
    this.probeCache = null;
  }

  async checkApiUsable({ forceRefresh = false } = {}) {
    const result = await this.probe({ forceRefresh });
    if (!result.installed) {
      return { available: false, apiUsable: false, installed: false, source: 'antigravity-cli', hint: 'Install the Antigravity CLI from antigravity.google, then connect Antigravity.' };
    }
    if (!result.signedIn) {
      return { available: false, apiUsable: false, installed: true, source: 'antigravity-cli', hint: result.error ? `Antigravity CLI error: ${result.error}` : 'Sign in to Antigravity to connect.' };
    }
    const tierName = result.tier?.name || null;
    return {
      available: true,
      apiUsable: true,
      installed: true,
      source: 'antigravity-cli',
      sourceLabel: 'Antigravity CLI sign-in',
      tier: tierName || 'antigravity',
      paidTier: tierName && !/free/i.test(tierName) ? tierName : null,
      models: result.models.map((model) => model.id),
    };
  }

  /** Model ids the signed-in account is offered, or [] when not signed in. */
  async listModels({ forceRefresh = false } = {}) {
    const result = await this.probe({ forceRefresh });
    return result.signedIn ? result.models : [];
  }

  /** A fixed marker when agy is signed in, otherwise null. */
  async getAccessToken() {
    const result = await this.probe();
    return result.signedIn ? CONNECTED_MARKER : null;
  }

  async refreshAccessToken() {
    this.invalidate();
    const result = await this.probe({ forceRefresh: true });
    return result.signedIn ? { success: true } : { success: false, revoked: true, error: 'Antigravity is not signed in on this computer.' };
  }

  isCoolingDown() {
    return false;
  }

  cooldownMsLeft() {
    return 0;
  }

  isUsingApiKey() {
    return false;
  }

  /**
   * Start agy's own Google sign-in. agy opens the browser and receives the
   * callback itself; AGNT tracks completion for the connect dialog.
   */
  async startOAuth() {
    const sessionId = crypto.randomBytes(16).toString('hex');
    const login = { state: 'pending', error: null, startedAt: Date.now() };
    this.loginSessions.set(sessionId, login);
    this.#pruneLoginSessions();

    const current = await this.probe({ forceRefresh: true });
    if (current.signedIn) {
      login.state = 'success';
      return { sessionId, authUrl: SIGN_IN_INFO_URL, alreadySignedIn: true };
    }

    const captureFile = path.join(agyAppDataDir(), `signin-url-${sessionId}.txt`);
    const connection = this.createLoginConnection
      ? this.createLoginConnection({ captureFile })
      : new AcpConnection({ args: agyAcpArgs(), env: { ...process.env, ...browserCaptureEnv(captureFile) } });
    connection.ensureStarted()
      .then(() => connection.request('authenticate', { methodId: 'oauth-personal' }, LOGIN_TIMEOUT_MS))
      .then(() => {
        login.state = 'success';
        this.invalidate();
      })
      .catch((error) => {
        login.state = 'error';
        login.error = error?.message || String(error);
      })
      .finally(() => {
        connection.stop();
        fs.rm(captureFile, { force: true }, () => {});
      });

    const authUrl = await waitForCapturedUrl(captureFile, AUTH_URL_WAIT_MS);
    return { sessionId, authUrl: authUrl || SIGN_IN_INFO_URL };
  }

  getSessionStatus(sessionId) {
    const login = this.loginSessions.get(sessionId);
    if (!login) return { status: 'error', error: 'Unknown or expired sign-in session.' };
    return login.state === 'error' ? { status: 'error', error: login.error } : { status: login.state };
  }

  #pruneLoginSessions() {
    const cutoff = Date.now() - LOGIN_SESSION_TTL_MS;
    for (const [id, login] of this.loginSessions) if (login.startedAt < cutoff) this.loginSessions.delete(id);
  }

  /** Signs agy out on this computer (it is the same sign-in the user's own agy uses). */
  async logout() {
    try {
      await this.connection.ensureStarted();
      await this.connection.request('logout', {});
      this.invalidate();
      return { success: true };
    } catch (error) {
      return { success: false, error: error?.message || String(error) };
    }
  }
}

/**
 * Ask agy to hand the sign-in URL to a small script instead of opening a
 * browser, so the connect dialog can open it. Browsers ignore unknown
 * BROWSER values, so a CLI that does not read the variable is unaffected.
 */
function browserCaptureEnv(captureFile) {
  const dir = agyAppDataDir();
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform === 'win32') {
    const script = path.join(dir, 'capture-signin-url.cmd');
    fs.writeFileSync(script, `@echo off\r\n> "${captureFile}" echo %~1\r\n`);
    return { BROWSER: script };
  }
  const script = path.join(dir, 'capture-signin-url.sh');
  fs.writeFileSync(script, `#!/bin/sh\nprintf '%s' "$1" > '${captureFile.replace(/'/g, "'\\''")}'\n`, { mode: 0o700 });
  return { BROWSER: script };
}

async function waitForCapturedUrl(file, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const text = fs.readFileSync(file, 'utf8').trim();
      if (/^https:\/\//.test(text)) return text;
    } catch {
      /* not written yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return null;
}

const sharedAuthManager = new AntigravityAcpAuthManager();
export default sharedAuthManager;
