import { setMediaCookie, clearMediaCookie } from '@/services/mediaAuth.js';
import { authSubject, licenseMatchesSubject, licenseSubject } from './licenseIdentity.js';
import { userFromJwt, expiryMsFromJwt } from './jwt.js';
import { SESSION } from '@/utils/sessionState.js';
import { featureFromSubscription, syncTokenWithBackend, isFlagMap } from './userAuthHelpers.js';
import { userAuthActions } from './userAuthActions.js';
export { sessionRejectedMessage, classifyAuthError, featureFromSubscription, isDefinitiveAuthRejection } from './userAuthHelpers.js';
export { userFromJwt } from './jwt.js';
export { SESSION } from '@/utils/sessionState.js';

export default {
  namespaced: true,
  state: {
    token: localStorage.getItem('token') || null,
    user: null,
    userName: null,
    userEmail: null,
    userPseudonym: null, // Store pseudonym here
    subscription: null,
    planType: 'free',
    planFeatures: {},
    hasCompletedOnboarding: localStorage.getItem('hasCompletedOnboarding') === 'true',

    // License validation state
    signedLicense: JSON.parse(localStorage.getItem('signedLicense') || 'null'),
    licenseStatus: 'unknown', // 'valid', 'expired', 'invalid', 'offline', 'unknown'
    lastLicenseCheck: null,

    // Diagnostic record of why the last fetchUserData failed (if it did).
    // Populated whenever the auth probe fails to confirm a user; cleared on
    // a successful probe. Consumed by the router auth-guard so it can tell
    // the user (and any admin watching DevTools) *why* the session is no
    // longer trusted instead of bouncing them to /settings silently.
    //
    // Shape: { reason, status?, detail?, timestamp } or null when healthy.
    // Reasons: no_token | http_401 | http_403 | http_5xx | http_<N> |
    //          timeout | network_error | unauthenticated_response | unknown
    lastAuthFailure: null,

    // Has the backend that serves this app's data confirmed the session?
    // See SESSION above. Starts UNKNOWN on every load — deliberately NOT
    // derived from the presence of a token, because a token you have not
    // checked is exactly what this state exists to stop trusting.
    sessionState: SESSION.UNKNOWN,
    sessionGeneration: 0,
  },
  mutations: {
    SET_SESSION_STATE(state, next) {
      state.sessionState = next;
    },
    SET_TOKEN(state, token) {
      state.sessionGeneration = (state.sessionGeneration || 0) + 1;
      const subjectChanged = authSubject(state.token) !== authSubject(token);
      state.token = token;
      localStorage.setItem('token', token);

      // A token that has just arrived has not been verified by anything yet.
      // Saying otherwise here is how "I have a token" became "I am signed in":
      // the client would have granted itself a session and only found out it
      // was wrong when every subsequent request 401'd. verifySession promotes
      // this to VALID once the backend actually confirms it.
      state.sessionState = SESSION.UNKNOWN;

      // The session now belongs to someone else. Any license held from the
      // previous subject — including the anonymous one the app fetches before
      // login — describes that subject's entitlements, not this one's. Drop it
      // so the next validateLicense is a real request instead of a cache hit.
      if (subjectChanged && state.signedLicense && !licenseMatchesSubject(state.signedLicense, token)) {
        state.signedLicense = null;
        state.planFeatures = {};
        state.licenseStatus = 'unknown';
        localStorage.removeItem('signedLicense');
      }

      // /api/local-file requires a credential, and browser-issued subresource
      // requests (<img>, <video>, <iframe>, and relative URLs inside served
      // HTML) cannot set an Authorization header. The cookie is the only
      // carrier that reaches them. See services/mediaAuth.js.
      setMediaCookie(token);

      // Sync with backend when token is set
      if (token) {
        syncTokenWithBackend(token);
      }
    },
    /**
     * Take the renewed session token the backend offers (X-AGNT-Session-Token,
     * see utils/axiosInterceptor.js and backend services/auth/sessionRenewal.js).
     *
     * Without this the window keeps the token it signed in with, which dies on
     * day 30 even though the backend renewed the session: the window is logged
     * out, and after a restart it has nothing valid to hand back.
     *
     * Deliberately NOT SET_TOKEN: this is the same session continuing, so it
     * must not mark the session unverified or bump its generation. And it only
     * ever moves to a longer-lived token for the account already signed in.
     */
    ADOPT_RENEWED_TOKEN(state, token) {
      if (typeof token !== 'string' || !token || !state.token || token === state.token) return;
      const current = userFromJwt(state.token);
      const renewed = userFromJwt(token);
      if (!current?.id || !renewed?.id || String(current.id) !== String(renewed.id)) return;
      const currentExpiry = expiryMsFromJwt(state.token);
      const renewedExpiry = expiryMsFromJwt(token);
      if (currentExpiry === null || renewedExpiry === null || renewedExpiry <= currentExpiry) return;
      state.token = token;
      localStorage.setItem('token', token);
      setMediaCookie(token);
    },
    CLEAR_TOKEN(state) {
      state.sessionGeneration = (state.sessionGeneration || 0) + 1;
      state.token = null;
      localStorage.removeItem('token');
      clearMediaCookie();
      // No credential, therefore no session. Enforced HERE rather than at the
      // call sites so the invariant cannot be lost by a future caller that
      // forgets — there is no reachable state with a valid session and no
      // token, and this is the only place a token is dropped.
      state.sessionState = SESSION.INVALID;
    },
    SET_USER(state, user) {
      state.user = user;
      state.userName = user?.name || null;
      state.userEmail = user?.email || null;
    },
    SET_PSEUDONYM(state, pseudonym) {
      state.userPseudonym = pseudonym;
    },
    SET_SUBSCRIPTION(state, subscriptionData) {
      state.subscription = subscriptionData;
      state.planType = subscriptionData.planType || 'free';
      state.planFeatures = subscriptionData.features || {};
    },
    CLEAR_SUBSCRIPTION(state) {
      state.subscription = null;
      state.planType = 'free';
      state.planFeatures = {};
    },
    COMPLETE_ONBOARDING(state) {
      state.hasCompletedOnboarding = true;
      localStorage.setItem('hasCompletedOnboarding', 'true');
    },
    RESET_ONBOARDING(state) {
      state.hasCompletedOnboarding = false;
      localStorage.removeItem('hasCompletedOnboarding');
    },

    // License mutations
    SET_SIGNED_LICENSE(state, signedLicense) {
      state.signedLicense = signedLicense;
      state.lastLicenseCheck = Date.now();

      if (signedLicense) {
        // A license carries the subject it was issued to. Applying one that
        // belongs to somebody else is how a paid account renders as free:
        // the anonymous license fetched before login is cryptographically
        // valid, so nothing downstream questions it, and its planType 'free'
        // silently overwrites the 'enterprise' that fetchSubscription just
        // established. Refuse it rather than cache a confident wrong answer.
        if (!licenseMatchesSubject(signedLicense, state.token)) {
          console.warn(
            `\u26a0\ufe0f Ignoring license issued to "${licenseSubject(signedLicense)}" — ` +
            `current session is "${authSubject(state.token)}". Will revalidate.`
          );
          state.signedLicense = null;
          state.licenseStatus = 'unknown';
          localStorage.removeItem('signedLicense');
          return;
        }

        localStorage.setItem('signedLicense', JSON.stringify(signedLicense));

        // Extract plan info from verified license
        if (signedLicense.license) {
          state.planType = signedLicense.license.planType || 'free';
          state.planFeatures = signedLicense.license.features || {};
          state.licenseStatus = 'valid';
        }
      } else {
        localStorage.removeItem('signedLicense');
        state.licenseStatus = 'invalid';
      }
    },
    SET_LICENSE_STATUS(state, status) {
      state.licenseStatus = status;
    },
    CLEAR_LICENSE(state) {
      state.signedLicense = null;
      state.planType = 'free';
      state.planFeatures = {};
      state.licenseStatus = 'invalid';
      localStorage.removeItem('signedLicense');
    },
    SET_AUTH_FAILURE(state, failure) {
      state.lastAuthFailure = failure;
    },
    CLEAR_AUTH_FAILURE(state) {
      state.lastAuthFailure = null;
    },
  },
  actions: userAuthActions,
  getters: {
    /**
     * Signed in means CONFIRMED signed in.
     *
     * This was `!!state.token` — the presence of a string in localStorage,
     * which nothing had verified and which the app could not verify against
     * the server that held its data. Every consumer of this getter (the
     * sidebar, the canvas toolbar, screen navigation, the login panel) was
     * therefore gating on "a token exists", and an expired or revoked one
     * rendered the entire app.
     *
     * Reading sessionState instead means the answer comes from the backend
     * that serves the data — and, crucially, that UNKNOWN renders nothing.
     * See SESSION above.
     */
    isAuthenticated: (state) => state.sessionState === SESSION.VALID,
    sessionState: (state) => state.sessionState,
    userName: (state) => state.userName,
    userEmail: (state) => state.userEmail,
    userPseudonym: (state) => state.userPseudonym || state.userName || state.userEmail?.split('@')[0] || 'User',
    planType: (state) => state.planType,
    planFeatures: (state) => state.planFeatures,
    hasFeature: (state) => (feature) => {
      return state.planFeatures[feature] || false;
    },
    shouldShowOnboarding: (state, getters, rootState, rootGetters) => {
      // Don't show if already completed
      if (state.hasCompletedOnboarding) return false;

      // Don't show if not authenticated
      if (!getters.isAuthenticated) return false;

      // Show onboarding for authenticated users who haven't completed it
      // (Removed activity check - users can now go through onboarding anytime via Tour Settings)
      return true;
    },

    // License getters
    signedLicense: (state) => state.signedLicense,
    licenseStatus: (state) => state.licenseStatus,
    license: (state) => state.signedLicense?.license || null,

    /**
     * Check if the license is valid and verified
     * This is the primary check for premium features
     */
    hasValidLicense: (state) => {
      return state.licenseStatus === 'valid' || state.licenseStatus === 'offline';
    },

    /**
     * Check if user has premium access (non-free plan)
     * Use this for gating premium features
     *
     * Note: Previously required hasValidLicense, but this caused users to be
     * locked out of paid features when license validation failed due to network
     * issues. Now we trust planType from the subscription API as the source of truth.
     */
    isPremium: (state) => {
      return state.planType !== 'free';
    },

    /**
     * Get a specific feature from the verified license
     * Returns the feature config or false if not available
     */
    getLicenseFeature: (state, getters) => (featureName) => {
      const license = state.signedLicense?.license;

      // Primary path: a verified license is the authoritative, stricter
      // instrument — when present it decides, including deciding "disabled".
      if (getters.hasValidLicense && license && license.features) {
        const feature = license.features[featureName];

        // Handle boolean features
        if (typeof feature === 'boolean') return feature;

        // A map of per-service flags (services) is not a toggle: pass it
        // through for the caller to read the key it needs.
        if (isFlagMap(feature)) return feature;

        // Handle object features
        if (typeof feature === 'object' && feature !== null) {
          return feature.enabled ? feature : false;
        }

        return false;
      }

      // Degraded mode: no verified license (validation failed, cache dropped,
      // or not yet fetched). Fall back to what the subscription attests so a
      // paid account's gates don't go dark while isPremium still reads true.
      return featureFromSubscription(state.subscription, state.planType, featureName);
    },

    /**
     * Get rate limits from license
     */
    rateLimits: (state) => {
      return state.signedLicense?.license?.rateLimits || {
        requestsPerHour: 1000,
        requestsPerDay: 10000,
      };
    },

    /**
     * Get time until license expires (for UI display)
     */
    licenseExpiresIn: (state) => {
      if (!state.signedLicense?.license?.expiresAt) return null;
      const now = Math.floor(Date.now() / 1000);
      return state.signedLicense.license.expiresAt - now;
    },
  },
};

