import { clearAllTimeouts } from './userStatsHelpers.js';
import { userStatsActivityActions } from './userStatsActivityActions.js';
import { userStatsScoreActions } from './userStatsScoreActions.js';

export default {
  namespaced: true,
  state: {
    tokens: 0,
    tokensPerDay: 0,
    totalWorkflows: 0,
    totalCustomTools: 0,
    totalSecondsAutomated: 0, // Add lifetime total seconds
    totalExecutions: 0, // Add total executions from API
    // 90-day cumulative credits total, used by AGNT score. Lives in its own slot
    // so it never collides with the user's chart range selection in creditsActivity.
    secondsAutomated90Day: 0,
    gameProgress: 2, // Initialize with 2% progress
    agentActivity: {
      labels: [],
      data: [],
      lastFetchTime: null,
      isLoading: false,
    },
    // Add state for Tokens Generated chart
    tokensGeneratedActivity: {
      labels: [],
      data: [],
      lastFetchTime: null,
      isLoading: false,
    },
    // --- Credits Activity State ---
    creditsActivity: {
      labels: [],
      data: [],
      rawData: [], // Store raw data for view switching
      lastFetchTime: null,
      isLoading: false,
      activityDays: 14, // Track the current time range
    },
    // --- Activity Streak ---
    // Server-computed over ALL history and stored in its own slot, on purpose.
    // It used to be derived on the client from creditsActivity.rawData, which
    // only ever holds the chart's selected range — so the streak could never
    // exceed that range no matter how long it really was.
    activityStreak: {
      days: 0,
      lastActiveDate: null,
      isLoading: false,
    },
    // --- Execution Ledger (PRD-122) ---
    // Real spend, sourced from llm_calls, which is the only place that knows
    // what a run actually cost across every execution path.
    ledger: {
      summary: null,
      byOrigin: [],
      byModel: [],
      // Per-provider seat usage, so the leverage figure only counts seats the
      // user actually used in this window rather than every seat they own.
      byProvider: [],
      // { providerKey: monthlyUsd }. Optional, user-supplied, {} until told.
      subscriptionCosts: {},
      isLoading: false,
      lastFetchTime: null,
      activityDays: 14,
    },
    // --- New State for Gameplay ---
    gameState: {
      currentPhase: null,
      unlockedFeatures: [],
      worldState: {},
      isLoading: false,
      error: null,
      lastFetchTime: null,
    },
    // --- New State ---
    tokenActivity: {
      labels: [],
      earned: [],
      spent: [],
      isLoading: false,
    },
    leaderboard: {
      data: [],
      isLoading: false,
    },
    loginStreak: 0,
    level: 1, // Will be calculated from AGNT score
    xp: 0, // Will be calculated from AGNT score
    tickRateTier: 'Basic',
    roiPercentage: 0,
    missedTokensYesterday: 0,
    // Referral data
    referralMilestones: null, // /referrals/milestones: paid friends, credits, milestones, partner
    referralBalance: 0, // Total score
    referralBreakdown: {
      personalBalance: 0, // Direct earnings
      networkScore: 0, // Network contribution
      totalScore: 0, // Total
    },
    referralTree: {
      tree: [],
      stats: {
        total: 0,
        active: 0,
        inactive: 0,
        level1: 0,
        level2: 0,
        level3: 0,
      },
      isLoading: false,
      lastFetchTime: null,
    },
    // --- AGNT Score - Calculated once and stored ---
    agntScore: {
      total: 0,
      formatted: '0',
      breakdown: {
        productivity: 0,
        engagement: 0,
        infrastructure: 0,
        efficiency: 0,
        network: 0,
        scale: 0,
      },
      // Detailed breakdown showing ALL point sources
      details: {
        productivity: {
          secondsAutomated: 0,
          completedGoals: 0,
          executionSuccessRate: 0,
        },
        engagement: {
          activeGoals: 0,
          activeAgents: 0,
          activeWorkflows: 0,
          loginStreak: 0,
          dailyRuns: 0,
        },
        infrastructure: {
          totalWorkflows: 0,
          customTools: 0,
          integrations: 0,
          toolInventory: 0,
        },
        efficiency: {
          workflowSuccessRate: 0,
          integrationHealth: 0,
          executionLatency: 0,
        },
        network: {
          referralBalance: 0,
        },
        scale: {
          totalExecutions: 0,
          totalNodeExecutions: 0,
          nodeSuccessRate: 0,
          totalAgents: 0,
        },
      },
    },
    _isCalculatingScore: false, // Flag to prevent duplicate calculations
    // --- End New State ---
  },
  mutations: {
    SET_STATS(state, { tokens, totalWorkflows, totalCustomTools, totalSecondsAutomated, totalExecutions /*, tokensPerDay */ }) {
      state.tokens = tokens;
      state.totalWorkflows = totalWorkflows;
      state.totalCustomTools = totalCustomTools;
      state.totalSecondsAutomated = totalSecondsAutomated || 0;
      state.totalExecutions = totalExecutions || 0;
      state.tokensPerDay = 0;
    },
    SET_AGENT_ACTIVITY_DATA(state, { labels, data }) {
      state.agentActivity.labels = labels;
      state.agentActivity.data = data;
    },
    SET_AGENT_ACTIVITY_META(state, { isLoading, lastFetchTime }) {
      if (lastFetchTime !== undefined) {
        state.agentActivity.lastFetchTime = lastFetchTime;
      }
      state.agentActivity.isLoading = isLoading;
    },
    SET_TOKENS_GENERATED_ACTIVITY_DATA(state, { labels, data }) {
      state.tokensGeneratedActivity.labels = labels;
      state.tokensGeneratedActivity.data = data;
    },
    SET_TOKENS_GENERATED_ACTIVITY_META(state, { isLoading, lastFetchTime }) {
      if (lastFetchTime !== undefined) {
        state.tokensGeneratedActivity.lastFetchTime = lastFetchTime;
      }
      state.tokensGeneratedActivity.isLoading = isLoading;
    },
    SET_CREDITS_ACTIVITY_DATA(state, { labels, data, rawData, activityDays }) {
      state.creditsActivity.labels = labels;
      state.creditsActivity.data = data;
      state.creditsActivity.rawData = rawData;
      state.creditsActivity.activityDays = activityDays;
    },
    SET_CREDITS_ACTIVITY_META(state, { isLoading, lastFetchTime }) {
      if (lastFetchTime !== undefined) {
        state.creditsActivity.lastFetchTime = lastFetchTime;
      }
      state.creditsActivity.isLoading = isLoading;
    },
    SET_LEDGER_DATA(state, { summary, byOrigin, byModel, byProvider, activityDays }) {
      state.ledger.summary = summary;
      state.ledger.byOrigin = byOrigin;
      state.ledger.byModel = byModel;
      state.ledger.byProvider = byProvider;
      state.ledger.activityDays = activityDays;
    },
    SET_SUBSCRIPTION_COSTS(state, costs) {
      state.ledger.subscriptionCosts = costs || {};
    },
    SET_LEDGER_META(state, { isLoading, lastFetchTime }) {
      if (lastFetchTime !== undefined) {
        state.ledger.lastFetchTime = lastFetchTime;
      }
      state.ledger.isLoading = isLoading;
    },
    SET_ACTIVITY_STREAK(state, { days, lastActiveDate, isLoading }) {
      if (days !== undefined) state.activityStreak.days = days;
      if (lastActiveDate !== undefined) state.activityStreak.lastActiveDate = lastActiveDate;
      if (isLoading !== undefined) state.activityStreak.isLoading = isLoading;
    },
    SET_SECONDS_AUTOMATED_90_DAY(state, total) {
      state.secondsAutomated90Day = total;
    },
    SET_GAME_PROGRESS(state, progress) {
      state.gameProgress = progress;
    },
    // --- New Mutations for Gameplay ---
    SET_GAME_STATE(state, gameStateData) {
      // Filter out properties that shouldn't overwrite if they don't exist in payload
      const validKeys = ['currentPhase', 'unlockedFeatures', 'worldState'];
      const filteredData = {};
      validKeys.forEach((key) => {
        if (gameStateData.hasOwnProperty(key)) {
          filteredData[key] = gameStateData[key];
        }
      });

      state.gameState = {
        ...state.gameState, // Keep existing non-updated fields
        ...filteredData, // Apply updates
        isLoading: false,
        error: null,
        lastFetchTime: Date.now(),
      };
    },
    SET_GAME_STATE_LOADING(state, isLoading) {
      state.gameState.isLoading = isLoading;
      if (isLoading) {
        state.gameState.error = null; // Clear error when starting load
      }
    },
    SET_GAME_STATE_ERROR(state, error) {
      state.gameState.isLoading = false;
      state.gameState.error = error;
    },
    SET_TOKEN_ACTIVITY(state, { labels, earned, spent }) {
      state.tokenActivity = {
        ...state.tokenActivity,
        labels,
        earned,
        spent,
        isLoading: false,
      };
    },
    SET_TOKEN_ACTIVITY_LOADING(state, isLoading) {
      state.tokenActivity.isLoading = isLoading;
    },
    SET_LEADERBOARD(state, data) {
      state.leaderboard.data = data;
      state.leaderboard.isLoading = false;
    },
    SET_LEADERBOARD_LOADING(state, isLoading) {
      state.leaderboard.isLoading = isLoading;
    },
    SET_USER_PROGRESS(state, { level, xp, tickRateTier, loginStreak, roiPercentage, missedTokensYesterday }) {
      state.level = level || state.level;
      state.xp = xp || state.xp;
      state.tickRateTier = tickRateTier || state.tickRateTier;
      state.loginStreak = loginStreak || state.loginStreak;
      state.roiPercentage = roiPercentage || state.roiPercentage;
      state.missedTokensYesterday = missedTokensYesterday || state.missedTokensYesterday;
    },
    SET_REFERRAL_TREE(state, { tree, stats }) {
      state.referralTree.tree = tree;
      state.referralTree.stats = stats;
      state.referralTree.isLoading = false;
      state.referralTree.lastFetchTime = Date.now();
    },
    SET_REFERRAL_TREE_LOADING(state, isLoading) {
      state.referralTree.isLoading = isLoading;
    },
    SET_REFERRAL_MILESTONES(state, milestones) {
      state.referralMilestones = milestones;
    },
    SET_REFERRAL_BALANCE(state, balance) {
      state.referralBalance = balance;
    },
    SET_REFERRAL_BREAKDOWN(state, { personalBalance, networkScore, totalScore, networkBreakdown }) {
      state.referralBreakdown = {
        personalBalance,
        networkScore,
        totalScore,
        networkBreakdown: networkBreakdown || [], // Store the detailed breakdown from API
      };
    },
    SET_AGNT_SCORE(state, { total, formatted, breakdown, details }) {
      state.agntScore = {
        total,
        formatted,
        breakdown,
        details,
      };
    },
    SET_CALCULATING_SCORE_FLAG(state, isCalculating) {
      state._isCalculatingScore = isCalculating;
    },
    // --- End New Mutations ---
  },
  actions: {
    ...userStatsActivityActions,
    ...userStatsScoreActions,
  },
  getters: {
    formattedTokens: (state) => Math.floor(state.tokens).toLocaleString(),
    tokensPerDay: (state) => state.tokensPerDay,
    stats: (state) => ({
      tokens: state.tokens,
      totalWorkflows: state.totalWorkflows,
      totalCustomTools: state.totalCustomTools,
      tokensPerDay: state.tokensPerDay,
    }),
    agentActivity: (state) => state.agentActivity,
    isAgentActivityLoading: (state) => state.agentActivity.isLoading,
    agentActivityLastFetchTime: (state) => state.agentActivity.lastFetchTime,
    gameProgress: (state) => state.gameProgress,
    tokensGeneratedActivity: (state) => state.tokensGeneratedActivity,
    isTokensGeneratedLoading: (state) => state.tokensGeneratedActivity.isLoading,
    tokensGeneratedLastFetchTime: (state) => state.tokensGeneratedActivity.lastFetchTime,
    gameState: (state) => state.gameState,
    isGameStateLoading: (state) => state.gameState.isLoading,
    unlockedFeatures: (state) => state.gameState.unlockedFeatures || [],
    currentPhase: (state) => state.gameState.currentPhase,
    tokenActivity: (state) => ({
      labels: state.tokenActivity.labels,
      earned: state.tokenActivity.earned,
      spent: state.tokenActivity.spent,
    }),
    isActivityLoading: (state) => state.tokenActivity.isLoading,
    leaderboardData: (state) => state.leaderboard.data,
    isLeaderboardLoading: (state) => state.leaderboard.isLoading,
    level: (state) => state.level,
    xp: (state) => state.xp,
    tickRateTier: (state) => state.tickRateTier,
    loginStreak: (state) => state.loginStreak,
    roiPercentage: (state) => state.roiPercentage,
    missedTokensYesterday: (state) => state.missedTokensYesterday,
    ledger: (state) => state.ledger,
    isLedgerLoading: (state) => state.ledger.isLoading,
    creditsActivity: (state) => state.creditsActivity,
    isCreditsActivityLoading: (state) => state.creditsActivity.isLoading,
    creditsActivityLastFetchTime: (state) => state.creditsActivity.lastFetchTime,
    // Read straight from the server-computed value. This getter used to walk
    // creditsActivity.rawData, which is only ever the chart's SELECTED RANGE:
    // the streak was silently capped at the window length (+1, because the
    // window is zero-filled inclusively from today-N through today), so a
    // year-long streak displayed as 15 on the default 14-day view.
    daysStreak: (state) => state.activityStreak.days,
    activityStreak: (state) => state.activityStreak,
    isActivityStreakLoading: (state) => state.activityStreak.isLoading,
    // --- $AGNT Score Getter - Returns state value (calculated by action) ---
    agntScore: (state) => state.agntScore,
    // --- End $AGNT Score Getters ---
  },
  // Add cleanup method
  cleanup() {
    clearAllTimeouts();
  },
};

