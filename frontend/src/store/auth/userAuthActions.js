import axios from 'axios';
import { API_CONFIG } from '@/tt.config.js';
import LicenseValidator from '@/services/LicenseValidator.js';
import { withFreshness } from '../_utils/withFreshness.js';
import { openCheckout } from '@/services/checkoutLink.js';
import { fetchAppVersion } from '@/services/appVersionService.js';
import { TTL } from '../_utils/freshnessConfig.js';
import { authSubject } from './licenseIdentity.js';
import { userFromJwt } from './jwt.js';
import { offerCodeForCheckout } from '@/services/offer.js';
import { SESSION } from '@/utils/sessionState.js';
import { sessionRejectedMessage, classifyAuthError, syncTokenWithBackend, planChangeBody } from './userAuthHelpers.js';

let inFlightVerify = null;
let inFlightVerifyIdentity = null;

export const userAuthActions = {
    /**
     * Ask the backend that serves this app's data whether the session is real.
     *
     * This is THE gate. Everything else about auth in this module is profile
     * decoration; this is the only thing that may promote a session to VALID.
     *
     * -----------------------------------------------------------------------
     * WHY BASE_URL AND NOT REMOTE_URL
     * -----------------------------------------------------------------------
     * BASE_URL is, by construction, the backend this window is talking to —
     * localhost in a normal desktop launch, the remote origin when the user
     * chose a remote backend. It is the server that answers with the agents,
     * conversations and outputs on screen.
     *
     * Asking THAT server makes the gate and the data one decision. Asking
     * api.agnt.gg instead — which is what this used to do — made them two, and
     * they could disagree in both directions: a session the data server would
     * reject still rendered a full app, and a network hiccup at a server that
     * holds none of your data could bounce you out of it.
     *
     * It also removes the reason the JWT fallback existed. The old code could
     * not reach its auth server while the app was running, so it decoded the
     * token itself and called that good enough. This server cannot be
     * unreachable while the app is up: if it were, there would be no app — the
     * Electron shell shows the connection page instead.
     *
     * DELIBERATELY NOT wrapped in withFreshness. Every other fetch here is
     * cached by TTL; a security gate answered from a cache is a gate that says
     * "valid" for a session that was revoked a minute ago. The guard only calls
     * this when the session is not already VALID, so the steady-state cost is
     * zero, and the cost when it does run is one loopback round trip.
     *
     * @returns {Promise<'valid'|'invalid'|'unknown'>} the resulting state
     */
    async verifySession({ commit, state }) {
      if (!state.token) {
        commit('SET_AUTH_FAILURE', { reason: 'no_token', timestamp: Date.now() });
        commit('SET_SESSION_STATE', SESSION.INVALID);
        return SESSION.INVALID;
      }
      const verifiedToken = state.token;
      const generation = state.sessionGeneration;
      if (inFlightVerify && inFlightVerifyIdentity?.token === verifiedToken && inFlightVerifyIdentity?.generation === generation) return inFlightVerify;
      inFlightVerifyIdentity = { token: verifiedToken, generation };

      inFlightVerify = (async () => {
        try {
          const response = await axios.get(`${API_CONFIG.BASE_URL}/users/auth/status`, {
            headers: { Authorization: `Bearer ${state.token}` },
            withCredentials: true,
            timeout: 10000,
          });

          if (state.token !== verifiedToken || state.sessionGeneration !== generation) return state.sessionState;
          if (response.data?.isAuthenticated && response.data.user) {
            // THE STORED TOKEN IS NEVER SWAPPED HERE, AND THAT IS LOAD-BEARING.
            //
            // This one token is used against TWO authorities: the backend that
            // serves the data, and api.agnt.gg for credits, subscription,
            // referrals, licence, marketplace and connected apps. An earlier
            // version of this branch replaced it with a token the local backend
            // had minted for itself — which the cloud cannot verify. The user
            // stayed signed in and silently lost every one of those, each
            // surfacing as its own 401.
            //
            // A hosted backend that cannot verify a cloud token now resolves it
            // by asking the issuer, and shares that answer with its own
            // synchronous auth paths. Nothing is required of the client.
            commit('SET_USER', response.data.user);
            commit('CLEAR_AUTH_FAILURE');
            commit('SET_SESSION_STATE', SESSION.VALID);
            return SESSION.VALID;
          }

          // A 200 that does not actually confirm anyone. Treated as a refusal,
          // not as an outage: the server answered, and the answer was no.
          commit('SET_AUTH_FAILURE', {
            reason: 'unauthenticated_response',
            status: response.status,
            detail: response.data?.error || null,
            timestamp: Date.now(),
          });
          commit('SET_SESSION_STATE', SESSION.INVALID);
          return SESSION.INVALID;
        } catch (error) {
          if (state.token !== verifiedToken || state.sessionGeneration !== generation) return state.sessionState;
          const failure = classifyAuthError(error);
          commit('SET_AUTH_FAILURE', failure);

          // The asymmetry, in three lines. A definitive rejection ends the
          // session. Anything else — 5xx, timeout, the backend still booting —
          // leaves it UNKNOWN: not trusted, so nothing renders, but not
          // destroyed either, so a blip does not cost the user their sign-in.
          const rejected = failure.reason === 'http_401' || failure.reason === 'http_403';
          commit('SET_SESSION_STATE', rejected ? SESSION.INVALID : SESSION.UNKNOWN);
          if (!rejected) {
            console.warn(`[userAuth] session unverified (${failure.reason}) — not granting, not clearing`);
          }
          return rejected ? SESSION.INVALID : SESSION.UNKNOWN;
        }
      })();

      const request = inFlightVerify;
      try {
        return await request;
      } finally {
        // Only retire this request; a newer account may already be verifying.
        if (inFlightVerify === request) { inFlightVerify = null; inFlightVerifyIdentity = null; }
      }
    },

    /**
     * Hand this token to the local backend's session store.
     *
     * The backend keeps a server-side session alongside the bearer token; some
     * routes (and the media cookie path) read from it. Three login paths each
     * called this by hand from LoginSection.vue, one of them without awaiting
     * it — which is the usual outcome when a step belongs to "a session has
     * started" but lives in a component. It now runs once, from startSession.
     */
    async syncTokenWithBackend({ state }) {
      if (!state.token) return { ok: false, reason: 'no_token' };
      try {
        const response = await axios.post(
          `${API_CONFIG.BASE_URL}/users/sync-token`,
          {},
          {
            headers: { Authorization: `Bearer ${state.token}` },
            withCredentials: true,
          },
        );
        return { ok: Boolean(response.data?.success) };
      } catch (error) {
        // Non-fatal: the bearer token still authenticates every API call. Only
        // the server-side session convenience is missing.
        console.warn('[userAuth] token sync with local backend failed:', error?.message);
        return { ok: false, reason: 'request_failed' };
      }
    },

    /**
     * Remote PROFILE fetch — name, email, pseudonym, and (via fetchSubscription)
     * plan tier. Talks to api.agnt.gg.
     *
     * NOT a session gate, and it must never become one again. It used to be:
     * the router asked this whether to let you in, and when api.agnt.gg could
     * not be reached it answered out of `userFromJwt` — a DECODE, not a verify
     * — so an unchecked token produced a fully rendered app. The fallback below
     * is still here and still useful, but what it now populates is a display
     * name, not an entitlement. verifySession decides who is signed in.
     *
     * A definitive 401/403 here is still meaningful: this is the server that
     * ISSUED the token, so if it disowns it the credential is dead everywhere,
     * and the session ends. That is the one direction this action may still
     * move the gate — revocation only, never a grant.
     */
    fetchUserData: withFreshness('userAuth.fetchUserData', async ({ commit, state, dispatch }) => {
      if (!state.token) {
        commit('SET_AUTH_FAILURE', { reason: 'no_token', timestamp: Date.now() });
        return;
      }

      // TRANSIENT failures only. The remote auth server being unreachable is
      // not evidence that the token is bad, so a locally-decoded user keeps a
      // paired phone working through an outage or an offline page load.
      //
      // The failure record is deliberately NOT cleared. It is the only
      // diagnostic that explains a degraded session, the router guard reads it,
      // and erasing it turns "server rejected you" into a UI that looks signed
      // in while every API call 401s -- silent wrongness instead of a clean
      // bounce. Keeping it costs nothing: the guard only redirects when there
      // is no user at all, so a transient failure still lets the user through.
      const applyJwtFallback = (reason) => {
        const localUser = userFromJwt(state.token);
        if (!localUser) return false;
        commit('SET_USER', localUser);
        console.warn(`[userAuth] using JWT local user after ${reason}`);
        return true;
      };

      try {
        const response = await axios.get(`${API_CONFIG.REMOTE_URL}/users/auth/status`, {
          headers: { Authorization: `Bearer ${state.token}` },
          withCredentials: true,
          timeout: 10000,
        });

        if (response.data.isAuthenticated && response.data.user) {
          commit('SET_USER', response.data.user);
          commit('CLEAR_AUTH_FAILURE');
          // Fetch pseudonym after user data is set
          if (response.data.user.email) {
            dispatch('fetchPseudonym');
          }
        } else {
          // The server answered, and the answer was "no". That is a definitive
          // rejection -- 'unauthenticated_response' is in
          // DEFINITIVE_AUTH_REJECTIONS -- not an outage, so there is nothing
          // here to ride out with a local token.
          //
          // Pairing does not create a session the remote cannot see: /claim
          // hands the phone the initiator's OWN remote-issued token precisely
          // so it has the same capabilities as the desktop (see
          // PairingRoutes.js). If the remote rejects that token it is dead for
          // the desktop too, and the honest response is a clean bounce.
          commit('SET_USER', null);
          commit('SET_AUTH_FAILURE', {
            reason: 'unauthenticated_response',
            status: response.status,
            detail: response.data?.error || null,
            timestamp: Date.now(),
          });
          commit('SET_SESSION_STATE', SESSION.INVALID);
          console.error('Auth status returned but no user data:', response.data);
        }
      } catch (error) {
        const failure = classifyAuthError(error);
        // Always record why. Whether the session survives is a separate
        // question from whether we can explain it, and conflating the two is
        // what made a revoked session look like a working one.
        commit('SET_AUTH_FAILURE', failure);
        // Network/timeout/5xx: restore a local JWT user so a paired phone
        // survives full page loads. Definitive 401/403 get no fallback.
        const definitive = failure.reason === 'http_401' || failure.reason === 'http_403';
        if (definitive) {
          // The issuer disowned the credential. It is dead for every server
          // that trusts it, including the local one, so end the session here
          // rather than wait for the next request to discover it.
          commit('SET_SESSION_STATE', SESSION.INVALID);
        }
        if (definitive || !applyJwtFallback(failure.reason)) {
          console.error(`Error fetching user data (${failure.reason}):`, error);
        }
      }
    }, {
      staleAfter: TTL.userAuthFetchUserData,
      // Scope the cache to the session it was fetched for. A TTL answers "is
      // this data old?", which is the wrong question for a value describing a
      // PERSON: after a logout and a sign-in as someone else, the cached value
      // is not stale, it is somebody else's. See withFreshness.
      identity: (ctx) => authSubject(ctx.state.token),
    }),
    fetchPseudonym: withFreshness('userAuth.fetchPseudonym', async ({ commit, state }) => {
      if (!state.userEmail) return;

      try {
        const response = await axios.get(`${API_CONFIG.REMOTE_URL}/referrals/user/${encodeURIComponent(state.userEmail)}`, {
          headers: { Authorization: `Bearer ${state.token}` },
        });

        if (response.data) {
          const pseudonym = response.data.pseudonym || state.userEmail.split('@')[0];
          commit('SET_PSEUDONYM', pseudonym);
        }
      } catch (error) {
        console.error('Failed to fetch pseudonym:', error);
        // Fallback to email prefix
        const fallback = state.userEmail.split('@')[0];
        commit('SET_PSEUDONYM', fallback);
      }
    }, {
      staleAfter: TTL.userAuthFetchPseudonym,
      identity: (ctx) => authSubject(ctx.state.token),
    }),
    async requestMagicLink({ commit }, email) {
      try {
        const response = await axios.post(`${API_CONFIG.REMOTE_URL}/users/auth/magic-link/request`, { email }, { withCredentials: true });
        return { success: true, message: response.data.message };
      } catch (error) {
        const errorMessage = error.response?.data?.error || 'Failed to send code. Please try again.';
        return { success: false, error: errorMessage };
      }
    },
    async verifyMagicLink({ commit, dispatch, state }, { email, code }) {
      try {
        const response = await axios.post(`${API_CONFIG.REMOTE_URL}/users/auth/magic-link/verify`, { email, code }, { withCredentials: true });

        if (response.data.success && response.data.token) {
          commit('SET_TOKEN', response.data.token);
          commit('SET_USER', {
            id: response.data.userId,
            name: response.data.name,
            email: response.data.email,
            authMethod: response.data.authMethod,
          });

          // Prove the credential to the backend that will actually serve this
          // user's data BEFORE claiming they are signed in. One loopback round
          // trip, and it converts the whole class of "logged in but every
          // request 401s" (mismatched JWT_SECRET, clock skew, a backend that
          // never got the token) into an honest failure at the login screen.
          const sessionState = await dispatch('verifySession');
          if (sessionState !== SESSION.VALID) {
            return { success: false, error: sessionRejectedMessage(state.lastAuthFailure) };
          }

          // If this is a new user, reset onboarding so they see it
          if (response.data.isNewUser) {
            commit('RESET_ONBOARDING');
          }

          // Nothing else is loaded here on purpose. verifySession above moved
          // sessionState to 'valid', and sessionBoot's watcher takes it from
          // there: subscription, license, pseudonym, initializeStore, provider
          // polling, user settings, run resumption. This path used to do four
          // of those by hand while the two Google paths did two and neither
          // did initializeStore — which is precisely why it is no longer any
          // individual sign-in path's job to remember.
          return { success: true, isNewUser: response.data.isNewUser };
        }
        return { success: false, error: 'Verification failed' };
      } catch (error) {
        const errorMessage = error.response?.data?.error || 'Failed to verify code. Please try again.';
        return { success: false, error: errorMessage };
      }
    },
    async devLogin({ commit }) {
      if (process.env.NODE_ENV === 'development') {
        const mockToken = 'dev-' + Math.random().toString(36).substring(2);
        const mockUser = {
          name: 'Dev User',
          email: 'dev@local.test',
        };
        commit('SET_TOKEN', mockToken);
        commit('SET_USER', mockUser);
        // A dev token cannot be verified by the backend, so grant the session
        // explicitly. This is the ONLY place that sets 'valid' without a server
        // confirmation, it is behind a NODE_ENV check, and it exists so the dev
        // path exercises the same session-start sequence as every real login.
        commit('SET_SESSION_STATE', SESSION.VALID);
        // No data loading here — the session watcher does it, same as every
        // other sign-in path.
      }
    },
    fetchSubscription: withFreshness('userAuth.fetchSubscription', async ({ commit, state }) => {
      if (!state.token) {
        console.log('❌ fetchSubscription: No token available');
        return;
      }

      try {
        console.log('🔄 Fetching subscription from API...');
        const response = await axios.get(`${API_CONFIG.REMOTE_URL}/users/subscription/status`, {
          headers: { Authorization: `Bearer ${state.token}` },
          withCredentials: true,
          timeout: 10000,
        });

        console.log('✅ Subscription API response:', response.data);
        console.log('📋 Plan Type from API:', response.data.planType);

        commit('SET_SUBSCRIPTION', response.data);

        console.log('✅ Subscription committed to store. Current planType:', state.planType);
        return response.data;
      } catch (error) {
        console.error('❌ Error fetching subscription:', error);
        console.error('❌ Error response:', error.response?.data);
        commit('CLEAR_SUBSCRIPTION');
        return null;
      }
    }, {
      staleAfter: TTL.userAuthFetchSubscription,
      // 5 minutes is short, but "which plan is this account on" is exactly the
      // kind of answer that must never survive a change of account.
      identity: (ctx) => authSubject(ctx.state.token),
    }),
    async createSubscription({ commit, state }, { planType, interval = 'yearly', pricingTier = 'discount', successUrl, cancelUrl, promoCode }) {
      if (!state.token) {
        throw new Error('Authentication required');
      }

      // Every new subscription starts here, so a yearly one during an offer
      // carries the offer's code (offer.js) and Stripe opens with it applied.
      const code = promoCode || offerCodeForCheckout(interval);
      try {
        const response = await axios.post(
          `${API_CONFIG.REMOTE_URL}/users/subscription/create`,
          { planType, interval, pricingTier, successUrl, cancelUrl, ...(code ? { promoCode: code } : {}) },
          {
            headers: { Authorization: `Bearer ${state.token}` },
            withCredentials: true,
          }
        );

        // Stripe checkout in the user's own browser, through agnt.gg's checkout bridge when the
        // server signed one, so the purchase joins the buyer's website visit (services/checkoutLink.js).
        openCheckout(response.data);

        return response.data;
      } catch (error) {
        console.error('Error creating subscription:', error);
        console.error('Error response:', error.response?.data);
        console.error('Request data:', { planType, interval, pricingTier });
        throw error;
      }
    },
    async cancelSubscription({ commit, state }) {
      if (!state.token) {
        throw new Error('Authentication required');
      }

      try {
        const response = await axios.post(
          `${API_CONFIG.REMOTE_URL}/users/subscription/cancel`,
          {},
          {
            headers: { Authorization: `Bearer ${state.token}` },
            withCredentials: true,
          }
        );

        return response.data;
      } catch (error) {
        console.error('Error cancelling subscription:', error);
        throw error;
      }
    },
    async reactivateSubscription({ commit, state }) {
      if (!state.token) {
        throw new Error('Authentication required');
      }

      try {
        const response = await axios.post(
          `${API_CONFIG.REMOTE_URL}/users/subscription/reactivate`,
          {},
          {
            headers: { Authorization: `Bearer ${state.token}` },
            withCredentials: true,
          }
        );

        return response.data;
      } catch (error) {
        console.error('Error reactivating subscription:', error);
        throw error;
      }
    },
    async updateSubscription({ state }, change) {
      if (!state.token) {
        throw new Error('Authentication required');
      }

      try {
        const response = await axios.post(
          `${API_CONFIG.REMOTE_URL}/users/subscription/update`,
          planChangeBody(change),
          {
            headers: { Authorization: `Bearer ${state.token}` },
            withCredentials: true,
          }
        );

        return response.data;
      } catch (error) {
        console.error('Error updating subscription:', error);
        throw error;
      }
    },
    /**
     * What a plan change would cost, without making it: the amount due now and
     * what the plan renews at. Takes the same change as updateSubscription and
     * sends the same body, so the price shown is the price charged.
     */
    async previewSubscriptionChange({ state }, change) {
      if (!state.token) {
        throw new Error('Authentication required');
      }

      const response = await axios.post(`${API_CONFIG.REMOTE_URL}/users/subscription/preview`, planChangeBody(change), {
        headers: { Authorization: `Bearer ${state.token}` },
        withCredentials: true,
      });
      return response.data;
    },

    /**
     * Validate license with AGNT server
     * Fetches a fresh signed license and verifies it locally
     */
    validateLicense: withFreshness('userAuth.validateLicense', async ({ commit, state }) => {
      const machineId = await LicenseValidator.getMachineId();
      // getAppVersion() is an IPC call and therefore a Promise. Calling it
      // without await sent the Promise itself, which serialised as the string
      // "[object Object]" -- 92 of 191 installs reported that as their version,
      // and the other 99 reported the hardcoded '1.0.0' fallback because a
      // browser has no window.electron. Neither was a real version, so version
      // telemetry was 100% dead while looking populated.
      //
      // useAppVersion() awaits the IPC call, falls back to the backend's
      // /api/version for non-Electron installs, and only then yields '0.0.0' --
      // a sentinel that reads as "unknown" rather than impersonating a release.
      const appVersion = await fetchAppVersion();

      // Check if we have a cached license that's still valid
      if (state.signedLicense && !navigator.onLine) {
        const result = await LicenseValidator.verifyLicense(state.signedLicense);
        if (result.valid) {
          commit('SET_LICENSE_STATUS', 'offline');
          console.log('📜 Using cached license (offline mode)');
          return result.license;
        }
      }

      // If not authenticated, we can still get a free license
      try {
        console.log('🔄 Validating license with AGNT server...');

        const headers = state.token ? { Authorization: `Bearer ${state.token}` } : {};

        const response = await axios.post(
          `${API_CONFIG.REMOTE_URL}/license/validate`,
          {
            machineId,
            appVersion,
            currentLicenseExpiry: state.signedLicense?.license?.expiresAt || null,
          },
          {
            headers,
            withCredentials: true,
            timeout: 10000, // 10 second timeout
          }
        );

        // Verify the signature locally
        const verifyResult = await LicenseValidator.verifyLicense(response.data);

        if (verifyResult.valid) {
          commit('SET_SIGNED_LICENSE', response.data);
          console.log('✅ License validated successfully:', verifyResult.license.planType);
          return verifyResult.license;
        } else {
          console.warn('⚠️ License verification failed:', verifyResult.reason);
          commit('CLEAR_LICENSE');
          return null;
        }
      } catch (error) {
        console.error('❌ License validation error:', error.message);

        // Network error - try to use cached license if still valid
        if (state.signedLicense) {
          const result = await LicenseValidator.verifyLicense(state.signedLicense);
          if (result.valid) {
            commit('SET_LICENSE_STATUS', 'offline');
            console.log('📜 Using cached license (network error)');
            return result.license;
          }
        }

        // No valid cached license - default to free
        commit('SET_LICENSE_STATUS', 'expired');
        return null;
      }
    }, {
      staleAfter: TTL.userAuthValidateLicense,
      // Scope the 1-hour cache to the session it was fetched for. Without
      // this, the unauthenticated validateLicense that main.js fires at boot
      // parks an anonymous license in the cache, and the post-login
      // validateLicense below is silently answered from it.
      identity: (ctx) => authSubject(ctx.state.token),
    }),

    /**
     * Refresh license if needed (based on refreshBefore timestamp)
     */
    async refreshLicenseIfNeeded({ dispatch, state }) {
      // No license - need to validate
      if (!state.signedLicense) {
        return dispatch('validateLicense');
      }

      // Check if refresh is needed
      if (LicenseValidator.shouldRefresh(state.signedLicense.license)) {
        console.log('🔄 License refresh needed, validating...');
        return dispatch('validateLicense');
      }

      // License is still fresh
      return state.signedLicense.license;
    },

    /**
     * Check cached license validity on app startup
     * Called before trying to fetch from server
     */
    async checkCachedLicense({ commit, state }) {
      if (!state.signedLicense) {
        commit('SET_LICENSE_STATUS', 'unknown');
        return null;
      }

      const result = await LicenseValidator.verifyLicense(state.signedLicense);

      if (result.valid) {
        // Update plan info from cached license
        commit('SET_LICENSE_STATUS', 'valid');
        return result.license;
      } else {
        // Cached license is invalid/expired
        commit('CLEAR_LICENSE');
        return null;
      }
    },

    logout({ commit }) {
      // CLEAR_TOKEN already forces sessionState to INVALID; the explicit commit
      // here states the intent at the call site rather than relying on a side
      // effect two mutations away.
      commit('SET_SESSION_STATE', SESSION.INVALID);
      commit('CLEAR_TOKEN');
      commit('SET_USER', null);
      commit('SET_PSEUDONYM', null);
      commit('CLEAR_SUBSCRIPTION');
      commit('CLEAR_LICENSE');
      // Clear onboarding status on logout so new users see onboarding
      commit('RESET_ONBOARDING');

      // Feature stores are DELIBERATELY not cleared here any more.
      //
      // This used to name four of them (agents, workflows, tools, goals) while
      // `initializeStore` fills twelve, so the other eight kept the previous
      // user's data and their `lastFetched` timestamps — which then made the
      // NEXT user's fetch short-circuit. A list of stores maintained inside the
      // auth module was always going to fall behind the list of stores the app
      // actually loads.
      //
      // Clearing is now driven by the session ENDING rather than by this one
      // way of ending it: sessionBoot's watcher sees sessionState leave 'valid'
      // — whether from here, from a 401 caught by the axios interceptor, or
      // from a backend that rejected the token at boot — and dispatches
      // resetUserScopedData, which is derived from the module table in
      // store/state.js.
    },
};
