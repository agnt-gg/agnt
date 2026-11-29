import axios from 'axios';
import { API_CONFIG } from '@/tt.config.js';

function isWrongInstance(response) {
  return response?.data?.reason === 'not_tenant_member';
}

export function sessionRejectedMessage(failure) {
  if (failure?.reason === 'wrong_instance') {
    return 'You\u2019re signed in, but you don\u2019t have access to this workspace yet. Ask its owner to add you, then sign in again with a new code.';
  }
  return 'Signed in, but this computer\u2019s AGNT backend rejected the session. Restart AGNT and try again.';
}

function isPlanDenial(response) {
  const data = response?.data;
  if (!data || typeof data !== 'object') return false;
  return Boolean(data.requiredFeature) || data.error === 'Feature not available' || data.error === 'Upgrade required';
}

export function classifyAuthError(error) {
  const timestamp = Date.now();
  if (error?.response) {
    const status = error.response.status;
    const detail = error.response.data?.error || null;
    if (status === 401) return { reason: 'http_401', status, detail, timestamp };
    if (status === 403 && isWrongInstance(error.response)) {
      return { reason: 'wrong_instance', status, detail, timestamp };
    }
    if (status === 403 && isPlanDenial(error.response)) {
      return {
        reason: 'plan_denied',
        status,
        detail,
        requiredFeature: error.response.data?.requiredFeature || null,
        timestamp,
      };
    }
    if (status === 403) return { reason: 'http_403', status, detail, timestamp };
    if (status >= 500) return { reason: 'http_5xx', status, detail, timestamp };
    return { reason: `http_${status}`, status, detail, timestamp };
  }
  if (error?.code === 'ECONNABORTED' || /timeout/i.test(error?.message || '')) {
    return { reason: 'timeout', detail: error?.message || null, timestamp };
  }
  if (error?.message) {
    return { reason: 'network_error', detail: error.message, timestamp };
  }
  return { reason: 'unknown', timestamp };
}

export function isFlagMap(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !('enabled' in value);
}

export function featureFromSubscription(subscription, planType, featureName) {
  if (!subscription || !planType || planType === 'free') return false;
  const f = subscription.features || {};
  switch (featureName) {
    case 'webhooks':
      return f.webhooks ? { enabled: true, interval: f.webhookInterval ?? null } : false;
    case 'emailServer':
      return f.emailServer ? { enabled: true, interval: f.emailInterval ?? null } : false;
    case 'cloudSync':
      return f.cloudSync ? { enabled: true, interval: f.syncInterval ?? null } : false;
    case 'apiAccess':
      return f.apiAccess ? { enabled: true, tier: planType } : false;
    case 'multiUser':
      return f.multiUser ? { enabled: true, maxSeats: f.maxUsers ?? 1 } : false;
    case 'services':
      // A map of per-service booleans ({ mail: true, hostedWebhooks: true, … }),
      // not a toggle. Passed through whole; useLicense reads one key at a time.
      return isFlagMap(f.services) ? f.services : false;
    default: {
      // Boolean passthrough for flat flags (whiteLabel, sla, coreFeatures…).
      // Absent keys — notably `plugins`, which the subscription payload does
      // not carry — must NOT be synthesized from the plan tier.
      const v = f[featureName];
      return typeof v === 'boolean' ? v : false;
    }
  }
}

const DEFINITIVE_AUTH_REJECTIONS = new Set([
  'http_401',
  'http_403',
  'unauthenticated_response',
  'no_token',
  // DELIBERATELY ABSENT: 'plan_denied'. It is a 403, but it means "your plan
  // does not include this", not "your credential is bad". Adding it here would
  // log out every free user who touches a paid endpoint, and re-logging in
  // would return them to the same 403 — an unbreakable loop.
]);

export function isDefinitiveAuthRejection(reason) {
  return DEFINITIVE_AUTH_REJECTIONS.has(reason);
}

export const syncTokenWithBackend = async (token) => {
  try {
    const response = await axios.post(
      `${API_CONFIG.BASE_URL}/users/sync-token`,
      {},
      {
        headers: {
          Authorization: `Bearer ${token}`,
        },
        withCredentials: true,
      }
    );

    if (response.data.success) {
      console.log('Token synchronized with backend successfully');
    }
  } catch (error) {
    console.error('Error syncing token with backend:', error);
  }
};

export function planChangeBody({ newPlanType, interval, promoCode } = {}) {
  return { newPlanType, ...(interval ? { interval } : {}), ...(promoCode ? { promoCode } : {}) };
}
