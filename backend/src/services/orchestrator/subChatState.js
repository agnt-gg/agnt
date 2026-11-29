const MAX_QUESTION_CHARS = 600;

export const runningByUser = new Map();
export const runningOutputIds = new Set();

export function needsInputOf(content) {
  if (typeof content !== 'string') return null;
  let question = null;
  for (const m of content.matchAll(/^[ \t>*_]*NEEDS INPUT:[ \t*_]*(.+?)[ \t*_]*$/gim)) question = m[1].trim();
  if (!question) return null;
  return question.length > MAX_QUESTION_CHARS ? `${question.slice(0, MAX_QUESTION_CHARS - 1)}…` : question;
}

export function classifyOutcome(outcome) {
  const question = outcome?.ok ? needsInputOf(outcome.content) : null;
  return question ? { ...outcome, needsInput: question } : outcome;
}

export function runningSubChatCount(userId) {
  return runningByUser.get(userId)?.size || 0;
}

export function isSubChatRunning(outputId) {
  return runningOutputIds.has(outputId);
}
