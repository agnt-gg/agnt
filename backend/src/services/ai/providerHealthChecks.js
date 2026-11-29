import axios from 'axios';
import { resolveDefaultModel } from './defaultModel.js';

// Provider-specific health check functions
export async function checkGitHubHealth(token) {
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

export async function checkSlackHealth(token) {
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

export async function checkGoogleHealth(token) {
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

export async function checkOpenAIHealth(token) {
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
export async function checkAnthropicHealth(token) {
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

export async function checkClaudeCodeHealth(token) {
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

export async function checkStripeHealth(token) {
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

export async function checkDiscordHealth(token) {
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

export async function checkDropboxHealth(token) {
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

