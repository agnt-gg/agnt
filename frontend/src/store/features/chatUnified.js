import { EMPTY_DATA_CACHE, EMPTY_IMAGE_CACHE, LEGACY_KEYS, MAX_DATA_CACHE, MAX_IMAGE_CACHE, STORAGE_KEY, blankConversation, clearPersistedConversationStorage, ensureChannel, flushPersist, generateMessageId, loadPersisted, migrateLegacyChannel, persistConversations, persistNow, persistState, reclaimSplitKeys } from './chatUnifiedHelpers.js';
import { editableReplyId, applyReplyEdit } from '@/services/assistantReplyEdit.js';
import { remainingSteer, applySteerToTranscript, captureReplaySteers, restoreReplaySteers, repairLegacySteerReplayBlocks } from '@/services/steeredTranscript.js';
import { normalizeStoredSuggestions, suggestionsFor } from '@/services/conversationSuggestions.js';
import { chatUnifiedActions } from './chatUnifiedActions.js';
export { reclaimSplitKeys } from './chatUnifiedHelpers.js';
export { handleStreamEvent } from './chatUnifiedStreamEvents.js';

export default {
  namespaced: true,
  state: {
    conversations: reclaimSplitKeys(loadPersisted()),
    streamingChannels: {},          // channelKey → boolean
    loadingSuggestionsChannels: {}, // channelKey → boolean
    expandedToolCalls: {},          // channelKey → { messageId: number[] }
    runningToolCalls: {},           // channelKey → { 'msgId-toolCallId': true }
    messageStates: {},              // channelKey → { messageId: status }
    abortControllers: {},           // channelKey → AbortController
    pendingSteers: {},              // channelKey → string (mid-run steer awaiting drain)
    imageCaches: {},                // channelKey → Map(imageId → { data, ... })  [never persisted]
    dataCaches: {},                 // channelKey → Map(dataId → { content, ... }) [never persisted]
    _migrated: {},                  // channelKey → boolean
  },

  mutations: {
    SET_CONVERSATION(state, { channelKey, conversation }) {
      state.conversations[channelKey] = {
        ...blankConversation(),
        ...conversation,
        // Validated at the door: only an anchored set is ever stored.
        suggestions: normalizeStoredSuggestions(conversation?.suggestions),
      };
      persistConversations(state.conversations);
    },
    INITIALIZE_CHANNEL(state, { channelKey, welcomeMessage }) {
      migrateLegacyChannel(state, channelKey);
      if (!state.conversations[channelKey]) {
        state.conversations[channelKey] = blankConversation();
        if (welcomeMessage) {
          state.conversations[channelKey].messages = [welcomeMessage];
        }
        persistConversations(state.conversations);
      }
    },
    APPLY_STEER(state, { channelKey, event }) {
      ensureChannel(state, channelKey);
      applySteerToTranscript(state.conversations[channelKey].messages, event, { fallbackId: generateMessageId(channelKey) });
      state.conversations[channelKey].lastUpdate = Date.now();
      persistConversations(state.conversations);
    },
    ADD_MESSAGE(state, { channelKey, message }) {
      ensureChannel(state, channelKey);
      state.conversations[channelKey].messages.push(message);
      if (message.role === 'assistant' && state.conversations[channelKey].replaySteers) {
        restoreReplaySteers(state.conversations[channelKey].messages, state.conversations[channelKey].replaySteers, message.id);
      }
      state.conversations[channelKey].lastUpdate = Date.now();
      persistConversations(state.conversations);
    },
    UPDATE_MESSAGE_CONTENT(state, { channelKey, messageId, content }) {
      const conv = state.conversations[channelKey];
      if (!conv) return;
      const message = conv.messages.find((m) => m.id === messageId);
      if (message) {
        message.content = content;
        persistConversations(state.conversations);
      }
    },
    /**
     * Silently replace the closing text of the latest assistant reply
     * (assistantReplyEdit.js). Re-checks editability so a reply that has
     * since stopped being the latest can never be edited.
     */
    EDIT_LAST_REPLY(state, { channelKey, messageId, content }) {
      const conv = state.conversations[channelKey];
      if (!conv || editableReplyId(conv.messages) !== messageId) return;
      applyReplyEdit(conv.messages.find((m) => m.id === messageId), content);
      conv.lastUpdate = Date.now();
      persistConversations(state.conversations);
    },
    /** Adds one label under a message, once. */
    ADD_MESSAGE_METADATA(state, { channelKey, messageId, tag }) {
      const message = state.conversations[channelKey]?.messages.find((m) => m.id === messageId);
      if (!message || !tag) return;
      const tags = Array.isArray(message.metadata) ? message.metadata : [];
      if (!tags.includes(tag)) message.metadata = [...tags, tag];
    },
    APPEND_MESSAGE_CONTENT(state, { channelKey, messageId, delta }) {
      const conv = state.conversations[channelKey];
      if (!conv) return;
      const message = conv.messages.find((m) => m.id === messageId);
      if (!message) return;
      message.content = (message.content || '') + delta;
      if (!message.contentParts) message.contentParts = [];
      const lastPart = message.contentParts[message.contentParts.length - 1];
      if (lastPart && lastPart.type === 'text') {
        lastPart.text += delta;
      } else {
        message.contentParts.push({ type: 'text', text: delta });
      }
      // This was the ONLY mutation that changed a message without marking the
      // store dirty — and it is the one that carries the assistant's actual
      // words. Streamed text therefore never reached localStorage until the
      // turn's final event, so a refresh mid-answer persisted an empty string.
      // persistConversations is debounced (600ms, 5s hard cap), so appending
      // here costs one timer reset per token, not one serialize per token.
      persistConversations(state.conversations);
    },
    /**
     * Drop everything from the first locally-held message that the server is
     * about to replay. Everything after that point belongs to the same turn
     * (assistant output, and any steer bubbles interleaved with it), so the
     * replay rebuilds it exactly.
     *
     * No match means this tab holds nothing from the turn — nothing to drop.
     */
    TRUNCATE_FROM_REPLAYED_IDS(state, { channelKey, ids, preserveSteers = false }) {
      const conv = state.conversations[channelKey];
      if (!conv || !Array.isArray(ids) || ids.length === 0) return;
      const replayed = new Set(ids);
      const firstIdx = conv.messages.findIndex((m) => replayed.has(m.id));
      if (firstIdx === -1) return;
      conv.replaySteers = preserveSteers ? captureReplaySteers(repairLegacySteerReplayBlocks(conv.messages), firstIdx) : null;
      conv.messages = conv.messages.slice(0, firstIdx);
      conv.lastUpdate = Date.now();
      persistConversations(state.conversations);
    },
    /**
     * Append a user message only if it isn't already the latest one. Used when
     * reattaching to a turn whose user bubble may or may not exist locally,
     * depending on how much of the snapshot survived.
     */
    ENSURE_USER_MESSAGE(state, { channelKey, content, message, matchById = false }) {
      if (!content) return;
      ensureChannel(state, channelKey);
      const messages = state.conversations[channelKey].messages;
      // matchById: the server named the bubble, so the id alone decides — the
      // same text under another id is an EARLIER turn, not this one. Without
      // it (a server that predates the id) the newest user text is compared.
      if (matchById) {
        if (messages.some((m) => m.id === message.id)) return;
        messages.push(message);
        state.conversations[channelKey].lastUpdate = Date.now();
        persistConversations(state.conversations);
        return;
      }
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'user') {
          if (messages[i].content === content) return;
          break;
        }
      }
      messages.push(message);
      state.conversations[channelKey].lastUpdate = Date.now();
      persistConversations(state.conversations);
    },
    ADD_TOOL_CALL(state, { channelKey, messageId, toolCall }) {
      const conv = state.conversations[channelKey];
      if (!conv) return;
      const message = conv.messages.find((m) => m.id === messageId);
      if (!message) return;
      if (!message.toolCalls) message.toolCalls = [];
      if (message.toolCalls.some((tc) => tc.id === toolCall.id)) return;
      message.toolCalls.push(toolCall);
      if (!message.contentParts) message.contentParts = [];
      message.contentParts.push({ type: 'tool_call', toolCallId: toolCall.id });
      persistConversations(state.conversations);
    },
    UPDATE_TOOL_CALL_RESULT(state, { channelKey, messageId, toolCallId, result, error }) {
      const conv = state.conversations[channelKey];
      if (!conv) return;
      const message = conv.messages.find((m) => m.id === messageId);
      if (!message || !message.toolCalls) return;
      const toolCall = message.toolCalls.find((tc) => tc.id === toolCallId);
      if (!toolCall) return;
      toolCall.result = result;
      toolCall.error = error;
      persistConversations(state.conversations);
    },
    SET_CONVERSATION_ID(state, { channelKey, conversationId }) {
      ensureChannel(state, channelKey);
      state.conversations[channelKey].conversationId = conversationId;
      persistConversations(state.conversations);
    },
    SET_SAVED_OUTPUT_ID(state, { channelKey, outputId }) {
      ensureChannel(state, channelKey);
      state.conversations[channelKey].savedOutputId = outputId;
      persistConversations(state.conversations);
    },
    SET_SAVED_CONTENT_HASH(state, { channelKey, contentHash }) {
      ensureChannel(state, channelKey);
      state.conversations[channelKey].savedContentHash = contentHash || null;
      persistConversations(state.conversations);
    },
    /** Store an anchored set (`{ items, anchor }`); anything else clears. */
    SET_SUGGESTIONS(state, { channelKey, suggestions }) {
      ensureChannel(state, channelKey);
      state.conversations[channelKey].suggestions = normalizeStoredSuggestions(suggestions);
      state.conversations[channelKey].lastUpdate = Date.now();
      persistConversations(state.conversations);
    },
    CLEAR_CONVERSATION(state, { channelKey, welcomeMessage }) {
      if (state.conversations[channelKey]) {
        state.conversations[channelKey].messages = welcomeMessage ? [welcomeMessage] : [];
        state.conversations[channelKey].conversationId = null;
        state.conversations[channelKey].suggestions = null;
        state.conversations[channelKey].lastUpdate = Date.now();
      } else if (welcomeMessage) {
        state.conversations[channelKey] = { ...blankConversation(), messages: [welcomeMessage] };
      }
      delete state.expandedToolCalls[channelKey];
      delete state.runningToolCalls[channelKey];
      delete state.messageStates[channelKey];
      persistConversations(state.conversations);
    },
    SET_STREAMING(state, { channelKey, isStreaming }) {
      if (isStreaming) state.streamingChannels[channelKey] = true;
      else {
        delete state.streamingChannels[channelKey];
        // PRD-058: end of a stream is a durability boundary — flush any
        // debounced persist so the completed turn hits localStorage now.
        flushPersist();
      }
    },
    SET_LOADING_SUGGESTIONS(state, { channelKey, isLoading }) {
      if (isLoading) state.loadingSuggestionsChannels[channelKey] = true;
      else delete state.loadingSuggestionsChannels[channelKey];
    },
    SET_EXPANDED_TOOL_CALLS(state, { channelKey, messageId, expandedIndexes }) {
      if (!state.expandedToolCalls[channelKey]) state.expandedToolCalls[channelKey] = {};
      state.expandedToolCalls[channelKey][messageId] = expandedIndexes;
    },
    SET_RUNNING_TOOL(state, { channelKey, messageId, toolCallId, running }) {
      if (!state.runningToolCalls[channelKey]) state.runningToolCalls[channelKey] = {};
      const key = `${messageId}-${toolCallId}`;
      if (running) state.runningToolCalls[channelKey][key] = true;
      else delete state.runningToolCalls[channelKey][key];
    },
    SET_MESSAGE_STATE(state, { channelKey, messageId, status }) {
      if (!state.messageStates[channelKey]) state.messageStates[channelKey] = {};
      if (status) state.messageStates[channelKey][messageId] = status;
      else delete state.messageStates[channelKey][messageId];
    },
    /**
     * Wipe all in-flight UI state for a channel — used by stopStream so
     * "Annie is thinking…" and tool spinners don't outlive an aborted stream.
     */
    CLEAR_CHANNEL_TRANSIENT_STATE(state, { channelKey }) {
      delete state.runningToolCalls[channelKey];
      delete state.messageStates[channelKey];
    },
    TRUNCATE_FROM(state, { channelKey, messageId }) {
      const conv = state.conversations[channelKey];
      if (!conv) return;
      const idx = conv.messages.findIndex((m) => m.id === messageId);
      if (idx === -1) return;
      conv.messages = conv.messages.slice(0, idx);
      conv.lastUpdate = Date.now();
      persistConversations(state.conversations);
    },
    MIGRATE_CHANNEL_KEY(state, { fromChannelKey, toChannelKey }) {
      if (fromChannelKey === toChannelKey) return;
      if (state.conversations[fromChannelKey]) {
        state.conversations[toChannelKey] = state.conversations[fromChannelKey];
        delete state.conversations[fromChannelKey];
      }
      for (const map of [state.expandedToolCalls, state.runningToolCalls, state.messageStates, state.imageCaches, state.dataCaches]) {
        if (map[fromChannelKey]) {
          map[toChannelKey] = map[fromChannelKey];
          delete map[fromChannelKey];
        }
      }
      persistConversations(state.conversations);
    },
    REGISTER_ABORT_CONTROLLER(state, { channelKey, controller }) {
      state.abortControllers[channelKey] = controller;
    },
    CLEAR_ABORT_CONTROLLER(state, { channelKey }) {
      delete state.abortControllers[channelKey];
    },
    SET_PENDING_STEER(state, { channelKey, content }) {
      // Append rather than replace — multiple steers within one round all
      // count and get drained together at the next seam.
      const prev = state.pendingSteers[channelKey];
      state.pendingSteers[channelKey] = prev ? `${prev}\n${content}` : content;
    },
    CLEAR_PENDING_STEER(state, { channelKey, delivered }) {
      const pending = remainingSteer(state.pendingSteers[channelKey], delivered);
      if (pending) state.pendingSteers[channelKey] = pending;
      else delete state.pendingSteers[channelKey];
    },
    ADD_IMAGE_TO_CACHE(state, { channelKey, imageId, imageData, toolCallId, messageId, index }) {
      if (!imageId || !imageData) return;
      if (!state.imageCaches[channelKey]) state.imageCaches[channelKey] = new Map();
      const cache = state.imageCaches[channelKey];
      // LRU eviction — Map preserves insertion order, so the first key is oldest.
      if (cache.size >= MAX_IMAGE_CACHE) {
        cache.delete(cache.keys().next().value);
      }
      cache.set(imageId, { data: imageData, toolCallId, messageId, index });
    },
    ADD_DATA_TO_CACHE(state, { channelKey, dataId, fullContent, toolCallId, messageId, size, path }) {
      if (!dataId || fullContent === undefined || fullContent === null) return;
      if (!state.dataCaches[channelKey]) state.dataCaches[channelKey] = new Map();
      const cache = state.dataCaches[channelKey];
      if (cache.size >= MAX_DATA_CACHE) {
        cache.delete(cache.keys().next().value);
      }
      // Key name must stay `content` — MessageItem reads cached.content.
      cache.set(dataId, { content: fullContent, toolCallId, messageId, size, path });
    },
    /**
     * Forget every channel's transcript when the signed-in account changes.
     *
     * This store is ONE localStorage key for the whole browser, not one per
     * account, so without this the next account to sign in rehydrates the
     * previous account's chats. The queued debounced write goes first: it holds
     * the old transcripts and would otherwise land after the clear.
     *
     * The legacy per-page keys go too: they are read only to migrate into an
     * EMPTY channel, which after this clear is every channel — so leaving them
     * would hand the next account the previous account's old chats on the next
     * load. `_migrated` is kept; it only records reads made this page-load.
     */
    RESET_FOR_SESSION_END(state) {
      for (const controller of Object.values(state.abortControllers || {})) {
        try { controller?.abort?.(); } catch (e) { /* already aborted */ }
      }
      persistState.pendingConversations = null;
      persistState.firstPendingAt = 0;
      if (persistState.persistTimer) {
        clearTimeout(persistState.persistTimer);
        persistState.persistTimer = null;
      }
      try {
        clearPersistedConversationStorage();
      } catch (e) {
        console.warn('[chatUnified] could not clear the previous account\'s cached chats:', e);
      }
      Object.assign(state, {
        conversations: {},
        streamingChannels: {},
        loadingSuggestionsChannels: {},
        expandedToolCalls: {},
        runningToolCalls: {},
        messageStates: {},
        abortControllers: {},
        pendingSteers: {},
        imageCaches: {},
        dataCaches: {},
      });
    },
    PERSIST_CONVERSATIONS(state) {
      // Explicit persistence request — write through immediately (PRD-058).
      persistState.pendingConversations = null;
      persistState.firstPendingAt = 0;
      if (persistState.persistTimer) {
        clearTimeout(persistState.persistTimer);
        persistState.persistTimer = null;
      }
      persistNow(state.conversations);
    },
  },

  getters: {
    getConversation: (state) => (channelKey) =>
      state.conversations[channelKey] || blankConversation(),
    getMessages: (state) => (channelKey) =>
      state.conversations[channelKey]?.messages || [],
    getFormattedMessages: (state) => (channelKey) => {
      const conv = state.conversations[channelKey];
      if (!conv) return [];
      const expanded = state.expandedToolCalls[channelKey] || {};
      return conv.messages.map((message) => ({
        ...message,
        expandedToolCalls: expanded[message.id] || [],
      }));
    },
    getConversationId: (state) => (channelKey) =>
      state.conversations[channelKey]?.conversationId || null,
    // Only the channel's CURRENT conversation's set, and only while it still
    // answers that conversation's latest user turn.
    getSuggestions: (state) => (channelKey) => {
      const conv = state.conversations[channelKey];
      return conv ? suggestionsFor(conv.suggestions, conv.messages) : [];
    },
    isStreaming: (state) => (channelKey) => !!state.streamingChannels[channelKey],
    isLoadingSuggestions: (state) => (channelKey) =>
      !!state.loadingSuggestionsChannels[channelKey],
    pendingSteer: (state) => (channelKey) => state.pendingSteers[channelKey] || '',
    // Returns a shared empty Map when a channel has no images yet, so the
    // identity stays stable across renders instead of invalidating watchers.
    getImageCache: (state) => (channelKey) =>
      state.imageCaches[channelKey] || EMPTY_IMAGE_CACHE,
    getDataCache: (state) => (channelKey) =>
      state.dataCaches[channelKey] || EMPTY_DATA_CACHE,
    getMessageStatus: (state) => (channelKey, messageId) =>
      state.messageStates[channelKey]?.[messageId] || null,
    getRunningToolsForMessage: (state) => (channelKey, messageId) => {
      const map = state.runningToolCalls[channelKey] || {};
      return Object.keys(map)
        .filter((k) => k.startsWith(`${messageId}-`))
        .map((k) => k.split('-').slice(1).join('-'));
    },
  },

  actions: chatUnifiedActions,
};
