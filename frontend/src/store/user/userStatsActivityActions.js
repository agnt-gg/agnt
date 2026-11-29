import axios from 'axios';
import { API_CONFIG } from '@/tt.config.js';
import { isEqual } from 'lodash-es';
import { activeTimeouts, formatDate, toLocalDateString, fillMissingDates, fetchThrottleState } from './userStatsHelpers.js';

export const userStatsActivityActions = {
    async fetchStats({ commit, state, dispatch, rootState }) {
      // Check cache first - only fetch if data is older than 30 seconds
      const now = Date.now();
      const lastFetch = state.agentActivity.lastFetchTime;
      if (lastFetch && now - lastFetch < 30000) {
        return;
      }

      try {
        const token = localStorage.getItem('token');
        if (!token) {
          console.error('No authentication token found');
          return;
        }

        // Get user email for referral balance
        const userEmail = rootState.userAuth?.userEmail;

        // Add request timeout - separate controllers so remote failure doesn't kill local
        const localController = new AbortController();
        const remoteController = new AbortController();
        const localTimeoutId = setTimeout(() => {
          localController.abort();
          activeTimeouts.delete(localTimeoutId);
        }, 10000); // 10 second timeout
        const remoteTimeoutId = setTimeout(() => {
          remoteController.abort();
          activeTimeouts.delete(remoteTimeoutId);
        }, 10000);
        activeTimeouts.add(localTimeoutId);
        activeTimeouts.add(remoteTimeoutId);

        // Fetch stats and credits independently - remote failure shouldn't block local stats
        const [statsResult, creditsResult] = await Promise.allSettled([
          axios.get(`${API_CONFIG.BASE_URL}/users/user-stats`, {
            headers: { Authorization: `Bearer ${token}` },
            signal: localController.signal,
          }),
          axios.get(`${API_CONFIG.REMOTE_URL}/users/credits`, {
            headers: { Authorization: `Bearer ${token}` },
            signal: remoteController.signal,
          }),
        ]);

        clearTimeout(localTimeoutId);
        clearTimeout(remoteTimeoutId);
        activeTimeouts.delete(localTimeoutId);
        activeTimeouts.delete(remoteTimeoutId);

        // --- Process Stats (local) ---
        if (statsResult.status === 'fulfilled') {
          const newStatsData = {
            totalWorkflows: statsResult.value.data.totalWorkflows || 0,
            totalCustomTools: statsResult.value.data.totalCustomTools || 0,
            totalSecondsAutomated: statsResult.value.data.totalNodeExecutions || 0,
            totalExecutions: statsResult.value.data.totalExecutions || 0,
          };

          // --- Process Credits (remote) ---
          const newTokens = creditsResult.status === 'fulfilled' ? (creditsResult.value.data.credits || 0) : state.tokens;

          if (creditsResult.status === 'rejected' && !axios.isCancel(creditsResult.reason)) {
            console.warn('[UserStats] Failed to fetch remote credits:', creditsResult.reason?.message);
          }

          // Only commit SET_STATS if tokens or other stats changed
          if (
            newTokens !== state.tokens ||
            newStatsData.totalWorkflows !== state.totalWorkflows ||
            newStatsData.totalCustomTools !== state.totalCustomTools ||
            newStatsData.totalSecondsAutomated !== state.totalSecondsAutomated ||
            newStatsData.totalExecutions !== state.totalExecutions ||
            0 !== state.tokensPerDay
          ) {
            commit('SET_STATS', { tokens: newTokens, ...newStatsData });
          }
        } else if (!axios.isCancel(statsResult.reason)) {
          console.warn('[UserStats] Failed to fetch local stats:', statsResult.reason?.message);
        }

        // Fetch referral balance and tree separately (don't overwrite with old endpoint)
        if (userEmail) {
          dispatch('fetchReferralBalance');
          dispatch('fetchReferralTree');
        }

        // Set fixed login streak of 2 days
        commit('SET_USER_PROGRESS', {
          loginStreak: 2,
          level: state.level,
          xp: state.xp,
          tickRateTier: state.tickRateTier,
          roiPercentage: state.roiPercentage,
          missedTokensYesterday: state.missedTokensYesterday,
        });

        // Update cache timestamp even on partial failure to prevent rapid retries
        commit('SET_AGENT_ACTIVITY_META', { lastFetchTime: now });
      } catch (error) {
        if (axios.isCancel(error)) {
          console.warn('[UserStats] Request canceled for fetchStats');
        } else {
          console.error('Error fetching user stats/game state:', error);
        }
        // Set cache timestamp on failure to prevent rapid retry loops
        commit('SET_AGENT_ACTIVITY_META', { lastFetchTime: now });
        commit('SET_GAME_STATE_ERROR', error.message || 'Failed to fetch game state');
      }
    },

    async fetchAgentActivity({ commit, state }, { activityDays = 14 } = {}) {
      // Check cache first - only fetch if data is older than 60 seconds
      const now = Date.now();
      const lastFetch = state.agentActivity.lastFetchTime;
      if (lastFetch && now - lastFetch < 60000) {
        return;
      }

      commit('SET_AGENT_ACTIVITY_META', { isLoading: true });

      try {
        const token = localStorage.getItem('token');
        if (!token) throw new Error('No auth token found');

        const endDate = new Date();
        endDate.setDate(endDate.getDate() + 1);
        const startDate = new Date();
        startDate.setDate(startDate.getDate() - activityDays);

        // Request timeout scales with window: 15s floor, ~150ms per day (≈55s for 365)
        const controller = new AbortController();
        const timeoutId = setTimeout(() => {
          controller.abort();
          activeTimeouts.delete(timeoutId);
        }, Math.max(15000, activityDays * 150));
        activeTimeouts.add(timeoutId);

        const response = await axios.post(
          `${API_CONFIG.BASE_URL}/executions/activity`,
          {
            startDate: toLocalDateString(startDate),
            endDate: toLocalDateString(endDate),
          },
          {
            headers: { Authorization: `Bearer ${token}` },
            signal: controller.signal,
          }
        );

        clearTimeout(timeoutId);
        activeTimeouts.delete(timeoutId);

        const processedData = fillMissingDates(response.data, startDate, endDate);
        const newLabels = processedData.map((item) => item.date);
        const newData = processedData.map((item) => item.credits_used);

        // Only commit if data has changed
        if (!isEqual(newLabels, state.agentActivity.labels) || !isEqual(newData, state.agentActivity.data)) {
          commit('SET_AGENT_ACTIVITY_DATA', { labels: newLabels, data: newData });
        }

        commit('SET_AGENT_ACTIVITY_META', { isLoading: false, lastFetchTime: now });
      } catch (error) {
        if (axios.isCancel(error)) {
          console.warn('[UserStats] Request canceled for fetchAgentActivity');
        } else {
          console.error('Error fetching agent activity:', error);
        }
        // Don't stamp lastFetchTime on failure — that would lock out same-range retries for 60s
        commit('SET_AGENT_ACTIVITY_META', { isLoading: false });
      }
    },

    // Add action for Tokens Generated chart (with dummy data)
    async fetchTokensGeneratedActivity({ commit }, { activityDays = 14 } = {}) {
      commit('SET_TOKENS_GENERATED_ACTIVITY_META', { isLoading: true });
      try {
        // --- Dummy Data Generation ---
        const endDate = new Date();
        endDate.setDate(endDate.getDate() + 1);
        const startDate = new Date();
        startDate.setDate(startDate.getDate() - activityDays);

        const dummyData = [];
        let currentDate = new Date(startDate);
        const end = new Date(endDate);

        while (currentDate < end) {
          dummyData.push({
            date: formatDate(currentDate), // Use existing helper
            tokens_generated: Math.floor(Math.random() * 5000) + 1000, // Random value
          });
          currentDate.setDate(currentDate.getDate() + 1);
        }
        // --- End Dummy Data Generation ---

        const newLabels = dummyData.map((item) => item.date);
        const newData = dummyData.map((item) => item.tokens_generated);

        // Simulate API delay
        await new Promise((resolve) => {
          const timeoutId = setTimeout(() => {
            resolve();
            activeTimeouts.delete(timeoutId);
          }, 300);
          activeTimeouts.add(timeoutId);
        });

        commit('SET_TOKENS_GENERATED_ACTIVITY_DATA', { labels: newLabels, data: newData });
        commit('SET_TOKENS_GENERATED_ACTIVITY_META', { isLoading: false, lastFetchTime: Date.now() });
      } catch (error) {
        console.error('Error generating/fetching dummy tokens generated activity:', error);
        commit('SET_TOKENS_GENERATED_ACTIVITY_META', { isLoading: false }); // Ensure loading is set to false on error
      }
    },

    /**
     * Fetch real spend from the execution ledger (PRD-122).
     *
     * Deliberately one action issuing three parallel reads rather than three
     * actions: the summary and its breakdowns are read together on every render
     * and must describe the same window, or the parts will not sum to the whole.
     *
     * Same 60s cache / range-change policy as fetchCreditsActivity, so the two
     * halves of the credits area refresh in step.
     */
    async fetchLedger({ commit, state }, { activityDays = 14 } = {}) {
      const now = Date.now();
      const lastFetch = state.ledger.lastFetchTime;
      const timeRangeChanged = state.ledger.activityDays !== activityDays;

      if (lastFetch && now - lastFetch < 60000 && !timeRangeChanged) {
        return;
      }

      commit('SET_LEDGER_META', { isLoading: true });

      try {
        const token = localStorage.getItem('token');
        if (!token) throw new Error('No auth token found');

        const headers = { Authorization: `Bearer ${token}` };
        const window = `${activityDays}d`;

        const [summaryRes, originRes, modelRes, providerRes, settingsRes] = await Promise.all([
          axios.get(`${API_CONFIG.BASE_URL}/ledger/summary?window=${window}`, { headers }),
          axios.get(`${API_CONFIG.BASE_URL}/ledger/breakdown?groupBy=origin&window=${window}`, { headers }),
          axios.get(`${API_CONFIG.BASE_URL}/ledger/breakdown?groupBy=model&window=${window}`, { headers }),
          axios.get(`${API_CONFIG.BASE_URL}/ledger/breakdown?groupBy=provider&window=${window}`, { headers }),
          // Seat costs are optional enrichment, so a failure here must not cost
          // the user their spend figures — hence the catch rather than letting
          // it reject the whole Promise.all.
          axios.get(`${API_CONFIG.BASE_URL}/users/settings`, { headers }).catch(() => null),
        ]);

        commit('SET_LEDGER_DATA', {
          summary: summaryRes.data || null,
          byOrigin: originRes.data?.rows || [],
          byModel: modelRes.data?.rows || [],
          byProvider: providerRes.data?.rows || [],
          activityDays,
        });
        commit('SET_SUBSCRIPTION_COSTS', settingsRes?.data?.subscriptionCosts || {});
        commit('SET_LEDGER_META', { isLoading: false, lastFetchTime: now });
      } catch (error) {
        console.error('[UserStats] Error fetching ledger:', error);
        // Back the cache off rather than stamping a full success, so a transient
        // failure retries in 15s instead of locking the panel out for a minute.
        commit('SET_LEDGER_META', { isLoading: false, lastFetchTime: now - 45000 });
      }
    },

    /**
     * Persist what the user's subscription seats cost per month.
     *
     * Merged into existing settings rather than replacing them, and committed
     * locally on success so the panel updates without a refetch.
     */
    async saveSubscriptionCosts({ commit }, costs) {
      const token = localStorage.getItem('token');
      if (!token) throw new Error('No auth token found');
      await axios.put(
        `${API_CONFIG.BASE_URL}/users/settings`,
        { subscriptionCosts: costs || {} },
        { headers: { Authorization: `Bearer ${token}` } }
      );
      commit('SET_SUBSCRIPTION_COSTS', costs || {});
    },

    async fetchCreditsActivity({ commit, state }, { activityDays = 14, isCumulativeView = true } = {}) {
      // Check cache first - only fetch if data is older than 60 seconds OR if time range changed
      const now = Date.now();
      const lastFetch = state.creditsActivity.lastFetchTime;
      const timeRangeChanged = state.creditsActivity.activityDays !== activityDays;

      if (lastFetch && now - lastFetch < 60000 && !timeRangeChanged) {
        return;
      }

      commit('SET_CREDITS_ACTIVITY_META', { isLoading: true });

      try {
        const token = localStorage.getItem('token');
        if (!token) throw new Error('No auth token found');

        const endDate = new Date();
        endDate.setDate(endDate.getDate() + 1);
        const startDate = new Date();
        startDate.setDate(startDate.getDate() - activityDays);

        // Request timeout scales with window: 15s floor, ~150ms per day (≈55s for 365)
        const controller = new AbortController();
        const timeoutId = setTimeout(() => {
          controller.abort();
          activeTimeouts.delete(timeoutId);
        }, Math.max(15000, activityDays * 150));
        activeTimeouts.add(timeoutId);

        const response = await axios.post(
          `${API_CONFIG.BASE_URL}/executions/activity`,
          {
            startDate: toLocalDateString(startDate),
            endDate: toLocalDateString(endDate),
          },
          {
            headers: { Authorization: `Bearer ${token}` },
            signal: controller.signal,
          }
        );

        clearTimeout(timeoutId);
        activeTimeouts.delete(timeoutId);

        // Store raw data for view switching
        const rawData = fillMissingDates(response.data, startDate, endDate);

        // Process for cumulative view
        let cumulativeCredits = 0;
        const processedData = rawData.map((item) => {
          if (isCumulativeView) {
            cumulativeCredits += item.credits_used;
            return { ...item, credits_used: cumulativeCredits };
          }
          return item;
        });

        const newLabels = processedData.map((item) => item.date);
        const newData = processedData.map((item) => item.credits_used);

        // Only commit if data has changed or time range changed
        if (!isEqual(newLabels, state.creditsActivity.labels) || !isEqual(newData, state.creditsActivity.data) || timeRangeChanged) {
          commit('SET_CREDITS_ACTIVITY_DATA', {
            labels: newLabels,
            data: newData,
            rawData: rawData,
            activityDays: activityDays,
          });
        }

        commit('SET_CREDITS_ACTIVITY_META', { isLoading: false, lastFetchTime: now });
      } catch (error) {
        if (axios.isCancel(error)) {
          console.warn('[UserStats] Request canceled for fetchCreditsActivity');
        } else {
          console.error('Error fetching credits activity:', error);
        }
        // Failure backoff: stamp a partial cache time so the next automatic
        // retry is allowed after 15s instead of immediately. An instant-retry
        // loop against a slow/timing-out backend query pegs the disk; a
        // user-driven range change still bypasses this via timeRangeChanged.
        commit('SET_CREDITS_ACTIVITY_META', { isLoading: false, lastFetchTime: now - 45000 });
      }
    },

    // Fetches the 90-day cumulative credits total for the AGNT score.
    // Writes only to state.secondsAutomated90Day — never touches creditsActivity,
    // so the dashboard chart's range selection is not affected.
    async fetchSecondsAutomated90Day({ commit }) {
      // Cache gate: this used to re-run a 90-day aggregate on every dashboard
      // mount with no throttle at all. 60s cache, matching fetchCreditsActivity.
      // Stamped up-front so concurrent calls dedupe; rolled back to a 15s
      // backoff in the catch below if the request fails.
      const now = Date.now();
      if (now - fetchThrottleState.secondsAutomated90DayLastFetch < 60000) {
        return;
      }
      fetchThrottleState.secondsAutomated90DayLastFetch = now;
      try {
        const token = localStorage.getItem('token');
        if (!token) throw new Error('No auth token found');

        const activityDays = 90;
        const endDate = new Date();
        endDate.setDate(endDate.getDate() + 1);
        const startDate = new Date();
        startDate.setDate(startDate.getDate() - activityDays);

        const controller = new AbortController();
        const timeoutId = setTimeout(() => {
          controller.abort();
          activeTimeouts.delete(timeoutId);
        }, Math.max(15000, activityDays * 150));
        activeTimeouts.add(timeoutId);

        const response = await axios.post(
          `${API_CONFIG.BASE_URL}/executions/activity`,
          {
            startDate: toLocalDateString(startDate),
            endDate: toLocalDateString(endDate),
          },
          {
            headers: { Authorization: `Bearer ${token}` },
            signal: controller.signal,
          }
        );

        clearTimeout(timeoutId);
        activeTimeouts.delete(timeoutId);

        const total = (response.data || []).reduce((sum, row) => sum + (row.credits_used || 0), 0);
        commit('SET_SECONDS_AUTOMATED_90_DAY', total);
      } catch (error) {
        if (axios.isCancel(error)) {
          console.warn('[UserStats] Request canceled for fetchSecondsAutomated90Day');        } else {
          console.error('Error fetching 90-day seconds automated:', error);
        }
        // Failure backoff: allow a retry after 15s instead of holding the full
        // 60s cache window — but never instantly (retry storms peg the disk).
        fetchThrottleState.secondsAutomated90DayLastFetch = Date.now() - 45000;
      }
    },

    // Fetches the current activity streak. Takes NO range argument by design:
    // the streak is a property of the user's whole history, not of whatever
    // window the chart happens to be showing, so nothing about the chart's
    // range selection may reach this call.
    async fetchActivityStreak({ commit }) {
      const now = Date.now();
      if (now - fetchThrottleState.activityStreakLastFetch < 60000) {
        return;
      }
      fetchThrottleState.activityStreakLastFetch = now;
      commit('SET_ACTIVITY_STREAK', { isLoading: true });
      try {
        const token = localStorage.getItem('token');
        if (!token) throw new Error('No auth token found');

        const controller = new AbortController();
        const timeoutId = setTimeout(() => {
          controller.abort();
          activeTimeouts.delete(timeoutId);
        }, 15000);
        activeTimeouts.add(timeoutId);

        const response = await axios.get(`${API_CONFIG.BASE_URL}/executions/streak`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        });

        clearTimeout(timeoutId);
        activeTimeouts.delete(timeoutId);

        commit('SET_ACTIVITY_STREAK', {
          days: response.data?.streak || 0,
          lastActiveDate: response.data?.lastActiveDate || null,
          isLoading: false,
        });
      } catch (error) {
        if (axios.isCancel(error)) {
          console.warn('[UserStats] Request canceled for fetchActivityStreak');
        } else {
          console.error('Error fetching activity streak:', error);
        }
        // Leave the last known streak on screen rather than flashing it to 0 on
        // a transient failure. 15s retry backoff, never an instant retry.
        commit('SET_ACTIVITY_STREAK', { isLoading: false });
        fetchThrottleState.activityStreakLastFetch = Date.now() - 45000;
      }
    },

    // --- New Action for Gameplay ---
    async fetchGameState({ commit, state }) {
      commit('SET_GAME_STATE_LOADING', true);
      try {
        const token = localStorage.getItem('token');
        if (!token) throw new Error('No auth token found');

        const response = await axios.get(`${API_CONFIG.BASE_URL}/gameplay/state`, { headers: { Authorization: `Bearer ${token}` } });

        const newGameState = response.data;
        const currentRelevantGameState = {
          currentPhase: state.gameState.currentPhase,
          unlockedFeatures: state.gameState.unlockedFeatures,
          worldState: state.gameState.worldState,
        };

        if (!isEqual(newGameState, currentRelevantGameState)) {
          commit('SET_GAME_STATE', newGameState);
        } else {
          commit('SET_GAME_STATE_LOADING', false);
          commit('SET_GAME_STATE_ERROR', null);
          state.gameState.lastFetchTime = Date.now();
        }
      } catch (error) {
        console.error('Error fetching game state:', error);
        commit('SET_GAME_STATE_ERROR', error.message || 'Failed to fetch game state');
      }
    },

    async fetchTokenActivity({ commit }) {
      commit('SET_TOKEN_ACTIVITY_LOADING', true);
      try {
        const token = localStorage.getItem('token');
        if (!token) throw new Error('No auth token found');

        // Generate more varied dummy data
        const days = 14;
        const labels = [];
        const earned = [];
        const spent = [];

        const today = new Date();

        // Create base patterns for more realistic data
        const weekdayBonus = (day) => (day % 7 < 5 ? 1.3 : 0.7); // Higher on weekdays
        const randomSpike = () => {
          const chance = Math.random();
          if (chance < 0.1) return 2; // 10% chance of big gain
          if (chance < 0.2) return 0.5; // 10% chance of significant loss
          if (chance < 0.4) return 0.8; // 20% chance of small loss
          return 1; // 60% chance of normal
        };
        const trendFactor = (i) => 1 + (i / days) * 0.3; // Slight upward trend (reduced from 0.5)

        let lastEarned = 2500; // Starting point
        let lastSpent = 1500;
        const volatility = 0.2; // 20% max change day to day

        for (let i = days; i >= 0; i--) {
          const date = new Date(today);
          date.setDate(date.getDate() - i);
          labels.push(formatDate(date));

          // Use previous day's values to create smoother transitions
          const maxChange = lastEarned * volatility;
          const baseEarned = lastEarned + (Math.random() * maxChange * 2 - maxChange);
          const baseSpent = lastSpent + (Math.random() * (maxChange * 0.8) * 2 - maxChange * 0.8);

          // Apply modifiers for more interesting patterns
          const dayMultiplier = weekdayBonus(i) * randomSpike() * trendFactor(i);

          const earnedValue = Math.floor(baseEarned * dayMultiplier);
          const spentValue = Math.abs(Math.floor(baseSpent * (dayMultiplier * 0.9))); // Ensure spent is positive

          earned.push(earnedValue);
          spent.push(spentValue);

          // Update last values for next iteration
          lastEarned = earnedValue;
          lastSpent = spentValue;
        }

        // Calculate ROI for the period
        const totalEarned = earned.reduce((a, b) => a + b, 0);
        const totalSpent = spent.reduce((a, b) => a + b, 0);
        const roi = (((totalEarned - totalSpent) / totalSpent) * 100).toFixed(1);

        // Update ROI in state
        commit('SET_USER_PROGRESS', {
          roiPercentage: parseFloat(roi),
        });

        // Simulate API delay
        await new Promise((resolve) => {
          const timeoutId = setTimeout(() => {
            resolve();
            activeTimeouts.delete(timeoutId);
          }, 300);
          activeTimeouts.add(timeoutId);
        });
        commit('SET_TOKEN_ACTIVITY', { labels, earned, spent });
      } catch (error) {
        console.error('Error fetching token activity:', error);
      } finally {
        commit('SET_TOKEN_ACTIVITY_LOADING', false);
      }
    },

};
