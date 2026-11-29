import { isLocalProviderDisconnected } from './localProviderAccess.js';
import db from '../../models/database/index.js';
import { withTransaction } from '../../models/database/connectionGate.js';
import CryptoJS from 'crypto-js';
import axios from 'axios';
import generateUUID from '../../utils/generateUUID.js';
import { decrypt, encrypt } from '../../utils/encryption.js';
import ENV_KEY_MAP from './envKeyMap.js';
import { discoverSessions } from '../ai/sessionDiscovery.js';
import { getAuthEntry } from './AuthDispatcher.js';
import { getPort, requirePort, registerDefaultPort } from '../../utils/runtimePorts.js';
import { CLIENT_ROW_SUFFIX, clientRowId } from '../../utils/shared/pluginOAuthConstants.js';

// Add this import
import { getUserTokenFromSession } from './sessionTokenExtract.js';
import { authHeader, getSessionToken } from './sessionTokenCache.js';
import { assertPersonalCredentialContext } from '../authorization/TeamExecutionContext.js';
import { credentialUserId, tenantOwnerId } from './tenantOwnership.js';
import { isHostedMember, isAiProvider, canLendToMember, MEMBER_SIGNIN_PROVIDERS, teamPaysForMembers } from './memberAi.js';
import { subscriptionConnectionFor } from '../ai/memberConnections.js';
import { resolveDefaultModel } from '../ai/defaultModel.js';

// THIS IS NEEDED ON THE REMOTE SERVER FOR THE OAUTH SETUP
class AuthManager {
  constructor() {
    this.providers = new Map();
    this.tokenRefreshIntervals = new Map();
    this.remoteUrl = process.env.REMOTE_URL;
  }

  // PUBLIC METHODS
  async getAuthorizationUrl(providerId, userId, state = null) {
    const provider = this.providers.get(providerId);
    if (!provider) throw new Error('Provider not found');
    return provider.getAuthorizationUrl(state || CryptoJS.lib.WordArray.random(32).toString(CryptoJS.enc.Hex));
  }
  async handleCallback(providerId, userId, code) {
    const provider = this.providers.get(providerId);
    if (!provider) throw new Error('Provider not found');

    const tokens = await provider.exchangeCodeForTokens(code);
    await this._saveTokens(userId, providerId, tokens);
    this._scheduleTokenRefresh(userId, providerId, tokens);
    return tokens;
  }
  // Local-first resolver: env var → local SQLite api_keys → remote fallback.
  // Env wins over DB so a sysadmin-pinned value can't be silently overridden by
  // a stale DB row. Remote is always tried last so existing users with
  // remote-stored keys keep working without any opt-in.
  async getValidAccessToken(userId, providerId) {
    assertPersonalCredentialContext();
    userId = credentialUserId(userId); // a team workspace runs with the instance owner's connections
    if(String(userId).startsWith('scope:'))throw new Error('Shared resource owners cannot use personal credentials');
    // A member of a hosted team instance: their own vault, then the team's
    // keys, AI models only (memberAi.js).
    if (isHostedMember(userId)) return this._memberAccessToken(userId, providerId);
    // AGNT Models is credentialed by the account itself: the session token the
    // desktop already holds is what models.agnt.gg accepts. There is no key to
    // store, so nothing below applies.
    if (providerId === 'agnt') return getSessionToken(userId) || null;
    // Tier 1: env var
    const envVar = ENV_KEY_MAP[providerId];
    if (envVar) {
      const envValue = process.env[envVar];
      if (envValue && envValue.trim()) {
        return envValue.trim();
      }
    }

    // A plugin-declared OAuth provider lives only in this install: its tokens
    // are local and refreshed against the plugin's token endpoint. Nothing
    // about it exists remotely, so the remote tier would only ever 404.
    const getPluginAuthProvider = getPort('plugins.getAuthProvider');
      const pluginProvider = getPluginAuthProvider ? getPluginAuthProvider(providerId) : null;
    if (pluginProvider?.type === 'oauth2') {
      return requirePort('plugins.getOAuthAccessToken')({ provider: pluginProvider, userId, store: this });
    }

    // Tier 2: local SQLite api_keys (encrypted)
    try {
      const localKey = await this._getApiKey(userId, providerId);
      if (localKey) return localKey;
    } catch (err) {
      console.warn(`Local api_keys lookup failed for ${providerId}:`, err.message);
    }

    // Tier 3: remote fallback (legacy — for users whose keys still live only on
    // api.agnt.gg and were never saved locally).
    //
    // This is called from workflow nodes and plugins that hold a userId but no
    // request, so it cannot use `getUserTokenFromSession`. It now presents the
    // REMEMBERED session token instead — see services/auth/sessionTokenCache.js.
    //
    // That closes the reason this call was anonymous. While it was, the remote
    // endpoint had to identify the caller from the `userId` QUERY PARAMETER,
    // which is precisely why anyone could ask it for anyone's OAuth token.
    //
    // `userId` is still sent so the endpoint keeps working while its
    // enforcement gate is in shadow. Once that gate is flipped the parameter is
    // ignored and identity comes from the header alone.
    return this._remoteAccessToken(userId, providerId);
  }

  /** This account's credential from its own vault on api.agnt.gg, asked with its own session. */
  async _remoteAccessToken(userId, providerId) {
    if (this.remoteUrl) {
      try {
        const response = await axios.get(`${this.remoteUrl}/auth/valid-token`, {
          params: { userId, providerId },
          // This account's own session, never whichever account was active last.
          headers: authHeader(userId),
          timeout: 5000,
        });
        return response.data?.access_token || null;
      } catch (error) {
        if (error.response?.status === 401) {
          // Reachable once the remote gate is enforcing AND no session token has
          // been seen yet (backend restarted, UI never opened). Actionable
          // rather than silent: returning null alone presents as "provider not
          // connected" with no way to work out why.
          console.warn(
            `[AuthManager] ${providerId}: the remote key store requires an authenticated request and no session ` +
              `token is available yet${getSessionToken(userId) ? '' : ' (none seen for this account since startup)'}. Open the AGNT ` +
              `window once, or re-save your ${providerId} key in Settings > Connected Apps to store it locally.`
          );
          return null;
        }
        if (error.response?.status === 404) {
          // "This user has never connected this provider" — the ordinary answer
          // for most providers on most installs, reached on every model refresh
          // and every background poll. It is a fact about configuration, not a
          // failure, so it must not be logged as one: doing so filled a single
          // tenant's log with 119 identical warnings in six hours and buried
          // the faults worth reading.
          return null;
        }
        console.warn(`Remote key fallback failed for ${providerId}:`, error.message);
        return null;
      }
    }

    return null;
  }
  /**
   * A member of a hosted team instance (memberAi.js). Their own key comes from
   * their own vault with their own session and is never stored here. The
   * team's key is the owner's, used only when the owner pays for members' AI
   * and only for providers that may be lent.
   */
  async _memberAccessToken(memberId, providerId) {
    const owner = tenantOwnerId();
    if (providerId === 'agnt') {
      // AGNT Models bills whichever account's session is presented.
      const teamSession = owner && teamPaysForMembers() ? getSessionToken(owner) : null;
      return teamSession || getSessionToken(memberId) || null;
    }
    // Connected apps (Google, GitHub, Gmail...): the member's OWN connection, from their own vault with their
    // own session, so a plugin the owner approved works for them as themselves. The owner's are never lent.
    if (!isAiProvider(providerId)) return this._remoteAccessToken(memberId, providerId);
    if (MEMBER_SIGNIN_PROVIDERS.has(providerId)) {
      // A subscription sign-in: the member's own, or the owner's if shared (memberConnections.js).
      const connection = await subscriptionConnectionFor(memberId, providerId);
      return connection ? connection.getAccessToken() : null;
    }
    const personal = await this._remoteAccessToken(memberId, providerId);
    if (personal) return personal;
    if (owner && canLendToMember(providerId)) return this.getValidAccessToken(owner, providerId);
    return null;
  }

  /**
   * What a member of a hosted team instance can use: AI models in their own
   * vault, plus the team's when the owner pays. This instance's own sources
   * (env, local rows, CLI logins) are the owner's, not the member's.
   */
  async _memberConnectedApps(memberId, authToken) {
    // Everything in their own vault: their AI keys and their own connected apps (used only as themselves).
    const usable = new Set(await this._remoteConnected(authToken));
    const owner = tenantOwnerId();
    if (owner) {
      // The owner's API keys when the team pays, and the subscriptions they share.
      const team = await this.getConnectedApps(owner, getSessionToken(owner));
      team.forEach(({ providerId }) => { if (canLendToMember(providerId)) usable.add(providerId); });
    }
    return Array.from(usable).map((providerId) => ({ providerId, connected: true }));
  }

  /** Providers connected in this account's vault on api.agnt.gg. Needs its session: anonymous asks are refused. */
  async _remoteConnected(authToken) {
    if (!this.remoteUrl || !authToken) return [];
    try {
      const response = await axios.get(`${this.remoteUrl}/auth/connected`, {
        headers: { Authorization: `Bearer ${authToken}` },
        timeout: 5000,
      });
      if (!Array.isArray(response.data)) return [];
      return response.data
        .map((entry) => (typeof entry === 'string' ? entry : entry?.providerId || entry?.provider_id))
        .filter(Boolean);
    } catch (error) {
      console.warn('getConnectedApps: remote fallback failed:', error.message);
      return [];
    }
  }

  // Local-first connected list: env-sourced providers + local api_keys + local
  // oauth_tokens, merged with the remote /auth/connected list (always-on).
  // Shape preserved: array of { providerId, connected } (frontend compatibility).
  async getConnectedApps(userId, authToken) {
    if (isHostedMember(userId)) return this._memberConnectedApps(userId, authToken);
    const connected = new Set();

    // 1. Env-sourced API keys
    for (const [providerId, envVar] of Object.entries(ENV_KEY_MAP)) {
      const value = process.env[envVar];
      if (value && value.trim()) connected.add(providerId);
    }

    // 2. Local api_keys rows (encrypted UI-saved keys)
    try {
      const apiKeyRows = await new Promise((resolve, reject) => {
        db.all('SELECT provider_id FROM api_keys WHERE user_id = ?', [userId], (err, rows) => {
          if (err) return reject(err);
          resolve(rows || []);
        });
      });
      // OAuth client credentials share this table but are not a connection.
      apiKeyRows.forEach((r) => r.provider_id && !r.provider_id.endsWith(CLIENT_ROW_SUFFIX) && connected.add(r.provider_id));
    } catch (err) {
      console.warn('getConnectedApps: api_keys lookup failed:', err.message);
    }

    // 3. Local oauth_tokens rows (preserve OAuth provider badges; PRD-023B owns the
    //    full OAuth localization — this just surfaces what is already locally stored)
    try {
      const oauthRows = await new Promise((resolve, reject) => {
        db.all('SELECT provider_id FROM oauth_tokens WHERE user_id = ?', [userId], (err, rows) => {
          if (err) return reject(err);
          resolve(rows || []);
        });
      });
      oauthRows.forEach((r) => r.provider_id && connected.add(r.provider_id));
    } catch (err) {
      console.warn('getConnectedApps: oauth_tokens lookup failed:', err.message);
    }

    // 4. Local CLI sessions.
    //
    //    Sources 1-3 can only see a credential AGNT was TOLD about: an env var,
    //    a key saved through the UI, an OAuth row written by our own connect
    //    flow. A user whose only login was made in their terminal has none of
    //    those, so their working CLI session was absent from this list even
    //    though getAccessToken() would happily return its token.
    //
    //    That split was the visible half of issue #82: the provider page said
    //    available (it asks checkApiUsable, which resolves the real credential)
    //    while the integration grid and "is this connected?" checks said no,
    //    because they ask THIS function. Two answers to one question.
    //
    //    ENV_KEY_MAP deliberately omits the CLI providers, so this cannot be
    //    folded into source 1 — their credentials are files and keychain items,
    //    not single env strings.
    //
    //    Cost: filesystem and env reads, plus a TTL-cached OS keychain lookup.
    //    No network, no CLI spawns. Safe on the 60s connected-apps poll.
    try {
      const { connected: liveSessions } = discoverSessions();
      liveSessions.forEach((session) => connected.add(session.providerId));
    } catch (err) {
      // Never let discovery blank the list. A CLI manager throwing must cost
      // the user their CLI badges at worst, never their saved API keys.
      console.warn('getConnectedApps: CLI session discovery failed:', err.message);
    }

    // 5. Remote fallback (always-on; surfaces remote-stored keys for users who
    //    haven't re-saved locally yet). If remote is unreachable, the UI degrades
    //    silently to the local-only set above.
    for (const providerId of await this._remoteConnected(authToken)) connected.add(providerId);

    // Discovery and remote merges must not re-add an account's opt-out.
    if (userId) {
      for (const providerId of connected) {
        if (await isLocalProviderDisconnected(userId, providerId)) connected.delete(providerId);
      }
    }
    return Array.from(connected).map((providerId) => ({ providerId, connected: true }));
  }
  /** Disconnects a provider for this account on the remote server. */
  async _remoteDisconnect(providerId, authToken) {
    if (!this.remoteUrl || !authToken) return;
    const response = await axios.post(`${this.remoteUrl}/auth/disconnect/${encodeURIComponent(providerId)}`, null, {
      headers: { Authorization: `Bearer ${authToken}` },
      timeout: 8000,
      validateStatus: () => true,
    });
    if (response.status >= 400 || response.data?.success !== true) {
      throw new Error(`Couldn't remove ${providerId} from your AGNT account (HTTP ${response.status}). Nothing was disconnected; try again.`);
    }
  }

  /** Disconnects a provider on the remote server and in this install. */
  async disconnectProviderAndRemoveApiKey(providerId, userId, authToken = null) {
    await this._remoteDisconnect(providerId, authToken);
    const run = (sql, params) => new Promise((resolve, reject) => {
      db.run(sql, params, (err) => (err ? reject(err) : resolve()));
    });
    try {
      await withTransaction(db, async () => {
        await run('DELETE FROM oauth_tokens WHERE user_id = ? AND provider_id = ?', [userId, providerId]);
        // Disconnecting also forgets any OAuth client credentials the user
        // entered for a plugin provider: a disconnect leaves nothing behind.
        await run('DELETE FROM api_keys WHERE user_id = ? AND provider_id IN (?, ?)', [userId, providerId, clientRowId(providerId)]);
      }, { label: 'disconnect provider' });
    } catch (err) {
      console.error('Error disconnecting provider (rolled back):', err);
      throw err;
    }
  }

  /**
   * Health for a LOCAL CLI provider, asked of the provider itself.
   *
   * WHY THIS EXISTS
   * ---------------
   * The health ladder below answers "is this connection working?" with
   * `getValidAccessToken()`, which looks in three places: an env var, the
   * encrypted api_keys table, and the remote key store. A CLI provider's
   * credential is in NONE of them — it is a file in the user's home directory
   * or an item in the OS keychain — so that call returns null for every one of
   * them, and the ladder records "No valid token available".
   *
   * That was harmless only because CLI providers were absent from
   * getConnectedApps(), so they were never health-checked at all. The moment
   * discovery put them in that list, every one of them started reporting as a
   * BROKEN connection on a machine where all six were signed in and usable —
   * the integration grid went amber and the user was told, wrongly, that their
   * CLI tools were not connected.
   *
   * A provider whose credential lives outside the vault has to be asked, not
   * looked up. `checkApiUsable()` is the question its own manager already
   * answers for the provider page, and it is TTL-cached, so reusing it here
   * also makes the grid agree with that page instead of contradicting it.
   *
   * @returns {object|null} a health record, or null when this is not a local
   *   provider — in which case the caller falls through to the token ladder
   *   exactly as before.
   */
  async getLocalProviderHealth(providerId, userId) {
    const entry = getAuthEntry(providerId);
    if (!entry?.local || typeof entry.manager?.checkApiUsable !== 'function') return null;

    const lastChecked = new Date().toISOString();
    try {
      if (userId && await isLocalProviderDisconnected(userId, providerId)) return { providerId, isConnected: false, isHealthy: false, lastChecked, error: 'Disconnected for your AGNT account' };
      const status = await entry.manager.checkApiUsable();

      // `available` is the same signal the provider page and the connected list
      // use, so all three now agree by construction.
      if (!status?.available) {
        return {
          status: 'error',
          provider: providerId,
          lastChecked,
          error: status?.hint || 'Not signed in on this machine',
        };
      }

      return {
        status: 'healthy',
        provider: providerId,
        lastChecked,
        details: {
          hasValidToken: true,
          source: status.sourceLabel || status.source || 'local session',
          apiUsable: status.apiUsable === true,
        },
      };
    } catch (error) {
      return {
        status: 'error',
        provider: providerId,
        lastChecked,
        error: error.message || 'Local provider health check failed',
      };
    }
  }

  async checkConnectionHealth(userId, authToken) {
    try {
      // Use the local-first union (env + local DB + OAuth + remote merge) instead of
      // remote-only so env-sourced providers get health-checked and lit on the UI.
      const apps = await this.getConnectedApps(userId, authToken);
      const connectedProviderIds = (Array.isArray(apps) ? apps : [])
        .map((a) => (typeof a === 'string' ? a : a?.providerId || a?.provider_id))
        .filter((id) => id && id !== 'google-login');
      const results = [];

      for (const providerId of connectedProviderIds) {
        try {
          let healthStatus;

          // Local CLI providers keep their credential outside the vault, so the
          // token ladder below cannot see it. Ask the provider instead.
          const localHealth = await this.getLocalProviderHealth(providerId, userId);
          if (localHealth) {
            results.push(localHealth);
            continue;
          }

          // Get token from remote using getValidAccessToken
          const token = await this.getValidAccessToken(userId, providerId);

          if (!token) {
            results.push({
              status: 'error',
              provider: providerId,
              lastChecked: new Date().toISOString(),
              // Name the cause when it is the missing session, so an account
              // problem is never mistaken for a provider being disconnected.
              error:
                this.remoteUrl && !getSessionToken(userId)
                  ? 'No signed-in session for this account yet'
                  : 'No valid token available',
            });
            continue;
          }

          // Check health based on provider type
          switch (providerId) {
            case 'github':
              healthStatus = await checkGitHubHealth(token);
              break;
            case 'slack':
              healthStatus = await checkSlackHealth(token);
              break;
            case 'google':
            case 'google-login':
              healthStatus = await checkGoogleHealth(token);
              break;
            case 'twitter':
              healthStatus = await checkTwitterHealth(token);
              break;
            case 'openai':
              healthStatus = await checkOpenAIHealth(token);
              break;
            case 'anthropic':
              healthStatus = await checkAnthropicHealth(token);
              break;
            case 'claude-code':
              healthStatus = await checkClaudeCodeHealth(token);
              break;
            case 'stripe':
              healthStatus = await checkStripeHealth(token);
              break;
            case 'discord':
              healthStatus = await checkDiscordHealth(token);
              break;
            case 'dropbox':
              healthStatus = await checkDropboxHealth(token);
              break;
            default:
              // For other API key based services, just verify we have a token
              healthStatus = {
                status: 'healthy',
                provider: providerId,
                lastChecked: new Date().toISOString(),
                details: { hasValidToken: true },
              };
          }

          results.push(healthStatus);
        } catch (error) {
          results.push({
            status: 'error',
            provider: providerId,
            lastChecked: new Date().toISOString(),
            error: error.message || 'Health check failed',
          });
        }
      }

      const healthyCount = results.filter((r) => r.status === 'healthy').length;
      const totalCount = results.length;

      let overallStatus = 'healthy';
      if (healthyCount === 0 && totalCount > 0) {
        overallStatus = 'critical';
      } else if (healthyCount < totalCount) {
        overallStatus = 'degraded';
      }

      return {
        overall: overallStatus,
        healthyConnections: healthyCount,
        totalConnections: totalCount,
        providers: results,
        timestamp: new Date().toISOString(),
      };
    } catch (error) {
      console.error('Error checking connection health:', error);
      return {
        overall: 'error',
        healthyConnections: 0,
        totalConnections: 0,
        providers: [],
        timestamp: new Date().toISOString(),
        error: error.message,
      };
    }
  }

  async checkSingleProviderHealth(userId, providerId) {
    try {
      const provider = this.providers.get(providerId);
      if (!provider) {
        throw new Error('Provider not found');
      }

      const token = await this.getValidAccessToken(userId, providerId);
      if (!token) {
        throw new Error('No valid access token available');
      }

      return await provider.checkHealth(token);
    } catch (error) {
      return {
        status: 'error',
        provider: providerId,
        lastChecked: new Date().toISOString(),
        error: error.message,
      };
    }
  }

  async checkConnectionHealthStream(userId, authToken, onUpdate) {
    try {
      // Local-first union (same as checkConnectionHealth) so env-sourced providers
      // appear in the health stream and light up the integration grid.
      const apps = await this.getConnectedApps(userId, authToken);
      const connectedProviderIds = (Array.isArray(apps) ? apps : [])
        .map((a) => (typeof a === 'string' ? a : a?.providerId || a?.provider_id))
        .filter((id) => id && id !== 'google-login');
      const results = [];
      let healthyCount = 0;
      let processedCount = 0;

      // Send initial status
      onUpdate({
        type: 'init',
        totalProviders: connectedProviderIds.length,
        providers: connectedProviderIds,
      });

      // Add a small delay to ensure the initial message is sent
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Check a single provider's health
      const checkProvider = async (providerId) => {
        try {
          let healthStatus;

          // Same branch as checkConnectionHealth. This is the copy the UI
          // actually streams from, so omitting it here would leave the grid
          // amber while the non-streaming path said healthy.
          //
          // It assigns rather than returns: this function's contract is to push
          // into `results`, advance the counters and emit an update, all of
          // which happen below. Returning the record early skipped every one of
          // them, so the provider vanished from the stream instead of being
          // reported healthy — which the streaming test caught.
          const localHealth = await this.getLocalProviderHealth(providerId, userId);
          const token = localHealth ? null : await this.getValidAccessToken(userId, providerId);

          if (localHealth) {
            healthStatus = localHealth;
          } else if (!token) {
            healthStatus = {
              status: 'error',
              provider: providerId,
              lastChecked: new Date().toISOString(),
              error: 'No valid token available',
            };
          } else {
            switch (providerId) {
              case 'github':
                healthStatus = await checkGitHubHealth(token);
                break;
              case 'slack':
                healthStatus = await checkSlackHealth(token);
                break;
              case 'google':
              case 'google-login':
                healthStatus = await checkGoogleHealth(token);
                break;
              case 'twitter':
                healthStatus = await checkTwitterHealth(token);
                break;
              case 'openai':
                healthStatus = await checkOpenAIHealth(token);
                break;
              case 'anthropic':
                healthStatus = await checkAnthropicHealth(token);
                break;
              case 'claude-code':
                healthStatus = await checkClaudeCodeHealth(token);
                break;
              case 'stripe':
                healthStatus = await checkStripeHealth(token);
                break;
              case 'discord':
                healthStatus = await checkDiscordHealth(token);
                break;
              case 'dropbox':
                healthStatus = await checkDropboxHealth(token);
                break;
              default:
                healthStatus = {
                  status: 'healthy',
                  provider: providerId,
                  lastChecked: new Date().toISOString(),
                  details: { hasValidToken: true },
                };
            }
          }

          results.push(healthStatus);
          if (healthStatus.status === 'healthy') healthyCount++;
          processedCount++;

          onUpdate({
            type: 'provider',
            provider: healthStatus,
            progress: {
              processed: processedCount,
              total: connectedProviderIds.length,
              healthy: healthyCount,
            },
          });
        } catch (error) {
          const errorStatus = {
            status: 'error',
            provider: providerId,
            lastChecked: new Date().toISOString(),
            error: error.message || 'Health check failed',
          };
          results.push(errorStatus);
          processedCount++;

          onUpdate({
            type: 'provider',
            provider: errorStatus,
            progress: {
              processed: processedCount,
              total: connectedProviderIds.length,
              healthy: healthyCount,
            },
          });
        }
      };

      // Process all providers in parallel
      await Promise.all(connectedProviderIds.map((id) => checkProvider(id)));

      // Calculate final status
      const totalCount = results.length;
      let overallStatus = 'healthy';
      if (healthyCount === 0 && totalCount > 0) {
        overallStatus = 'critical';
      } else if (healthyCount < totalCount) {
        overallStatus = 'degraded';
      }

      // Send final summary
      onUpdate({
        type: 'summary',
        data: {
          overall: overallStatus,
          healthyConnections: healthyCount,
          totalConnections: totalCount,
          providers: results,
          timestamp: new Date().toISOString(),
        },
      });
    } catch (error) {
      console.error('Error checking connection health:', error);
      throw error;
    }
  }

  // PRIVATE METHODS
  _registerProvider(provider) {
    this.providers.set(provider.id, provider);
  }
  _scheduleTokenRefresh(userId, providerId, tokens) {
    const refreshInterval = 600000; // 10 minutes in milliseconds

    console.log(`Scheduling token refresh for ${providerId} every ${refreshInterval / 1000} seconds`);

    const intervalId = setInterval(async () => {
      console.log(`Attempting to refresh token for ${providerId}`);
      try {
        const newTokens = await this._refreshToken(userId, providerId);
        if (newTokens) {
          console.log(`Successfully refreshed token for ${providerId}`);
        } else {
          console.log(`Failed to refresh token for ${providerId}`);
        }
      } catch (error) {
        console.error(`Error refreshing token for ${providerId}:`, error);
      }
    }, refreshInterval);

    const key = `${userId}:${providerId}`;
    if (this.tokenRefreshIntervals.has(key)) {
      console.log(`Clearing existing refresh interval for ${providerId}`);
      clearInterval(this.tokenRefreshIntervals.get(key));
    }
    this.tokenRefreshIntervals.set(key, intervalId);
  }
  async _fetchAllUsers() {
    return new Promise((resolve, reject) => {
      db.all('SELECT id FROM users', [], (err, rows) => {
        if (err) {
          console.error('Error fetching users:', err);
          reject(err);
        } else {
          resolve(rows);
        }
      });
    });
  }
  async _getApiKey(userId, providerId) {
    return new Promise((resolve, reject) => {
      db.get('SELECT api_key FROM api_keys WHERE user_id = ? AND provider_id = ?', [userId, providerId], (err, row) => {
        if (err) reject(err);
        if (row && row.api_key) {
          try {
            const decryptedApiKey = decrypt(row.api_key);
            console.log(`API key for ${providerId}: Found and decrypted`);
            resolve(decryptedApiKey);
          } catch (decryptError) {
            console.error(`Error decrypting API key for ${providerId}:`, decryptError);
            reject(new Error('Failed to decrypt API key'));
          }
        } else {
          console.log(`API key for ${providerId}: Not found`);
          resolve(null);
        }
      });
    });
  }
  async _saveApiKey(userId, providerId, apiKey) {
    if (!userId) throw new Error('userId is required');
    if (!providerId) throw new Error('providerId is required');
    if (!apiKey || typeof apiKey !== 'string') throw new Error('apiKey must be a non-empty string');
    // The free plan's connection limit (a new account only; never a replacement).
    await (await import('./connectionLimit.js')).assertCanConnect(userId, providerId);

    const encrypted = encrypt(apiKey.trim());
    return new Promise((resolve, reject) => {
      db.run(
        `INSERT OR REPLACE INTO api_keys (id, user_id, provider_id, api_key, updated_at)
         VALUES (?, ?, ?, ?, datetime('now'))`,
        [generateUUID(), userId, providerId, encrypted],
        (err) => {
          if (err) {
            console.error(`Error saving API key for ${providerId}:`, err);
            reject(err);
          } else {
            console.log(`API key for ${providerId}: Saved`);
            resolve();
          }
        }
      );
    });
  }
  async _getTokens(userId, providerId) {
    return new Promise((resolve, reject) => {
      db.get('SELECT * FROM oauth_tokens WHERE user_id = ? AND provider_id = ?', [userId, providerId], (err, row) => {
        if (err) reject(err);
        if (row) {
          try {
            // Decrypt the tokens before returning
            const decryptedTokens = {
              ...row,
              access_token: decrypt(row.access_token),
              refresh_token: row.refresh_token ? decrypt(row.refresh_token) : null,
            };
            console.log(`Tokens for ${providerId}:`, {
              ...decryptedTokens,
              access_token: '[REDACTED]',
              refresh_token: '[REDACTED]',
            });
            resolve(decryptedTokens);
          } catch (decryptError) {
            console.error(`Error decrypting tokens for ${providerId}:`, decryptError);
            reject(new Error('Failed to decrypt tokens'));
          }
        } else {
          console.log(`Tokens for ${providerId}: Not found`);
          resolve(null);
        }
      });
    });
  }
  async _saveTokens(userId, providerId, tokens) {
    // The free plan's connection limit (a new account only; a refresh passes).
    await (await import('./connectionLimit.js')).assertCanConnect(userId, providerId);
    console.log('Saving tokens:', {
      userId,
      providerId,
      tokens: {
        ...tokens,
        access_token: '[REDACTED]',
        refresh_token: tokens.refresh_token ? '[PRESENT]' : '[NOT PRESENT]',
        expires_at: tokens.expires_at ? new Date(tokens.expires_at).toISOString() : null,
      },
    });
    return new Promise((resolve, reject) => {
      db.run(
        `INSERT OR REPLACE INTO oauth_tokens 
        (id, user_id, provider_id, access_token, refresh_token, expires_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`,
        // encrypt(null) does not throw, it returns a ciphertext of "", so the
        // absence of a refresh token has to be decided before encrypting.
        [generateUUID(), userId, providerId, encrypt(tokens.access_token), tokens.refresh_token ? encrypt(tokens.refresh_token) : null, tokens.expires_at || null],
        (err) => {
          if (err) {
            console.error('Error saving tokens:', err);
            reject(err);
          } else {
            resolve();
          }
        }
      );
    });
  }
  async _setupTokenRefreshForUser(userId, authToken) {
    // Desktop version: Token refresh is handled by remote server
    // This method is kept for compatibility but does nothing
    console.log('Desktop: Token refresh is handled by remote server');
    return;
  }
  async _refreshToken(userId, providerId) {
    try {
      const currentTokens = await this._getTokens(userId, providerId);
      if (!currentTokens || !currentTokens.refresh_token) {
        console.log(`No refresh token available for user ${userId} and provider ${providerId}. Skipping refresh.`);
        return null;
      }

      console.log(`Refreshing token for ${providerId}`);
      const provider = this.providers.get(providerId);
      const newTokens = await provider.refreshTokens(currentTokens.refresh_token);
      console.log('New tokens after refresh:', {
        ...newTokens,
        access_token: '[REDACTED]',
        refresh_token: '[REDACTED]',
      });
      await this._saveTokens(userId, providerId, newTokens);
      return newTokens;
    } catch (error) {
      console.error(`Failed to refresh token for user ${userId} and provider ${providerId}:`, error);
      // If refresh fails, we might want to clear the tokens or mark them as invalid
      await this._invalidateTokens(userId, providerId);
      return null;
    }
  }
  async _invalidateTokens(userId, providerId) {
    console.log(`Invalidating tokens for user ${userId} and provider ${providerId}`);
    await this._saveTokens(userId, providerId, {
      access_token: null,
      refresh_token: null,
      expires_at: null,
    });
  }
}

// TODO: move these to their own provider files:

// Provider-specific health check functions
async function checkGitHubHealth(token) {
  try {
    const response = await axios.get('https://api.github.com/user', {
      headers: { Authorization: `Bearer ${token}` },
    });
    return {
      status: 'healthy',
      provider: 'github',
      lastChecked: new Date().toISOString(),
      details: {
        username: response.data.login,
        plan: response.data.plan?.name,
      },
    };
  } catch (error) {
    throw new Error('GitHub token validation failed');
  }
}

async function checkSlackHealth(token) {
  try {
    const response = await axios.post('https://slack.com/api/auth.test', null, {
      headers: { Authorization: `Bearer ${token}` },
    });
    return {
      status: response.data.ok ? 'healthy' : 'error',
      provider: 'slack',
      lastChecked: new Date().toISOString(),
      details: response.data.ok
        ? {
            team: response.data.team,
            user: response.data.user,
          }
        : { error: response.data.error },
    };
  } catch (error) {
    throw new Error('Slack token validation failed');
  }
}

async function checkGoogleHealth(token) {
  try {
    const response = await axios.get('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${token}` },
    });
    return {
      status: 'healthy',
      provider: 'google',
      lastChecked: new Date().toISOString(),
      details: {
        email: response.data.email,
        verified: response.data.verified_email,
      },
    };
  } catch (error) {
    throw new Error('Google token validation failed');
  }
}

// Twitter's GET /2/users/me has a hard 250-call/24h per-user cap, which is
// trivial to exhaust during normal use (every reconnect / panel mount fires a
// health check). Cache the verdict so we don't burn the daily quota, and on
// 429 keep returning "healthy" until the documented reset window passes —
// the cap is on validation, not on whether the token is valid.
const TWITTER_HEALTH_CACHE = new Map(); // token -> { result, expiresAt }
const TWITTER_HEALTH_TTL_MS = 5 * 60 * 1000;
const TWITTER_RATE_LIMIT_REMEMBER = new Map(); // token -> resetEpochMs

export async function checkTwitterHealth(token) {
  const now = Date.now();

  const cached = TWITTER_HEALTH_CACHE.get(token);
  if (cached && cached.expiresAt > now) {
    return cached.result;
  }

  // If Twitter recently told us the 24h cap is blown, don't re-ask until reset.
  const blockedUntil = TWITTER_RATE_LIMIT_REMEMBER.get(token);
  if (blockedUntil && blockedUntil > now) {
    return {
      status: 'healthy',
      provider: 'twitter',
      lastChecked: new Date().toISOString(),
      details: {
        hasValidToken: true,
        note: 'Twitter validation rate-limited; deferred until quota resets',
        retryAfter: new Date(blockedUntil).toISOString(),
      },
    };
  }

  try {
    console.log('Checking Twitter health with token length:', token?.length);
    const response = await axios.get('https://api.twitter.com/2/users/me', {
      headers: { Authorization: `Bearer ${token}` },
    });
    const result = {
      status: 'healthy',
      provider: 'twitter',
      lastChecked: new Date().toISOString(),
      details: {
        username: response.data.data.username,
        id: response.data.data.id,
      },
    };
    TWITTER_HEALTH_CACHE.set(token, { result, expiresAt: now + TWITTER_HEALTH_TTL_MS });
    return result;
  } catch (error) {
    const status = error.response?.status;

    if (status === 401 || status === 403) {
      // Genuine auth failure — token is bad / scopes revoked.
      console.error('Twitter token validation failed:', status, error.response?.data);
      throw new Error('Twitter token validation failed');
    }

    if (status === 429) {
      // Quota — token is fine, Twitter just won't tell us. Park it until reset.
      const resetSec = Number(error.response?.headers?.['x-user-limit-24hour-reset']);
      const resetMs = Number.isFinite(resetSec) ? resetSec * 1000 : now + 60 * 60 * 1000;
      TWITTER_RATE_LIMIT_REMEMBER.set(token, resetMs);
      console.warn(`Twitter health check 429; deferring until ${new Date(resetMs).toISOString()}`);
      return {
        status: 'healthy',
        provider: 'twitter',
        lastChecked: new Date().toISOString(),
        details: {
          hasValidToken: true,
          note: 'Twitter validation rate-limited; deferred until quota resets',
          retryAfter: new Date(resetMs).toISOString(),
        },
      };
    }

    // Network blips, 5xx, etc. — don't claim the token is bad over a transient issue.
    console.warn('Twitter health check transient error:', status || error.message);
    return {
      status: 'healthy',
      provider: 'twitter',
      lastChecked: new Date().toISOString(),
      details: { hasValidToken: true, note: 'Validation skipped due to transient error' },
    };
  }
}

async function checkOpenAIHealth(token) {
  try {
    const response = await axios.get('https://api.openai.com/v1/models', {
      headers: { Authorization: `Bearer ${token}` },
    });
    return {
      status: 'healthy',
      provider: 'openai',
      lastChecked: new Date().toISOString(),
      details: {
        hasAccess: true,
        modelsAvailable: response.data.data.length,
      },
    };
  } catch (error) {
    throw new Error('OpenAI token validation failed');
  }
}

// The provider's current catalogue default. A pinned id here went stale and
// every health check then probed a model the vendor no longer serves.
function healthCheckModel(providerKey) {
  return resolveDefaultModel(providerKey);
}

// Add missing provider health checks
async function checkAnthropicHealth(token) {
  try {
    const response = await axios.post(
      'https://api.anthropic.com/v1/messages',
      {
        model: healthCheckModel('anthropic'),
        max_tokens: 1,
        messages: [{ role: 'user', content: 'test' }],
      },
      {
        headers: {
          'x-api-key': token,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
      }
    );
    return {
      status: 'healthy',
      provider: 'anthropic',
      lastChecked: new Date().toISOString(),
      details: { hasValidToken: true },
    };
  } catch (error) {
    // If it's a 401, token is invalid. Other errors might be rate limits, etc.
    if (error.response?.status === 401) {
      throw new Error('Anthropic token validation failed');
    }
    // For other errors, we might still have a valid token
    return {
      status: 'healthy',
      provider: 'anthropic',
      lastChecked: new Date().toISOString(),
      details: { hasValidToken: true, note: 'Token valid but API returned error' },
    };
  }
}

async function checkClaudeCodeHealth(token) {
  try {
    const response = await axios.post(
      'https://api.anthropic.com/v1/messages',
      {
        model: healthCheckModel('claude-code'),
        max_tokens: 1,
        messages: [{ role: 'user', content: 'test' }],
      },
      {
        headers: {
          Authorization: `Bearer ${token}`,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
      }
    );
    return {
      status: 'healthy',
      provider: 'claude-code',
      lastChecked: new Date().toISOString(),
      details: { hasValidToken: true },
    };
  } catch (error) {
    if (error.response?.status === 401) {
      throw new Error('Claude Code token validation failed');
    }
    return {
      status: 'healthy',
      provider: 'claude-code',
      lastChecked: new Date().toISOString(),
      details: { hasValidToken: true, note: 'Token valid but API returned error' },
    };
  }
}

async function checkStripeHealth(token) {
  try {
    const response = await axios.get('https://api.stripe.com/v1/charges?limit=1', {
      headers: {
        Authorization: `Bearer ${token}`,
        'Stripe-Version': '2023-10-16',
      },
    });
    return {
      status: 'healthy',
      provider: 'stripe',
      lastChecked: new Date().toISOString(),
      details: { hasValidToken: true },
    };
  } catch (error) {
    if (error.response?.status === 401) {
      throw new Error('Stripe token validation failed');
    }
    return {
      status: 'healthy',
      provider: 'stripe',
      lastChecked: new Date().toISOString(),
      details: { hasValidToken: true },
    };
  }
}

async function checkDiscordHealth(token) {
  try {
    const response = await axios.get('https://discord.com/api/v10/users/@me', {
      headers: { Authorization: `Bot ${token}` },
    });
    return {
      status: 'healthy',
      provider: 'discord',
      lastChecked: new Date().toISOString(),
      details: {
        username: response.data.username,
        id: response.data.id,
      },
    };
  } catch (error) {
    if (error.response?.status === 401) {
      throw new Error('Discord token validation failed');
    }
    throw error;
  }
}

async function checkDropboxHealth(token) {
  try {
    console.log('Checking Dropbox health with token length:', token?.length);
    const response = await axios.post('https://api.dropboxapi.com/2/users/get_current_account', null, {
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
    });
    return {
      status: 'healthy',
      provider: 'dropbox',
      lastChecked: new Date().toISOString(),
      details: {
        email: response.data.email,
        name: response.data.name.display_name,
      },
    };
  } catch (error) {
    console.error('Dropbox health check error:', {
      status: error.response?.status,
      data: error.response?.data,
      message: error.message,
    });
    if (error.response?.status === 401) {
      throw new Error('Dropbox token validation failed');
    }
    throw error;
  }
}

export default new AuthManager();

registerDefaultPort('auth.manager', {
  checkConnectionHealth: (...a) => AuthManager.checkConnectionHealth(...a),
  checkSingleProviderHealth: (...a) => AuthManager.checkSingleProviderHealth(...a),
  checkConnectionHealthStream: (...a) => AuthManager.checkConnectionHealthStream(...a),
});
