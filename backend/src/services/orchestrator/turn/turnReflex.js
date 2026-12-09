import { getReflexService } from '../../localModels/reflex/ReflexService.js';
import { REFLEX_PROVIDER, REFLEX_MODEL } from '../../localModels/reflex/reflexIdentity.js';

/** A main-chat turn with nothing attached that would change the answer. */
function isPlainChatTurn(turn) {
  if (turn?.chatType !== 'orchestrator') return false;
  if (turn.agentId && turn.agentId !== 'orchestrator') return false;
  if ((turn.files && turn.files.length > 0) || turn.imageData?.length > 0) return false;
  if (turn.requestHasPin || turn.voiceMode || turn.textMode) return false;
  if (turn.skillId || turn.skillInstructions || turn.goalId) return false;
  return true;
}

function countByRole(messages, role) {
  if (!Array.isArray(messages)) return 0;
  return messages.reduce((count, message) => count + (message?.role === role ? 1 : 0), 0);
}

/** True when the message just sent is the whole conversation so far. */
function opensConversation(turn) {
  return countByRole(turn?.messageInput, 'user') === 1 && countByRole(turn?.messageInput, 'assistant') === 0;
}

/** True when no further user message joined the turn while it ran. */
function stayedSingleRequest(turn) {
  return countByRole(turn?.messages, 'user') === 1;
}

/**
 * Answers the turn from memory when the same opening message has already
 * been answered the same way often enough. Returns false in every other case,
 * leaving the turn untouched for the normal model path.
 */
export async function tryReflexFastPath(turn, reflex = getReflexService()) {
  if (!reflex || !turn?.userId || !turn.latestUserMessage || !isPlainChatTurn(turn)) return false;

  turn.reflexStandalone = opensConversation(turn);

  let match = null;
  try {
    if (turn.skipLocalAnswer) {
      reflex.forgetChatSkill(turn.userId, turn.latestUserMessage);
      return false;
    }
    match = reflex.tryChatFastPath({
      userId: turn.userId,
      prompt: turn.latestUserMessage,
      standalone: turn.reflexStandalone,
    });
  } catch (error) {
    console.warn(`[Reflex] Lookup failed, using the model instead: ${error?.message || error}`);
    return false;
  }
  if (!match?.matched || !match.answer) return false;

  const assistantMessageId = turn.assistantMessageId || `msg-asst-${Date.now()}`;
  turn.assistantMessageId = assistantMessageId;
  turn.normalizedProvider = REFLEX_PROVIDER;
  turn.model = REFLEX_MODEL;
  turn.handledByReflex = true;
  turn.finalContentForLogging = match.answer;

  if (Array.isArray(turn.messages)) {
    turn.messages.push({ role: 'assistant', content: match.answer });
  }
  if (typeof turn.sendEvent === 'function') {
    const reflexInfo = { local: true, sightings: match.sightings, verifiedAt: match.verifiedAt };
    turn.sendEvent('reflex_hit', { assistantMessageId, ...reflexInfo });
    turn.sendEvent('content_delta', { assistantMessageId, delta: match.answer, accumulated: match.answer });
    turn.sendEvent('final_content', { assistantMessageId, content: match.answer, reflex: reflexInfo });
  }
  return true;
}

/**
 * Tells the reflex memory how a finished model turn was answered.
 * Never throws and never delays turn finalization.
 */
export function recordTurnForReflex(turn, reflex = getReflexService()) {
  try {
    if (!reflex || !turn?.userId || turn.handledByReflex || !isPlainChatTurn(turn)) return false;
    if (turn.streamErrorForLogging || turn.unansweredTurnError || turn.streamAbortController?.signal?.aborted) return false;

    const loggedCalls = Array.isArray(turn.allToolCallsForLogging) ? turn.allToolCallsForLogging.length : 0;
    return reflex.recordChatTurn({
      userId: turn.userId,
      prompt: turn.latestUserMessage || turn.message,
      answer: typeof turn.finalContentForLogging === 'string' ? turn.finalContentForLogging : '',
      toolCallCount: Math.max(loggedCalls, Number(turn.toolCallsCount) || 0),
      standalone: turn.reflexStandalone === true && stayedSingleRequest(turn),
    });
  } catch (error) {
    console.warn(`[Reflex] Could not record the turn: ${error?.message || error}`);
    return false;
  }
}
