import { generateMessageId, writeWorkspaceChannelConversation } from './chatUnifiedHelpers.js';
import { dispatchGlobalFrontendEvent, dispatchGlobalFrontendEvents } from '@/services/globalFrontendEvents.js';
import { ANSWERED_FROM_MEMORY_TAG } from './chat/chatStreamEvents.js';


/**
 * Translate raw SSE events from chatService into store mutations.
 */
export function handleStreamEvent({ commit, channelKey, eventName, data, onFrontendEvent }) {
  switch (eventName) {
    case 'conversation_started':
      commit('SET_CONVERSATION_ID', { channelKey, conversationId: data.conversationId });
      // Publish id into workspace sync blob so other devices can reload this thread.
      if (channelKey && channelKey.startsWith('workspace:') && data.conversationId) {
        writeWorkspaceChannelConversation(channelKey, data.conversationId);
      }
      break;

    // Head frame of a reattach. The local transcript may predate the user turn
    // that started this run (the snapshot on disk can be older than the send),
    // so restore the bubble if it's missing rather than replaying an answer to
    // a question that isn't visible.
    case 'run_resumed': {
      // Order matters: clear this turn's partial output first, then make sure
      // the question is present, then let the replay rebuild the answer.
      commit('TRUNCATE_FROM_REPLAYED_IDS', { channelKey, ids: data?.replayedMessageIds, preserveSteers: data?.truncated === true });
      // The id the sending client gave the bubble, when the server has it.
      const serverNamedId = typeof data?.userMessageId === 'string' && data.userMessageId
        ? data.userMessageId
        : null;
      if (data?.userMessage) {
        commit('ENSURE_USER_MESSAGE', {
          channelKey,
          content: data.userMessage,
          matchById: !!serverNamedId,
          message: {
            id: serverNamedId || generateMessageId(channelKey),
            role: 'user',
            content: data.userMessage,
            timestamp: data.startedAt || Date.now(),
          },
        });
      }
      break;
    }

    // Terminator for a reattached stream that ended without a normal 'done'
    // (cancelled, superseded, or the server finished while we were replaying).
    case 'run_ended':
      commit('CLEAR_CHANNEL_TRANSIENT_STATE', { channelKey });
      commit('PERSIST_CONVERSATIONS');
      break;

    case 'steering_applied':
      commit('CLEAR_PENDING_STEER', { channelKey, delivered: data.content });
      // Seal the outgoing assistant bubble. The backend mints a NEW
      // assistantMessageId immediately after this event so the post-steer
      // output renders BELOW the steer; final_content only ever clears the
      // LAST id, so without this the pre-steer bubble would spin forever.
      if (data.assistantMessageId) {
        commit('SET_MESSAGE_STATE', {
          channelKey,
          messageId: data.assistantMessageId,
          status: null,
        });
      }
      // Surface the steer text as a real user message in the transcript at
      // the round it landed. Without this, the steer is buried inside the
      // tool-result content (Hermes pattern) and the user never sees what
      // they sent.
      if (data.content) {
        commit('APPLY_STEER', { channelKey, event: data });
      }
      break;

    case 'assistant_message': {
      const assistantMessage = { ...data, role: 'assistant', toolCalls: [] };
      commit('ADD_MESSAGE', { channelKey, message: assistantMessage });
      commit('SET_MESSAGE_STATE', {
        channelKey,
        messageId: data.id,
        status: { type: 'thinking', text: 'Annie is thinking...' },
      });
      break;
    }

    case 'reflex_hit':
      commit('ADD_MESSAGE_METADATA', { channelKey, messageId: data.assistantMessageId, tag: ANSWERED_FROM_MEMORY_TAG });
      break;

    case 'content_delta':
      commit('APPEND_MESSAGE_CONTENT', {
        channelKey,
        messageId: data.assistantMessageId,
        delta: data.delta,
      });
      break;

    case 'tool_start':
      commit('ADD_TOOL_CALL', {
        channelKey,
        messageId: data.assistantMessageId,
        toolCall: { ...data.toolCall },
      });
      commit('SET_RUNNING_TOOL', {
        channelKey,
        messageId: data.assistantMessageId,
        toolCallId: data.toolCall.id,
        running: true,
      });
      commit('SET_MESSAGE_STATE', {
        channelKey,
        messageId: data.assistantMessageId,
        status: { type: 'tool', text: `Running ${data.toolCall.name}...` },
      });
      break;

    case 'tool_end': {
      commit('UPDATE_TOOL_CALL_RESULT', {
        channelKey,
        messageId: data.assistantMessageId,
        toolCallId: data.toolCall.id,
        result: data.toolCall.result,
        error: data.toolCall.error,
      });
      commit('SET_RUNNING_TOOL', {
        channelKey,
        messageId: data.assistantMessageId,
        toolCallId: data.toolCall.id,
        running: false,
      });
      // Forward tool-result frontend events for caller-side side effects (file_written, widget-saved, etc.)
      let toolResult = data.toolCall.result;
      if (typeof toolResult === 'string') {
        try { toolResult = JSON.parse(toolResult); } catch { /* not JSON */ }
      }
      if (toolResult?.frontendEvents) {
        // Global-scope events (tour, background) go to the window; everything
        // else is channel-scoped and belongs to this channel's callback.
        dispatchGlobalFrontendEvents(
          toolResult.frontendEvents,
          (type, payload) => {
            if (typeof onFrontendEvent === 'function') onFrontendEvent(type, payload, data.toolCall);
          },
          'chatUnified',
        );
      }
      if (typeof onFrontendEvent === 'function') {
        try { onFrontendEvent('tool-completed', { toolCall: data.toolCall }, data.toolCall); } catch (e) { /* noop */ }
      }
      break;
    }

    case 'frontend_event':
      console.log('[chatUnified] frontend_event SSE received', { eventType: data.eventType, hasData: !!data.eventData });
      // Primary delivery path: OrchestratorService strips frontendEvents from
      // tool_end and ships each one through this SSE. Window-scoped types are
      // re-dispatched as window events (see globalFrontendEvents.js) so the
      // host component reacts regardless of which channel made the call; the
      // channel callback still runs so channel-scoped consumers keep working.
      dispatchGlobalFrontendEvent(data.eventType, data.eventData, 'chatUnified');
      if (typeof onFrontendEvent === 'function') {
        try { onFrontendEvent(data.eventType, data.eventData); } catch (e) {
          console.error('[chatUnified] onFrontendEvent threw:', e);
        }
      }
      break;

    case 'final_content':
      commit('PERSIST_CONVERSATIONS');
      commit('SET_MESSAGE_STATE', {
        channelKey,
        messageId: data.assistantMessageId,
        status: null,
      });
      break;

    case 'image_generated':
      // Generated images stream in as base64 out-of-band and the message body
      // only carries a {{IMAGE_REF:id}} placeholder. MessageItem resolves that
      // placeholder against this cache; without it the reference falls through
      // to /api/images/:id, which is authenticated and so cannot be fetched by
      // a plain <img src>. Dropping this event was why images rendered in the
      // main chat but not in sidebar channels.
      commit('ADD_IMAGE_TO_CACHE', {
        channelKey,
        imageId: data.imageId,
        imageData: data.imageData,
        toolCallId: data.toolCallId,
        messageId: data.assistantMessageId,
        index: data.index,
      });
      break;

    case 'data_content':
      // Large tool results are offloaded and the tool card only carries a
      // {{DATA_REF:id}} placeholder. MessageItem resolves it against this
      // cache; without it the card renders "[Large data - <id>]" forever.
      commit('ADD_DATA_TO_CACHE', {
        channelKey,
        dataId: data.dataId,
        fullContent: data.fullContent,
        toolCallId: data.toolCallId,
        messageId: data.assistantMessageId,
        size: data.size,
        path: data.path,
      });
      break;

    case 'data_offloaded':
    case 'context_status':
      // Backend-only / observability events; nothing to do in the unified store.
      break;

    case 'error': {
      const errorMessageId = `${channelKey.replace(':', '-')}-err-${Date.now()}`;
      commit('ADD_MESSAGE', {
        channelKey,
        message: {
          id: errorMessageId,
          role: 'assistant',
          content: `An error occurred: ${data.error || data.message || 'unknown error'}`,
          timestamp: Date.now(),
        },
      });
      commit('SET_STREAMING', { channelKey, isStreaming: false });
      break;
    }

    case 'done':
      commit('SET_STREAMING', { channelKey, isStreaming: false });
      break;

    default:
      // Unrecognized event — log at debug level only.
      // console.debug(`[chatUnified] Unhandled SSE event: ${eventName}`);
      break;
  }
}

