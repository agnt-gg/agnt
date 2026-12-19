import { markRunEnded } from '@/services/inflightRuns.js';
import { dispatchGlobalFrontendEvent } from '@/services/globalFrontendEvents.js';

/** Shown under a reply that was repeated from memory instead of asked of a model. */
export const ANSWERED_FROM_MEMORY_TAG = 'Answered from memory';

/**
 * Handle stream events scoped to a specific conversation.
 * All mutations target the conversation slot, not global state.
 */
export function handleScopedStreamEvent({ commit, state, dispatch }, eventName, data, conversationId) {
  switch (eventName) {
    case 'work_state_changed':
      commit('SCOPED_SET_WORK_STATE', { conversationId, event: data });
      break;
    case 'conversation_started':
      // Migration already handled in processStream.
      // Save with debounce to avoid blocking the stream and delaying AI responses.
      // The conversation will appear in OutputList after the debounce period.
      if (dispatch) {
        dispatch('autosaveConversation', { debounce: true, conversationId });
      }
      break;
    case 'steering_applied':
      // Backend drained a queued steer at a tool-round seam — clear the
      // chip on the conversation that owns this stream (not necessarily
      // the active one — user may have switched mid-flight).
      commit('SCOPED_CLEAR_PENDING_STEER', { conversationId, delivered: data.content });
      // Surface the steer text as a real user message in the transcript
      // at the round it landed. Without this, the steer is buried inside
      // the tool-result content (Hermes pattern) and the user never sees
      // what they sent.
      if (data.content) {
        commit('SCOPED_APPLY_STEER', { conversationId, event: data });
      }
      break;
    case 'assistant_message':
      commit('SCOPED_ADD_MESSAGE', { conversationId, message: data });
      break;
    // The server minted this turn's execution row. Remembered on the
    // conversation that owns the stream so "working now" is scoped to the
    // thread by construction, and current without a history fetch.
    case 'agent_execution_started':
      if (data?.executionId) {
        commit('SCOPED_RUN_STARTED', {
          conversationId,
          executionId: data.executionId,
          agentName: data.agentName || null,
          startedAt: Date.now(),
        });
      }
      break;
    case 'agent_execution_completed':
      if (data?.executionId) {
        commit('SCOPED_RUN_ENDED', {
          conversationId,
          executionId: data.executionId,
          status: data.status || 'completed',
          endedAt: Date.now(),
        });
      }
      break;
    case 'reflex_hit':
      commit('SCOPED_ADD_MESSAGE_METADATA', {
        conversationId,
        messageId: data.assistantMessageId,
        tag: ANSWERED_FROM_MEMORY_TAG,
      });
      break;
    case 'content_delta':
      commit('SCOPED_APPEND_MESSAGE_CONTENT', {
        conversationId,
        messageId: data.assistantMessageId,
        delta: data.delta,
      });
      break;
    case 'reasoning_delta':
      commit('SCOPED_APPEND_MESSAGE_REASONING', {
        conversationId,
        messageId: data.assistantMessageId,
        delta: data.delta,
      });
      break;
    case 'tool_pending':
      // The model has named the tool; its arguments are still streaming. For
      // a long write this is the whole file — draw the card NOW so the turn
      // does not look hung until tool_start arrives with the parsed args.
      commit('SCOPED_ADD_TOOL_CALL', {
        conversationId,
        messageId: data.assistantMessageId,
        toolCall: { id: data.toolCall.id, name: data.toolCall.name, status: 'pending' },
      });
      break;
    case 'tool_start':
      commit('SCOPED_ADD_TOOL_CALL', {
        conversationId,
        messageId: data.assistantMessageId,
        toolCall: {
          id: data.toolCall.id,
          name: data.toolCall.name,
          args: data.toolCall.args,
        },
      });
      break;
    case 'tool_end':
      commit('SCOPED_UPDATE_TOOL_CALL_RESULT', {
        conversationId,
        messageId: data.assistantMessageId,
        toolCallId: data.toolCall.id,
        result: data.toolCall.result,
        error: data.toolCall.error,
        // The server's abort settlement carries status 'interrupted'.
        status: data.toolCall.status,
      });
      // Group chat: a successful mention_agent queues the mentioned agent's
      // turn. Dispatched when this stream's 'done' arrives — the floor holder
      // finishes speaking before the next participant starts.
      if (data.toolCall.name === 'mention_agent' && !data.toolCall.error) {
        try {
          const parsed = typeof data.toolCall.result === 'string'
            ? JSON.parse(data.toolCall.result)
            : data.toolCall.result;
          if (parsed && parsed.success && parsed.agentId) {
            commit('SCOPED_QUEUE_FLOOR_PASS', {
              conversationId,
              agent: { id: parsed.agentId, name: parsed.agentName || null, icon: parsed.agentIcon || null, note: parsed.note || null },
            });
          }
        } catch { /* malformed result — no floor pass */ }
      }
      break;
    // Window-scoped side effects a tool asked for (guided tour, app background).
    // The registry in globalFrontendEvents.js is the single definition of which
    // event types are global; every chat surface routes through it so a new one
    // works everywhere the moment it is added there.
    case 'frontend_event':
      dispatchGlobalFrontendEvent(data.eventType, data.eventData, 'chat');
      break;

    case 'image_generated':
      commit('SCOPED_ADD_IMAGE_TO_CACHE', {
        conversationId,
        imageId: data.imageId,
        imageData: data.imageData,
        toolCallId: data.toolCallId,
        messageId: data.assistantMessageId,
        index: data.index,
      });
      break;
    case 'data_content':
      commit('SCOPED_ADD_DATA_TO_CACHE', {
        conversationId,
        dataId: data.dataId,
        fullContent: data.fullContent,
        toolCallId: data.toolCallId,
        messageId: data.assistantMessageId,
        size: data.size,
        path: data.path,
      });
      break;
    case 'final_content':
      console.log('[Stream] final_content received (not replacing accumulated content)', {
        messageId: data.assistantMessageId,
        contentLength: data.content?.length || 0,
      });
      break;
    case 'tools_skipped':
      commit('SCOPED_ADD_MESSAGE', {
        conversationId,
        message: {
          id: `msg-${Date.now()}-tools-skipped`,
          role: 'system',
          content: data.message || `⚠️ ${data.reason}`,
          timestamp: Date.now(),
          metadata: ['Model Limitation'],
        },
      });
      break;
    case 'error':
      commit('SCOPED_ADD_MESSAGE', {
        conversationId,
        message: {
          id: `msg-${Date.now()}-error`,
          role: 'assistant',
          content: `An error occurred: ${data.error}`,
          timestamp: Date.now(),
          metadata: ['Error'],
        },
      });
      break;
    case 'done':
      commit('SCOPED_SET_STREAMING', { conversationId, value: false });
      markRunEnded(conversationId);
      // Managed work owns subsequent segments and steering, not frontend resubmission.
      if (state?.conversations?.[conversationId]?.workState?.active) {
        if (dispatch) dispatch('autosaveConversation', { debounce: true, conversationId });
        break;
      }
      if (dispatch) {
        dispatch('autosaveConversation', { debounce: true, conversationId });
        // A steer the backend never applied is a HUMAN turn that has been
        // waiting for exactly this moment, so it outranks queued floor passes
        // — the same precedence a freshly typed message gets (a new human
        // turn resets the floor queue; see startStreamingConversation).
        // Checked synchronously so the decision cannot depend on when an
        // async dispatch happens to set isStreaming.
        if (state?.conversations?.[conversationId]?.pendingSteer) {
          dispatch('drainPendingSteer', { conversationId });
          break;
        }
        // Group chat: text @Name mentions in the finished reply queue floor
        // passes (synchronous action — completes before the drain below).
        dispatch('queueTextMentionFloorPasses', { conversationId });
        // Drain any floor passes queued during this turn (group chat).
        dispatch('processFloorQueue', { conversationId });
      }
      break;

    // Head frame of a reattach — the restored snapshot may predate the user turn
    // that started this run, so put the question back before replaying the answer.
    case 'run_resumed': {
      // Clear this turn's partial output first so the replay rebuilds rather
      // than duplicates it.
      commit('SCOPED_TRUNCATE_FROM_REPLAYED_IDS', {
        conversationId,
        ids: data?.replayedMessageIds,
        preserveSteers: data?.truncated === true,
      });
      if (!data?.userMessage) break;
      const conv = state?.conversations?.[conversationId];
      const messages = conv?.messages || [];
      // The id the sending client gave the bubble. Rebuilding under it is what
      // stops the stored-transcript reconcile (reconcileTruncatedConversation)
      // from keeping this bubble as "unsaved" and appending it AFTER the
      // answer: the merge is keyed by id, and a minted id never matches.
      const userMessageId = typeof data.userMessageId === 'string' && data.userMessageId
        ? data.userMessageId
        : null;
      // When the server names the bubble, the id alone decides: the same text
      // under another id is an EARLIER turn ("yes" twice), not this one. Only a
      // server that predates the id falls back to comparing text.
      let alreadyPresent = !!userMessageId && messages.some((m) => m.id === userMessageId);
      for (let i = messages.length - 1; !userMessageId && i >= 0; i--) {
        if (messages[i].role === 'user') {
          alreadyPresent = messages[i].content === data.userMessage;
          break;
        }
      }
      if (!alreadyPresent) {
        commit('SCOPED_ADD_MESSAGE', {
          conversationId,
          message: {
            id: userMessageId || `msg-${data.startedAt || Date.now()}-resumed-user`,
            role: 'user',
            content: data.userMessage,
            timestamp: data.startedAt || Date.now(),
          },
        });
      }
      break;
    }

    // Terminator for a reattached stream that ended without a normal 'done'.
    case 'run_ended':
      commit('SCOPED_SET_STREAMING', { conversationId, value: false });
      markRunEnded(conversationId);
      if (dispatch) {
        dispatch('autosaveConversation', { debounce: false, conversationId });
        // A reattached run that ends without a normal 'done' is still the end
        // of the turn the steer was aimed at. Without this the buffer would
        // sit until the user next opened the conversation, which is precisely
        // the replay this fix removes.
        dispatch('drainPendingSteer', { conversationId });
      }
      break;
  }
}

