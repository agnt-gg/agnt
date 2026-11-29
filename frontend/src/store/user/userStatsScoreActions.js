import axios from 'axios';
import { API_CONFIG } from '@/tt.config.js';
import { syncActivation } from './activationSync.js';
import { activeTimeouts, calculateLevelFromScore } from './userStatsHelpers.js';

export const userStatsScoreActions = {
    async fetchLeaderboard({ commit }, period = 'Daily') {
      commit('SET_LEADERBOARD_LOADING', true);
      try {
        const token = localStorage.getItem('token');
        if (!token) throw new Error('No auth token found');

        // Generate consistent dummy leaderboard data
        const dummyData = [
          { id: 1, name: 'Agent Alpha', score: 9500 },
          { id: 2, name: 'Agent Beta', score: 8200 },
          { id: 3, name: 'Agent Gamma', score: 7800 },
          { id: 4, name: 'Agent Delta', score: 6500 },
          { id: 5, name: 'Agent Epsilon', score: 5900 },
        ];

        // Simulate API delay
        await new Promise((resolve) => {
          const timeoutId = setTimeout(() => {
            resolve();
            activeTimeouts.delete(timeoutId);
          }, 300);
          activeTimeouts.add(timeoutId);
        });
        commit('SET_LEADERBOARD', dummyData);
      } catch (error) {
        console.error('Error fetching leaderboard:', error);
      } finally {
        commit('SET_LEADERBOARD_LOADING', false);
      }
    },

    async purchaseBoost({ commit, dispatch }, boost) {
      try {
        const token = localStorage.getItem('token');
        if (!token) throw new Error('No auth token found');

        // Simulate API call
        await new Promise((resolve) => {
          const timeoutId = setTimeout(() => {
            resolve();
            activeTimeouts.delete(timeoutId);
          }, 500);
          activeTimeouts.add(timeoutId);
        });

        // Refresh stats after purchase
        await dispatch('fetchStats');
        return true;
      } catch (error) {
        console.error('Error purchasing boost:', error);
        return false;
      }
    },

    /** Paid friends, credits, milestones and partner status. Null on failure; the last good value is kept. */
    async fetchReferralMilestones({ commit, rootState }) {
      const token = rootState.userAuth?.token || localStorage.getItem('token');
      if (!token) return null;
      try {
        const response = await axios.get(`${API_CONFIG.REMOTE_URL}/referrals/milestones`, {
          headers: { Authorization: `Bearer ${token}` },
          timeout: 10000,
        });
        if (!response.data?.success) return null;
        commit('SET_REFERRAL_MILESTONES', response.data);
        return response.data;
      } catch (error) {
        console.warn('[referrals] milestones unavailable:', error?.message);
        return null;
      }
    },

    async fetchReferralBalance({ commit, rootState }) {
      try {
        const token = localStorage.getItem('token');
        if (!token) throw new Error('No auth token found');

        // Get email from the correct location in userAuth state
        const userEmail = rootState.userAuth?.userEmail;
        console.log('🔍 fetchReferralBalance - userEmail:', userEmail);
        if (!userEmail) {
          console.warn('User email not found, skipping referral balance fetch');
          return;
        }

        console.log('🔍 Fetching network score from:', `${API_CONFIG.REMOTE_URL}/referrals/network-score/${encodeURIComponent(userEmail)}`);
        const response = await axios.get(`${API_CONFIG.REMOTE_URL}/referrals/network-score/${encodeURIComponent(userEmail)}`, {
          headers: { Authorization: `Bearer ${token}` },
        });

        console.log('🔍 Network score response:', response.data);

        // Use totalScore (personal + network) as the referral balance
        const totalScore = response.data.totalScore || 0;
        const personalBalance = response.data.personalBalance || 0;
        const networkScore = response.data.networkScore || 0;

        console.log('🔍 Score breakdown:', {
          personal: personalBalance,
          network: networkScore,
          total: totalScore,
        });

        commit('SET_REFERRAL_BALANCE', totalScore);
        commit('SET_REFERRAL_BREAKDOWN', {
          personalBalance,
          networkScore,
          totalScore,
          networkBreakdown: response.data.networkBreakdown || [],
        });
        console.log('✅ Referral balance and breakdown committed to state');
      } catch (error) {
        console.error('❌ Error fetching referral balance:', error);
        console.log('Setting referral balance to 0 due to error');
        commit('SET_REFERRAL_BALANCE', 0);
        commit('SET_REFERRAL_BREAKDOWN', {
          personalBalance: 0,
          networkScore: 0,
          totalScore: 0,
          networkBreakdown: [],
        });
      }
    },

    async fetchReferralTree({ commit, state, rootState }) {
      // Check cache - only fetch if older than 5 minutes
      const now = Date.now();
      const lastFetch = state.referralTree.lastFetchTime;
      if (lastFetch && now - lastFetch < 300000) {
        return;
      }

      commit('SET_REFERRAL_TREE_LOADING', true);

      try {
        const token = localStorage.getItem('token');
        if (!token) throw new Error('No auth token found');

        // Get email from the correct location in userAuth state
        const userEmail = rootState.userAuth?.userEmail;
        if (!userEmail) {
          console.warn('User email not found, skipping referral tree fetch');
          commit('SET_REFERRAL_TREE_LOADING', false);
          return;
        }

        console.log('Fetching referral tree for:', userEmail);
        const response = await axios.get(`${API_CONFIG.REMOTE_URL}/referrals/tree/${encodeURIComponent(userEmail)}`, {
          headers: { Authorization: `Bearer ${token}` },
        });

        console.log('Referral tree response:', response.data);

        commit('SET_REFERRAL_TREE', {
          tree: response.data.tree || [],
          stats: response.data.stats || {
            total: 0,
            active: 0,
            inactive: 0,
            level1: 0,
            level2: 0,
            level3: 0,
          },
        });
      } catch (error) {
        console.error('Error fetching referral tree:', error);
        commit('SET_REFERRAL_TREE_LOADING', false);
      }
    },

    // Calculate AGNT Score ONCE after all data is loaded
    async calculateAndStoreAgntScore({ commit, state, rootGetters, dispatch }) {
      // Prevent duplicate calculations
      if (state._isCalculatingScore) {
        console.log('⏭️ SKIPPING - Score calculation already in progress');
        return;
      }

      commit('SET_CALCULATING_SCORE_FLAG', true);
      console.log('🔍 CALCULATING AGNT SCORE - ONCE');

      // Ensure we have health check data before calculating
      if (rootGetters['appAuth/needsHealthCheck']) {
        console.log('🔍 Running health check before score calculation...');
        try {
          await dispatch('appAuth/checkConnectionHealthStream', null, { root: true });
        } catch (error) {
          console.warn('Health check stream failed, falling back to regular check:', error);
          await dispatch('appAuth/checkConnectionHealth', null, { root: true });
        }
      }

      // Get data from other stores
      const allGoals = rootGetters['goals/allGoals'] || [];
      const completedGoals = allGoals.filter((g) => g.status === 'completed' || g.status === 'validated');
      const activeGoals = rootGetters['goals/activeGoals'] || [];

      const allAgents = rootGetters['agents/allAgents'] || [];
      const activeAgents = allAgents.filter((a) => a.status === 'ACTIVE');

      const allWorkflows = rootGetters['workflows/allWorkflows'] || [];
      const activeWorkflows = rootGetters['workflows/activeWorkflows'] || [];
      const completedWorkflows = allWorkflows.filter((w) => w.status === 'completed' || w.status === 'stopped');
      const failedWorkflows = allWorkflows.filter((w) => w.status === 'error' || w.status === 'insufficient-credits');

      const allTools = rootGetters['tools/allTools'] || [];

      const executions = rootGetters['executionHistory/getExecutions'] || [];
      const completedExecutions = executions.filter((e) => e.status === 'completed');

      // Get all available integrations and connected apps
      const allProviders = rootGetters['appAuth/allProviders'] || [];
      const connectedApps = rootGetters['appAuth/connectedApps'] || [];

      // For infrastructure score: count all connected apps
      const integrations = connectedApps;

      // For efficiency score: connected apps / all available apps
      const totalAvailableApps = allProviders.length;
      const connectedAppsCount = connectedApps.length;

      console.log('🔍 INTEGRATIONS DEBUG:', {
        totalAvailableApps,
        connectedAppsCount,
        integrationHealthRate: totalAvailableApps > 0 ? Math.round((connectedAppsCount / totalAvailableApps) * 100) : 0,
      });

      // Read the 90-day cumulative total from its dedicated slot.
      // This is populated by fetchSecondsAutomated90Day and is independent of
      // whatever date range the dashboard chart happens to be showing.
      const totalSecondsAutomated = state.secondsAutomated90Day;

      console.log('🔍 SECONDS AUTOMATED DEBUG:', {
        totalSecondsAutomated,
        calculatedScore: (totalSecondsAutomated / 1000) * 100,
        source: 'state.secondsAutomated90Day (dedicated 90-day fetch)',
      });

      // --- PRODUCTIVITY SCORE ---
      // ONLY use REAL data - NO random tokenActivity data!
      const secondsScore = (totalSecondsAutomated / 1000) * 100;
      const goalsScore = completedGoals.length * 50;
      const successRate = executions.length > 0 ? (completedExecutions.length / executions.length) * 100 : 0;
      const successScore = successRate * 20;

      // DO NOT include ROI from random tokenActivity data - it's not real!
      // const roiScore = 0; // Removed until we have real token earning/spending data

      const productivityScore = secondsScore + goalsScore + successScore;

      // --- ENGAGEMENT SCORE ---
      const activeGoalsScore = activeGoals.length * 100;
      const activeAgentsScore = activeAgents.length * 100;
      const activeWorkflowsScore = activeWorkflows.length * 50;
      const streakScore = state.loginStreak * 100;

      const now = new Date();
      const twentyFourHoursAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      const dailyRuns = executions.filter((exec) => {
        if (!exec.startTime) return false;
        const startTime = new Date(exec.startTime);
        return startTime >= twentyFourHoursAgo;
      }).length;
      const dailyRunsScore = dailyRuns * 50;
      const engagementScore = activeGoalsScore + activeAgentsScore + activeWorkflowsScore + streakScore + dailyRunsScore;

      // --- INFRASTRUCTURE SCORE ---
      const workflowsScore = state.totalWorkflows * 50;
      const toolsScore = state.totalCustomTools * 20;
      const integrationsScore = integrations.length * 25;
      const toolInventoryScore = allTools.length * 10;
      const infrastructureScore = workflowsScore + toolsScore + integrationsScore + toolInventoryScore;

      // --- EFFICIENCY SCORE ---
      // Reward both quality AND quantity of workflow executions
      const workflowSuccessRate =
        allWorkflows.length > 0 ? (completedWorkflows.length / (completedWorkflows.length + failedWorkflows.length || 1)) * 100 : 0;
      // Base score from success rate, then multiply by number of successful workflows
      const workflowEfficiencyScore = (workflowSuccessRate / 100) * completedWorkflows.length * 50;

      // Integration health = connected apps / all available apps
      const integrationHealthRate = totalAvailableApps > 0 ? (connectedAppsCount / totalAvailableApps) * 100 : 0;
      const integrationHealthScore = integrationHealthRate * 30; // Rewards connecting more integrations

      const completedExecs = executions.filter((exec) => exec.startTime && exec.endTime);
      let latencyScore = 500; // Base score for having executions
      if (completedExecs.length > 0) {
        const avgLatency =
          completedExecs.reduce((sum, exec) => {
            const duration = new Date(exec.endTime) - new Date(exec.startTime);
            return sum + duration;
          }, 0) /
          completedExecs.length /
          1000;

        if (avgLatency <= 5) latencyScore = 2000; // Excellent latency
        else if (avgLatency <= 15) latencyScore = 1500; // Good latency
        else if (avgLatency <= 30) latencyScore = 1000; // Acceptable latency
        else latencyScore = 500; // Slower but still working
      }

      // Calculate base efficiency score
      const baseEfficiency = workflowEfficiencyScore + integrationHealthScore + latencyScore;
      // Don't penalize for workflows not running - they're task-based, not always-on services
      const efficiencyScore = baseEfficiency;

      // --- NETWORK SCORE (20x multiplier for referrals!) ---
      // Count network score based on referral balance (includes onboarding bonus)
      const networkScore = (state.referralBalance || 0) * 20;

      // --- SCALE SCORE ---
      // Total executions × 0.5 - Use stored value from API, not limited array
      const totalExecutionsScore = state.totalExecutions * 0.5;

      // Total node executions × 0.01 (since this can be a very large number)
      const totalNodeExecutions = state.totalSecondsAutomated || 0; // Using totalSecondsAutomated which stores totalNodeExecutions
      const nodeExecutionsScore = totalNodeExecutions * 0.01;

      // Node success rate × 10
      // Since we don't have failed node data from API, assume 100% success rate
      // This prevents negative scores when node executions are low
      const nodeSuccessRate = totalNodeExecutions > 0 ? 100 : 0;
      const nodeSuccessRateScore = nodeSuccessRate * 10;

      // Total agents × 50
      const totalAgentsScore = allAgents.length * 50;

      const scaleScore = totalExecutionsScore + nodeExecutionsScore + nodeSuccessRateScore + totalAgentsScore;

      // --- CALCULATE TOTAL ---
      const totalScore = Math.round(productivityScore + engagementScore + infrastructureScore + efficiencyScore + networkScore + scaleScore);

      const breakdown = {
        productivity: Math.round(productivityScore),
        engagement: Math.round(engagementScore),
        infrastructure: Math.round(infrastructureScore),
        efficiency: Math.round(efficiencyScore),
        network: Math.round(networkScore),
        scale: Math.round(scaleScore),
      };

      // Create detailed breakdown showing ALL point sources
      const details = {
        productivity: {
          secondsAutomated: Math.round(secondsScore),
          completedGoals: Math.round(goalsScore),
          executionSuccessRate: Math.round(successScore),
        },
        engagement: {
          activeGoals: Math.round(activeGoalsScore),
          activeAgents: Math.round(activeAgentsScore),
          activeWorkflows: Math.round(activeWorkflowsScore),
          loginStreak: Math.round(streakScore),
          dailyRuns: Math.round(dailyRunsScore),
        },
        infrastructure: {
          totalWorkflows: Math.round(workflowsScore),
          customTools: Math.round(toolsScore),
          integrations: Math.round(integrationsScore),
          toolInventory: Math.round(toolInventoryScore),
        },
        efficiency: {
          workflowSuccessRate: Math.round(workflowEfficiencyScore),
          integrationHealth: Math.round(integrationHealthScore),
          executionLatency: Math.round(latencyScore),
        },
        network: {
          referralBalance: Math.round(networkScore),
        },
        scale: {
          totalExecutions: Math.round(totalExecutionsScore),
          totalNodeExecutions: Math.round(nodeExecutionsScore),
          nodeSuccessRate: Math.round(nodeSuccessRateScore),
          totalAgents: Math.round(totalAgentsScore),
        },
      };

      console.log('📊 FINAL SCORE:', totalScore, breakdown);
      console.log('📊 DETAILED BREAKDOWN:', details);

      // Calculate level and XP from score
      const levelData = calculateLevelFromScore(totalScore);

      console.log('📊 LEVEL DATA:', {
        level: levelData.level,
        currentXP: levelData.currentXP,
        xpNeeded: levelData.xpNeeded,
        totalXP: levelData.totalXP,
        progress: `${levelData.currentXP}/${levelData.xpNeeded} (${Math.round((levelData.currentXP / levelData.xpNeeded) * 100)}%)`,
      });

      // Commit to state
      commit('SET_AGNT_SCORE', {
        total: totalScore,
        formatted: totalScore.toLocaleString('en-US', {
          minimumFractionDigits: 0,
          maximumFractionDigits: 0,
        }),
        breakdown,
        details,
      });

      // Update level and XP based on score
      commit('SET_USER_PROGRESS', {
        level: levelData.level,
        xp: levelData.totalXP, // Store total XP (AGNT score)
        tickRateTier: state.tickRateTier,
        loginStreak: state.loginStreak,
        roiPercentage: state.roiPercentage,
        missedTokensYesterday: state.missedTokensYesterday,
      });

      // Reset flag
      commit('SET_CALCULATING_SCORE_FLAG', false);

      // Sync stats to remote after calculation
      dispatch('syncStatsToRemote');
    },

    async syncStatsToRemote({ state, rootGetters }) {
      try {
        const token = localStorage.getItem('token');
        if (!token) {
          console.log('No token found, skipping stats sync');
          return;
        }

        // The backend derives milestones from persisted successful executions, not these cumulative counters.
        await syncActivation({ axios, baseUrl: API_CONFIG.BASE_URL, token, storage: localStorage, navigator: globalThis.navigator });

        // Get all the data we need to sync
        const allGoals = rootGetters['goals/allGoals'] || [];
        const completedGoals = allGoals.filter((g) => g.status === 'completed' || g.status === 'validated');
        const activeGoals = rootGetters['goals/activeGoals'] || [];

        const allAgents = rootGetters['agents/allAgents'] || [];
        const activeAgents = allAgents.filter((a) => a.status === 'ACTIVE');

        const allWorkflows = rootGetters['workflows/allWorkflows'] || [];
        const activeWorkflows = rootGetters['workflows/activeWorkflows'] || [];
        const completedWorkflows = allWorkflows.filter((w) => w.status === 'completed' || w.status === 'stopped');
        const failedWorkflows = allWorkflows.filter((w) => w.status === 'error' || w.status === 'insufficient-credits');

        const allTools = rootGetters['tools/allTools'] || [];
        const connectedApps = rootGetters['appAuth/connectedApps'] || [];
        const allProviders = rootGetters['appAuth/allProviders'] || [];

        const executions = rootGetters['executionHistory/getExecutions'] || [];
        const completedExecutions = executions.filter((e) => e.status === 'completed');

        // Calculate rates
        const executionSuccessRate = executions.length > 0 ? (completedExecutions.length / executions.length) * 100 : 0;
        const workflowSuccessRate =
          allWorkflows.length > 0 ? (completedWorkflows.length / (completedWorkflows.length + failedWorkflows.length || 1)) * 100 : 0;
        const integrationHealthRate = allProviders.length > 0 ? (connectedApps.length / allProviders.length) * 100 : 0;

        // Calculate average latency
        const completedExecs = executions.filter((exec) => exec.startTime && exec.endTime);
        let avgExecutionLatency = 0;
        if (completedExecs.length > 0) {
          avgExecutionLatency =
            completedExecs.reduce((sum, exec) => {
              const duration = new Date(exec.endTime) - new Date(exec.startTime);
              return sum + duration;
            }, 0) /
            completedExecs.length /
            1000;
        }

        // Calculate daily runs
        const now = new Date();
        const twentyFourHoursAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
        const dailyRuns = executions.filter((exec) => {
          if (!exec.startTime) return false;
          const startTime = new Date(exec.startTime);
          return startTime >= twentyFourHoursAgo;
        }).length;

        // Node success rate
        const totalNodeExecutions = state.totalSecondsAutomated || 0;
        const nodeSuccessRate = totalNodeExecutions > 0 ? 100 : 0;

        // Prepare stats payload
        const statsPayload = {
          agntScore: state.agntScore.total,
          level: state.level,
          loginStreak: state.loginStreak,
          totalWorkflows: state.totalWorkflows,
          totalCustomTools: state.totalCustomTools,
          totalIntegrations: connectedApps.length,
          totalToolInventory: allTools.length,
          totalSecondsAutomated: state.totalSecondsAutomated,
          completedGoals: completedGoals.length,
          executionSuccessRate: Math.round(executionSuccessRate * 100) / 100,
          activeGoals: activeGoals.length,
          activeAgents: activeAgents.length,
          activeWorkflows: activeWorkflows.length,
          dailyRuns: dailyRuns,
          workflowSuccessRate: Math.round(workflowSuccessRate * 100) / 100,
          integrationHealthRate: Math.round(integrationHealthRate * 100) / 100,
          avgExecutionLatency: Math.round(avgExecutionLatency * 100) / 100,
          totalExecutions: state.totalExecutions,
          totalNodeExecutions: totalNodeExecutions,
          nodeSuccessRate: Math.round(nodeSuccessRate * 100) / 100,
          totalAgents: allAgents.length,
        };

        console.log('📤 Syncing stats to remote:', statsPayload);

        // Send to remote API
        await axios.post(`${API_CONFIG.REMOTE_URL}/users/stats/sync`, statsPayload, {
          headers: { Authorization: `Bearer ${token}` },
        });

        console.log('✅ Stats synced to remote successfully');
      } catch (error) {
        console.error('❌ Error syncing stats to remote:', error);
        // Don't throw - sync failures shouldn't break the app
      }
    },
};
