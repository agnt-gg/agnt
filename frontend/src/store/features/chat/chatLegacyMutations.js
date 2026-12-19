import { remainingSteer } from '@/services/steeredTranscript.js';
import { Message, ChatWindow } from '@/utils/ChatWindow.js';
import { normalizeStoredSuggestions } from '@/services/conversationSuggestions.js';
import { findAgentConversationId, MAX_IMAGE_CACHE, MAX_DATA_CACHE, MAX_AGENT_CONVERSATIONS, syncMirror } from './chatHelpers.js';

export const chatLegacyMutations = {
    SET_PAGE(state, page) {
      state.page = page;
    },
    SET_STREAMING(state, value) {
      state.isStreaming = value;
    },
    SET_REMOTE_STREAMING(state, value) {
      state.isRemoteStreaming = value;
    },
    /**
     * Park a steer on the conversation whose turn it is aimed at.
     *
     * TAKES AN EXPLICIT conversationId ON PURPOSE. This used to write to
     * `state.activeConversationId` — the conversation on SCREEN — while the
     * drain side cleared the conversation that was STREAMING. Those are the
     * same id right up until the user clicks away, and the moment they differ
     * the buffer is orphaned: never drained, then replayed. Naming the owner
     * here means the write and every clear address the same slot.
     *
     * Appends rather than replaces, so several steers inside one round all
     * count — which is also why an orphaned buffer was so visible: the next
     * utterance arrived joined to the stale one by a newline.
     */
    SCOPED_SET_PENDING_STEER(state, { conversationId, content }) {
      const conv = state.conversations[conversationId];
      const prev = conv?.pendingSteer || '';
      const next = prev ? `${prev}\n${content}` : content;
      if (conv) conv.pendingSteer = next;
      // Mirror to flat state only while this conversation is the one on
      // screen; the chip belongs to the conversation that owns the steer.
      if (state.activeConversationId === conversationId) state.pendingSteer = next;
    },
    /** Replace one conversation's suggestions; null clears them. */
    SCOPED_SET_SUGGESTIONS(state, { conversationId, suggestions }) {
      const conv = state.conversations[conversationId];
      if (conv) conv.suggestions = normalizeStoredSuggestions(suggestions);
    },
    SCOPED_SET_SUGGESTIONS_LOADING(state, { conversationId, value }) {
      const conv = state.conversations[conversationId];
      if (conv) conv.isLoadingSuggestions = !!value;
    },
    CLEAR_PENDING_STEER(state) {
      const conv = state.conversations[state.activeConversationId];
      if (conv) conv.pendingSteer = '';
      state.pendingSteer = '';
    },
    SCOPED_CLEAR_PENDING_STEER(state, { conversationId, delivered }) {
      // Clear steer on a specific conversation slot — used when the SSE
      // event for a steer drain arrives and the user may have already
      // switched away to a different conversation in this tab.
      const conv = state.conversations[conversationId];
      const pending = remainingSteer(conv?.pendingSteer, delivered);
      if (conv) conv.pendingSteer = pending;
      if (state.activeConversationId === conversationId) state.pendingSteer = pending;
    },

    // ---- Group-chat floor mutations ----------------------------------
    SCOPED_QUEUE_FLOOR_PASS(state, { conversationId, agent }) {
      const conv = state.conversations[conversationId];
      if (!conv || !agent || !agent.id) return;
      if (!Array.isArray(conv.floorQueue)) conv.floorQueue = [];
      if (conv.floorQueue.some((a) => a.id === agent.id)) return;
      conv.floorQueue.push(agent);
    },
    SCOPED_RESET_FLOOR(state, { conversationId }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      conv.floorQueue = [];
      conv.floorTurnsUsed = 0;
      conv.lastFloorAgentId = null;
    },
    SCOPED_FLOOR_DISPATCHED(state, { conversationId, agentId }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      conv.floorQueue = (conv.floorQueue || []).filter((a) => a.id !== agentId);
      conv.floorTurnsUsed = (conv.floorTurnsUsed || 0) + 1;
      conv.lastFloorAgentId = agentId;
    },
    SET_ACTIVE_STREAM(state, value) {
      state.activeStreamId = value;
    },
    SET_STREAM_READER(state, reader) {
      state.streamReader = reader;
    },
    SET_STREAM_ABORT_CONTROLLER(state, controller) {
      state.streamAbortController = controller;
    },
    SET_CONVERSATION_ID(state, id) {
      state.currentConversationId = id;
    },
    ADD_STREAM_EVENT_CALLBACK(state, callback) {
      state.streamEventCallbacks.push(callback);
    },
    REMOVE_STREAM_EVENT_CALLBACK(state, callback) {
      const index = state.streamEventCallbacks.indexOf(callback);
      if (index > -1) {
        state.streamEventCallbacks.splice(index, 1);
      }
    },
    CLEAR_STREAM_EVENT_CALLBACKS(state) {
      state.streamEventCallbacks = [];
    },
    ADD_MESSAGE(state, message) {
      if (message && message.role && message.content !== undefined) {
        state.messages.push(message);
      } else {
        console.error('Invalid message format pushed to store:', message);
      }
    },
    SET_MESSAGES(state, messages) {
      // Batch-set all messages at once (single reactive update instead of N commits)
      state.messages = messages.filter(
        (msg) => msg && msg.role && msg.content !== undefined
      );
    },
    SET_SAVED_OUTPUT_TITLE(state, title) {
      state.savedOutputTitle = title;
    },
    /**
     * A saved row's title changed on the server (auto-title, a rename in
     * another tab). The header reads savedOutputTitle, a client cache that
     * otherwise only ever holds what THIS tab derived, so follow the row.
     */
    SYNC_SAVED_OUTPUT_TITLE(state, { outputId, title } = {}) {
      if (!outputId || typeof title !== 'string' || !title) return;
      if (state.savedOutputId === outputId) state.savedOutputTitle = title;
      for (const conv of Object.values(state.conversations || {})) {
        if (conv && conv.savedOutputId === outputId) conv.savedOutputTitle = title;
      }
    },
    REMOVE_MESSAGE(state, messageId) {
      const index = state.messages.findIndex(m => m.id === messageId);
      if (index !== -1) {
        state.messages.splice(index, 1);
      }
    },
    ADD_ACTIVE_ASYNC_TOOL(state, { executionId, toolName, messageId, toolCallId }) {
      state.activeAsyncTools.set(executionId, { toolName, messageId, toolCallId });
      state.activeAsyncTools = new Map(state.activeAsyncTools);
    },
    REMOVE_ACTIVE_ASYNC_TOOL(state, executionId) {
      state.activeAsyncTools.delete(executionId);
      state.activeAsyncTools = new Map(state.activeAsyncTools);
    },
    CLEAR_ACTIVE_ASYNC_TOOLS(state) {
      state.activeAsyncTools.clear();
    },
    UPDATE_MESSAGE_CONTENT(state, { messageId, content }) {
      const message = state.messages.find((m) => m.id === messageId);
      if (message) {
        message.content = content;
      }
    },
    APPEND_MESSAGE_CONTENT(state, { messageId, delta }) {
      const message = state.messages.find((m) => m.id === messageId);
      if (message) {
        message.content = (message.content || '') + delta;
        // Track content parts for interleaved rendering
        if (!message.contentParts) message.contentParts = [];
        const lastPart = message.contentParts[message.contentParts.length - 1];
        if (lastPart && lastPart.type === 'text') {
          lastPart.text += delta;
        } else {
          message.contentParts.push({ type: 'text', text: delta });
        }
      }
    },
    APPEND_MESSAGE_REASONING(state, { messageId, delta }) {
      const message = state.messages.find((m) => m.id === messageId);
      if (message) {
        message.reasoning = (message.reasoning || '') + delta;
        message.reasoning_content = (message.reasoning_content || '') + delta;
      }
    },
    ADD_TOOL_CALL(state, { messageId, toolCall }) {
      const message = state.messages.find((m) => m.id === messageId);
      if (message) {
        if (!message.toolCalls) {
          message.toolCalls = [];
        }
        // Avoid adding duplicates
        if (!message.toolCalls.some((tc) => tc.id === toolCall.id)) {
          message.toolCalls.push(toolCall);
          // Track content parts for interleaved rendering
          if (!message.contentParts) message.contentParts = [];
          message.contentParts.push({ type: 'tool_call', toolCallId: toolCall.id });
        }
      }
    },
    UPDATE_TOOL_CALL_RESULT(state, { messageId, toolCallId, result, error, status }) {
      // Search by messageId first, then fall back to scanning all messages
      let message = messageId ? state.messages.find((m) => m.id === messageId) : null;

      if (!message) {
        for (const msg of state.messages) {
          if (msg.toolCalls && msg.toolCalls.some(tc => tc.id === toolCallId)) {
            message = msg;
            break;
          }
        }
      }

      if (message && message.toolCalls) {
        const toolCallIndex = message.toolCalls.findIndex((tc) => tc.id === toolCallId);
        if (toolCallIndex !== -1) {
          // Use array splice to ensure Vue reactivity triggers
          const toolCall = message.toolCalls[toolCallIndex];
          const updatedToolCall = {
            ...toolCall,
            result: result,
            error: error,
            ...(status && { status: status }),
          };
          message.toolCalls.splice(toolCallIndex, 1, updatedToolCall);
        }
      }
    },
    RESET_CHAT(state) {
      // Abort any active stream before resetting
      if (state.streamAbortController) {
        try { state.streamAbortController.abort(); } catch (e) { /* already aborted */ }
        state.streamAbortController = null;
      }
      if (state.streamReader) {
        try { state.streamReader.cancel(); } catch (e) { /* already cancelled */ }
        state.streamReader = null;
      }

      state.activeStreamId = null;
      state.isStreaming = false;
      state.isRemoteStreaming = false;
      state.currentConversationId = null;
      state.activeAsyncTools = new Map();
      state.imageCache = new Map();

      // Clear current agent context to prevent stale agent names in outputs
      state.currentAgentId = null;
      state.currentAgentName = null;
      state.currentAgentAvatar = null;

      // Clear ChatWindow maps to prevent memory leaks
      if (state.mainChatWindow) {
        state.mainChatWindow.messages.clear();
        state.mainChatWindow.threads.clear();
      }

      // Clear autosave state
      if (state.autosaveDebounceTimer) {
        clearTimeout(state.autosaveDebounceTimer);
      }
      state.savedOutputId = null;
      state.savedOutputTitle = null;
      state.lastSaveTimestamp = null;
      state.isSaving = false;
      state.saveStatus = null;
      state.autosaveDebounceTimer = null;

      // If there's an active conversation slot, reset it and re-sync the mirror
      // so state.messages and conv.messages stay the same reference.
      if (state.activeConversationId && state.conversations[state.activeConversationId]) {
        const conv = state.conversations[state.activeConversationId];
        // Abort conversation-scoped stream resources
        if (conv.streamAbortController) {
          try { conv.streamAbortController.abort(); } catch (e) { /* already aborted */ }
          conv.streamAbortController = null;
        }
        if (conv.streamReader) {
          try { conv.streamReader.cancel(); } catch (e) { /* already cancelled */ }
          conv.streamReader = null;
        }
        conv.messages.splice(0);
        conv.isStreaming = false;
        conv.isRemoteStreaming = false;
        conv.activeAsyncTools = new Map();
        conv.imageCache = new Map();
        conv.dataCache = new Map();
        conv.savedOutputId = null;
        conv.savedOutputTitle = null;
        conv.isSaving = false;
        conv.saveStatus = null;
        conv.agentId = null;
        conv.agentName = null;
        conv.agentAvatar = null;
        if (conv.autosaveDebounceTimer) {
          clearTimeout(conv.autosaveDebounceTimer);
          conv.autosaveDebounceTimer = null;
        }
        // Re-sync: state.messages points to the conv's (now-empty) array
        state.messages = conv.messages;
      } else {
        state.messages = [];
      }
    },

    /**
     * Forget every conversation this signed-in account had open.
     *
     * RESET_CHAT only empties the conversation on screen. When the SESSION ends
     * (sign-out, or signing in as another account) everything in this module
     * belongs to the account that just left: every background conversation,
     * the agent caches, and the per-conversation skill/goal/AI bindings. They
     * used to survive, so the next account opened onto the previous account's
     * chat.
     *
     * Not the generic withUserScopedReset: this state holds live streams and
     * timers that must be stopped, not just dropped, and component-owned
     * subscriptions (`streamEventCallbacks`) that a kept-alive Chat screen
     * registered once and will not register again. store/chatSessionReset.spec.js
     * names exactly what survives and fails if a new state field is neither
     * reset here nor listed there.
     */
    RESET_FOR_SESSION_END(state) {
      const stopLiveWork = (holder) => {
        if (!holder) return;
        if (holder.streamAbortController) {
          try { holder.streamAbortController.abort(); } catch (e) { /* already aborted */ }
          holder.streamAbortController = null;
        }
        if (holder.streamReader) {
          try { holder.streamReader.cancel(); } catch (e) { /* already cancelled */ }
          holder.streamReader = null;
        }
        if (holder.autosaveDebounceTimer) {
          clearTimeout(holder.autosaveDebounceTimer);
          holder.autosaveDebounceTimer = null;
        }
      };
      stopLiveWork(state);
      for (const conv of Object.values(state.conversations || {})) stopLiveWork(conv);

      if (state.mainChatWindow) {
        state.mainChatWindow.messages.clear();
        state.mainChatWindow.threads.clear();
      }

      Object.assign(state, {
        activeStreamId: null,
        activeStream: null,
        streamReader: null,
        streamAbortController: null,
        isStreaming: false,
        isRemoteStreaming: false,
        pendingSteer: '',
        messageCount: 0,
        messages: [],
        currentConversationId: null,
        activeAsyncTools: new Map(),
        imageCache: new Map(),
        dataCache: new Map(),
        savedOutputId: null,
        savedOutputTitle: null,
        lastSaveTimestamp: null,
        isSaving: false,
        saveStatus: null,
        autosaveDebounceTimer: null,
        currentAgentId: null,
        currentAgentName: null,
        currentAgentAvatar: null,
        agentConversations: {},
        conversations: {},
        activeConversationId: null,
        savedMainConversationId: null,
        activeSkillByConv: {},
        activeGoalByConv: {},
        aiByConv: {},
        routingModeByConv: {},
        goalCreateMode: false,
      });
    },

    /**
     * Prepare state for a new chat without aborting background streams.
     * Used by "New Chat" so existing conversations keep streaming.
     */
    PREPARE_NEW_CHAT(state) {
      // Clear global mirror state (will be overwritten by syncMirror on SET_ACTIVE_CONVERSATION)
      state.activeStreamId = null;

      // Clear ChatWindow maps for the new chat UI
      if (state.mainChatWindow) {
        state.mainChatWindow.messages.clear();
        state.mainChatWindow.threads.clear();
      }
    },
    ADD_IMAGE_TO_CACHE(state, { imageId, imageData, toolCallId, messageId, index }) {
      // LRU eviction - remove oldest entries if cache is full
      if (state.imageCache.size >= MAX_IMAGE_CACHE) {
        const oldestKey = state.imageCache.keys().next().value;
        state.imageCache.delete(oldestKey);
      }
      state.imageCache.set(imageId, {
        data: imageData,
        toolCallId: toolCallId,
        messageId: messageId,
        index: index,
      });
    },
    ADD_DATA_TO_CACHE(state, { dataId, fullContent, toolCallId, messageId, size, path }) {
      // LRU eviction - remove oldest entries if cache is full
      if (state.dataCache.size >= MAX_DATA_CACHE) {
        const oldestKey = state.dataCache.keys().next().value;
        state.dataCache.delete(oldestKey);
      }
      state.dataCache.set(dataId, {
        content: fullContent,
        toolCallId: toolCallId,
        messageId: messageId,
        size: size,
        path: path,
      });
    },
    RECEIVE_MESSAGE(state, { id, sender, content, timestamp }) {
      const message = new Message(id, sender, content, timestamp);
      state.mainChatWindow.receiveMessage(message);
    },
    CREATE_THREAD(state, messageId) {
      state.mainChatWindow.createThread(messageId);
    },
    ADD_MESSAGE_TO_THREAD(state, { threadId, id, sender, content, timestamp }) {
      const message = new Message(id, sender, content, timestamp);
      state.mainChatWindow.threads.get(threadId)?.addMessage(message);
    },
    INCREMENT_MESSAGE_COUNT(state) {
      state.messageCount += 1;
    },
    SET_SAVED_OUTPUT_ID(state, id) {
      state.savedOutputId = id;
    },
    SET_LAST_SAVE_TIMESTAMP(state, timestamp) {
      state.lastSaveTimestamp = timestamp;
    },
    SET_IS_SAVING(state, value) {
      state.isSaving = value;
    },
    SET_SAVE_STATUS(state, status) {
      state.saveStatus = status;
    },
    SET_AUTOSAVE_ENABLED(state, value) {
      state.autosaveEnabled = value;
    },
    SET_AUTOSAVE_DEBOUNCE_TIMER(state, timer) {
      state.autosaveDebounceTimer = timer;
    },
    CLEAR_AUTOSAVE_STATE(state) {
      state.savedOutputId = null;
      state.savedOutputTitle = null;
      state.lastSaveTimestamp = null;
      state.isSaving = false;
      state.saveStatus = null;
      if (state.autosaveDebounceTimer) {
        clearTimeout(state.autosaveDebounceTimer);
        state.autosaveDebounceTimer = null;
      }
    },
    // Agent chat mutations
    SET_CURRENT_AGENT(state, { agentId, agentName, agentAvatar }) {
      state.currentAgentId = agentId;
      state.currentAgentName = agentName || null;
      state.currentAgentAvatar = agentAvatar || null;
    },
    CLEAR_CURRENT_AGENT(state) {
      state.currentAgentId = null;
      state.currentAgentName = null;
      state.currentAgentAvatar = null;
    },
    SAVE_AGENT_CONVERSATION(state, { agentId }) {
      if (!agentId) return;

      // Read the AGENT'S OWN slot, never the flat mirror. The mirror follows
      // activeConversationId, so whenever that had drifted this cached some
      // OTHER conversation's messages under this agent's key — and handed them
      // back on the next switch, as that agent's history.
      const convId = findAgentConversationId(state.conversations, agentId);
      const conv = convId ? state.conversations[convId] : null;
      if (!conv || conv.messages.length === 0) return;

      // LRU eviction - remove oldest agent conversation if cache is full
      const conversationKeys = Object.keys(state.agentConversations);
      if (conversationKeys.length >= MAX_AGENT_CONVERSATIONS) {
        // Remove the oldest (first) conversation
        delete state.agentConversations[conversationKeys[0]];
      }
      state.agentConversations[agentId] = {
        messages: [...conv.messages],
        conversationId: conv.conversationId,
        savedOutputId: conv.savedOutputId,
        imageCache: new Map(conv.imageCache),
        dataCache: new Map(conv.dataCache),
      };
    },
    LOAD_AGENT_CONVERSATION(state, { agentId }) {
      // Load conversation from agent cache
      const cached = state.agentConversations[agentId];
      if (cached) {
        state.messages = [...cached.messages];
        state.currentConversationId = cached.conversationId;
        state.savedOutputId = cached.savedOutputId;
        if (cached.imageCache) {
          state.imageCache = new Map(cached.imageCache);
        }
        if (cached.dataCache) {
          state.dataCache = new Map(cached.dataCache);
        }
      } else {
        // No cached conversation - start fresh
        state.messages = [];
        state.currentConversationId = null;
        state.savedOutputId = null;
        state.imageCache.clear();
        state.dataCache.clear();
      }
    },
    CLEAR_AGENT_CONVERSATION(state, { agentId }) {
      if (agentId && state.agentConversations[agentId]) {
        delete state.agentConversations[agentId];
      }
    },

    // ============================================
    // SCOPED MUTATIONS (per-conversation)
    // ============================================

};
