

export const activeTimeouts = new Set();

// Cache gate for fetchSecondsAutomated90Day (module-level because this fetch
// has no dedicated meta slot in state). Same policy as fetchCreditsActivity:
// 60s success cache, 15s retry backoff on failure.
export const fetchThrottleState = { secondsAutomated90DayLastFetch: 0, activityStreakLastFetch: 0 };

// Cache gate for fetchActivityStreak. Same 60s/15s policy as above.
let activityStreakLastFetch = 0;

export function clearAllTimeouts() {
  activeTimeouts.forEach((timeoutId) => {
    clearTimeout(timeoutId);
  });
  activeTimeouts.clear();
}

// --- Helper Functions (can be moved to a utils file if used elsewhere) ---
export const formatDate = (date) => {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${months[date.getMonth()]} ${date.getDate()}`;
};

export const toLocalDateString = (date) => {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};

// Calculate level from AGNT score with max level 100
// Memoized to avoid recalculating for same score
const levelCache = new Map();
const MAX_LEVEL_CACHE_SIZE = 100;

export const calculateLevelFromScore = (score) => {
  // Check memoization cache first
  if (levelCache.has(score)) {
    return levelCache.get(score);
  }

  const MAX_LEVEL = 100;

  // Calculate XP needed for level 100 using exponential curve
  // We want the curve to scale so that reaching level 100 is challenging but achievable
  // Using formula: XP for level N = baseXP * (growthRate ^ (N - 1))
  const baseXP = 1000; // XP needed for level 2
  const growthRate = 1.05; // 5% increase per level

  // Calculate current level
  let level = 1;
  let xpAccumulated = 0;

  for (let i = 1; i < MAX_LEVEL; i++) {
    const xpForThisLevel = Math.floor(baseXP * Math.pow(growthRate, i - 1));
    if (score >= xpAccumulated + xpForThisLevel) {
      level = i + 1;
      xpAccumulated += xpForThisLevel;
    } else {
      break;
    }
  }

  let result;
  // If score exceeds max level requirements, cap at 100
  if (level >= MAX_LEVEL) {
    result = {
      level: MAX_LEVEL,
      currentXP: score,
      xpNeeded: score, // At max level, show full progress
      totalXP: score,
      progressPercent: 100,
    };
  } else {
    // Calculate XP needed for next level
    const xpForNextLevel = Math.floor(baseXP * Math.pow(growthRate, level - 1));
    const currentXP = score - xpAccumulated;
    const progressPercent = Math.min(100, Math.max(0, (currentXP / xpForNextLevel) * 100));

    result = {
      level,
      currentXP,
      xpNeeded: xpForNextLevel,
      totalXP: score,
      progressPercent,
    };
  }

  // Cache the result (with LRU eviction)
  if (levelCache.size >= MAX_LEVEL_CACHE_SIZE) {
    const oldestKey = levelCache.keys().next().value;
    levelCache.delete(oldestKey);
  }
  levelCache.set(score, result);

  return result;
};

export const fillMissingDates = (data, startDate, endDate) => {
  const dateMap = new Map(data.map((item) => [item.date, item]));
  const result = [];
  let currentDate = new Date(startDate);
  const end = new Date(endDate);

  while (currentDate < end) {
    const dateString = toLocalDateString(currentDate);
    const existing = dateMap.get(dateString);
    result.push({
      date: formatDate(currentDate),
      credits_used: existing?.credits_used || 0,
      total_tokens: existing?.total_tokens || 0,
      estimated_cost: existing?.estimated_cost || 0,
    });
    currentDate.setDate(currentDate.getDate() + 1);
  }
  return result;
};
// --- End Helper Functions ---

