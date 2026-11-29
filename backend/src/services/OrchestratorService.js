import { registerPort } from '../utils/runtimePorts.js';
import { createChatTransport } from './orchestrator/chatTransport.js';
import { admitConversationWork } from './orchestrator/conversationWorkRegistry.js';
import { loadConversationState, saveConversationState, serializeConversationState, reviveConversationState, loadStoredTranscript } from './orchestrator/conversationStateStore.js';
import { getChatConfig, detectChatType } from './orchestrator/chatConfigs.js';
import {
  stashSteer,
  drainSteer,
  clearSteer,
  applySteerAsUserTurn,
  openSteerContinuation,
  extractAndReplaceImages,
  sanitizeMessageHistory,
  generateDataSummary,
  offloadLargeData,
  compactMessageHistory,
  detectImageMediaType,
  processUploadedFiles,
} from './orchestrator/turn/turnSteerAndMedia.js';
import {
  handleSuggestions,
  BUILTIN_DISPLAY_GROUPS,
  buildBuiltinSubcategories,
  sortCategoryTreeAlphabetically,
  buildPluginSubcategories,
  getAvailableTools,
} from './orchestrator/turn/toolCatalogListing.js';
import { runTurnSetup } from './orchestrator/turn/turnSetup.js';
import { runTurnContext } from './orchestrator/turn/turnContext.js';
import { createTurnToolRunner } from './orchestrator/turn/turnToolRunner.js';
import { runTurnTierStreaming } from './orchestrator/turn/turnTierStreaming.js';
import { runTurnToolLoop } from './orchestrator/turn/turnToolLoop.js';
import { handleTurnError, finalizeTurn } from './orchestrator/turn/turnFinalizer.js';

export {
  stashSteer,
  drainSteer,
  clearSteer,
  applySteerAsUserTurn,
  openSteerContinuation,
  extractAndReplaceImages,
  sanitizeMessageHistory,
  generateDataSummary,
  offloadLargeData,
  compactMessageHistory,
  detectImageMediaType,
  processUploadedFiles,
  handleSuggestions,
  BUILTIN_DISPLAY_GROUPS,
  buildBuiltinSubcategories,
  sortCategoryTreeAlphabetically,
  buildPluginSubcategories,
  getAvailableTools,
};

async function storedTranscriptFor(priorContext, conversationId, userId) {
  if (Array.isArray(priorContext?.messages) && priorContext.messages.length > 0) {
    return priorContext.userId === userId ? priorContext.messages : null;
  }
  return loadStoredTranscript(conversationId, userId);
}

async function universalChatHandler(req, res, context = {}) {
  const originClientId = req?.headers?.['x-agnt-client-id'] || null;
  const chatType = detectChatType(req, context);
  const userId = req.user?.id || null;
  const authToken = req.headers.authorization;
  if (chatType === 'suggestions') {
    return handleSuggestions(req, res, { ...getChatConfig(chatType) }, userId, authToken);
  }
  const input = {
    userId, authToken, files: req.files || [], body: req.body, chatType,
    originClientId,
    transport: createChatTransport(res),
  };
  if (chatType === 'orchestrator' && await admitConversationWork(input)) return;
  // A sub-chat that asked the user a question, answered here in the sub-chat
  // itself: report that turn back to the Main chat once it ends, the same way
  // an answer relayed by the Main chat (continue_chat) would be.
  const waiting = chatType === 'orchestrator' ? await findWaitingSubChat(userId, req.body?.conversationId) : null;
  const result = await executeChatSegment(input, context);
  if (waiting) {
    import('./orchestrator/subChats.js')
      .then(({ reportDirectAnswer }) => reportDirectAnswer(waiting, { userId, authToken }))
      .catch((error) => console.error('[SubChat] direct answer not reported:', error?.message || error));
  }
  return result;
}

/** Never blocks or fails a turn: a lookup error means "not waiting". */
async function findWaitingSubChat(userId, conversationId) {
  if (!userId || !conversationId) return null;
  try {
    const { waitingSubChat } = await import('./orchestrator/subChats.js');
    return await waitingSubChat(userId, conversationId);
  } catch (error) {
    console.warn('[SubChat] waiting check failed:', error?.message || error);
    return null;
  }
}


export async function executeChatSegment({
  userId,
  authToken,
  files = [],
  requestBody = {},
  chatType,
  originClientId = null,
  transport,
  signal = null,
  assertOwnership = null,
  dispatchTool = null,
  preparedHistory = null,
  preparedState = null,
  managedAsyncCallbacks = false,
  context = {},
}) {
  const turn = {
    userId,
    authToken,
    files,
    requestBody,
    chatType,
    originClientId,
    transport,
    signal,
    assertOwnership,
    dispatchTool,
    preparedHistory,
    preparedState,
    managedAsyncCallbacks,
    context,
  };

  const setupOutcome = await runTurnSetup(turn);
  if (setupOutcome?.earlyReturn) {
    return setupOutcome.value;
  }

  try {
    await runTurnContext(turn);
    createTurnToolRunner(turn);
    await runTurnTierStreaming(turn);
    await runTurnToolLoop(turn);
  } catch (error) {
    handleTurnError(turn, error);
  } finally {
    await finalizeTurn(turn);
  }

  return {
    status: turn.streamAbortController.signal.aborted ? 'cancelled' : turn.streamErrorForLogging ? 'error' : turn.segmentStopReason,
    conversationId: turn.conversationId,
    executionId: turn.agentExecutionId,
    messages: turn.messages,
    finalContent: turn.finalContentForLogging,
    prefixState: serializeConversationState(turn.conversationContext),
    runtimeSelection: { provider: turn.normalizedProvider, model: turn.model },
    error: turn.streamErrorForLogging,
  };
}


registerPort('orchestrator.executeChatSegment', (...args) => executeChatSegment(...args));

export default universalChatHandler;

