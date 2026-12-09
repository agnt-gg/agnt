import { editableReplyId, applyReplyEdit } from '@/services/assistantReplyEdit.js';
import { reduceConversationWork } from '@/services/conversationWorkState.js';
import { applySteerToTranscript, repairLegacySteerReplayBlocks, captureReplaySteers, restoreReplaySteers } from '@/services/steeredTranscript.js';
import { renameScrollPosition } from '@/services/chatScrollPositions.js';
import { healStaleToolCalls, settleOpenToolCalls } from '@/utils/toolCallSettlement.js';
import { MAX_IMAGE_CACHE, MAX_DATA_CACHE, MAX_CONVERSATIONS, createConversationState, LIVE_RUNS_KEPT, syncMirror } from './chatHelpers.js';

export const chatScopedMutations = {
    ENSURE_CONVERSATION(state, conversationId) {
      if (!state.conversations[conversationId]) {
        // Evict oldest non-active, non-streaming conversation if at capacity
        const keys = Object.keys(state.conversations);
        if (keys.length >= MAX_CONVERSATIONS) {
          const evictable = keys
            // A conversation awaiting a replay is as live as a streaming one:
            // evicting it aborts the reattach and drops the turn on the floor.
            .filter(id => id !== state.activeConversationId
              && !state.conversations[id].isStreaming
              && !state.conversations[id].isReattaching)
            .sort((a, b) => {
              const aLast = state.conversations[a].messages.at(-1)?.timestamp || 0;
              const bLast = state.conversations[b].messages.at(-1)?.timestamp || 0;
              return aLast - bLast;
            });
          if (evictable.length > 0) {
            const victim = state.conversations[evictable[0]];
            if (victim.autosaveDebounceTimer) clearTimeout(victim.autosaveDebounceTimer);
            if (victim.streamAbortController) victim.streamAbortController.abort();
            delete state.conversations[evictable[0]];
          }
        }
        // Use spread to ensure Vue reactivity tracks the new key
        state.conversations = { ...state.conversations, [conversationId]: createConversationState(conversationId) };
      }
    },

    SET_ACTIVE_CONVERSATION(state, conversationId) {
      state.activeConversationId = conversationId;
      const conv = state.conversations[conversationId];
      if (conv) {
        syncMirror(state, conv);
      }
    },

    MIGRATE_CONVERSATION_ID(state, { oldId, newId }) {
      const conv = state.conversations[oldId];
      if (!conv) return;
      conv.conversationId = newId;
      // Replace the whole object so Vue picks up the key change
      const updated = { ...state.conversations, [newId]: conv };
      delete updated[oldId];
      state.conversations = updated;
      if (state.activeConversationId === oldId) {
        state.activeConversationId = newId;
        state.currentConversationId = newId;
      }
    },

    /**
     * Claim a conversation for an in-flight reattach.
     *
     * Kept separate from SCOPED_SET_STREAMING because it means something
     * different to the UI: the spinner tracks "the server is sending", while
     * this tracks "we have committed to a replay, so nothing else may write
     * here". Conflating them would either flash a spinner on every idle boot or
     * reopen the double-apply window.
     */
    SCOPED_SET_REATTACHING(state, { conversationId, value }) {
      const conv = state.conversations[conversationId];
      if (conv) conv.isReattaching = value;
    },

    /** A run this conversation's stream just announced. Upserts by id. */
    SCOPED_RUN_STARTED(state, { conversationId, executionId, agentName, startedAt }) {
      const conv = state.conversations[conversationId];
      if (!conv || !executionId) return;
      const runs = Array.isArray(conv.liveRuns) ? conv.liveRuns : [];
      const idx = runs.findIndex((r) => r.executionId === executionId);
      const run = {
        executionId,
        agentName: agentName || (idx >= 0 ? runs[idx].agentName : null) || null,
        status: 'running',
        startedAt: idx >= 0 ? runs[idx].startedAt : (startedAt || Date.now()),
        endedAt: null,
      };
      const next = idx >= 0 ? runs.map((r, i) => (i === idx ? run : r)) : [...runs, run];
      conv.liveRuns = next.length > LIVE_RUNS_KEPT ? next.slice(next.length - LIVE_RUNS_KEPT) : next;
    },

    /** The stream reported the run's end, with the status the server wrote. */
    SCOPED_RUN_ENDED(state, { conversationId, executionId, status, endedAt }) {
      const conv = state.conversations[conversationId];
      if (!conv || !executionId || !Array.isArray(conv.liveRuns)) return;
      conv.liveRuns = conv.liveRuns.map((r) =>
        r.executionId === executionId ? { ...r, status: status || 'completed', endedAt: endedAt || Date.now() } : r,
      );
    },

    SCOPED_SET_WORK_STATE(state, { conversationId, event }) {
      const conversation = state.conversations[conversationId];
      if (conversation) conversation.workState = reduceConversationWork(conversation.workState || null, event);
    },

    SCOPED_SET_STREAMING(state, { conversationId, value }) {
      const conv = state.conversations[conversationId];
      if (conv) {
        conv.isStreaming = value;
        if (state.activeConversationId === conversationId) {
          state.isStreaming = value;
        }
        // Same reasoning as the tool-call settlement below: once the stream
        // is over no `agent_execution_completed` can arrive, so a run still
        // marked running here would be shown as "working" forever. The
        // server's own finally block has already closed the row.
        if (!value && Array.isArray(conv.liveRuns) && conv.liveRuns.some((r) => r.status === 'running')) {
          const now = Date.now();
          conv.liveRuns = conv.liveRuns.map((r) => (r.status === 'running' ? { ...r, status: 'completed', endedAt: now } : r));
        }
        // Stream ended (completion, Stop, or a dropped socket): no result can
        // arrive any more, so every open tool call is settled as interrupted
        // NOW, before the completion autosave writes the message. Without
        // this the absence of a result rendered as a spinner forever — on
        // one real conversation 709 of 1,087 calls. See toolCallSettlement.js.
        if (!value) {
          for (let i = conv.messages.length - 1; i >= 0; i--) {
            const m = conv.messages[i];
            if (m?.role !== 'assistant' || !Array.isArray(m.toolCalls) || !m.toolCalls.length) continue;
            const { toolCalls, changed } = settleOpenToolCalls(m.toolCalls);
            if (changed) conv.messages.splice(i, 1, { ...m, toolCalls });
            break; // only the most recent assistant message can be live
          }
        }
        // Unread is no longer marked here: the stream's completion autosave
        // bumps updated_at server-side, and the sidebar derives unread from
        // updated_at > last_read_at. No event bookkeeping needed.
      }
    },

    SCOPED_SET_REMOTE_STREAMING(state, { conversationId, value }) {
      const conv = state.conversations[conversationId];
      if (conv) {
        conv.isRemoteStreaming = value;
        if (state.activeConversationId === conversationId) {
          state.isRemoteStreaming = value;
        }
      }
    },

    SCOPED_APPLY_STEER(state, { conversationId, event }) {
      const conversation = state.conversations[conversationId];
      if (conversation) applySteerToTranscript(conversation.messages, event);
    },

    SCOPED_ADD_MESSAGE(state, { conversationId, message }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      if (message && message.role && message.content !== undefined) {
        /**
         * AN ID THIS SLOT ALREADY HOLDS IS A REPEAT, NOT A MESSAGE.
         *
         * Three deliverers can hand this mutation the same assistant message
         * — the live SSE stream, a reattach replay, and the socket mirror —
         * and all three carry the same assistantMessageId. Identity stamping
         * keeps them apart at the door, but any path that arrives unlabelled
         * used to mint a second, empty copy of a message that was already
         * streaming (observed live: same id twice in one saved transcript,
         * one garbled by both writers, one blank). A fresh message always
         * carries a fresh id, so refusing a repeat cannot lose real content.
         * Messages with no id at all are never treated as repeats.
         */
        if (message.id && conv.messages.some((m) => m.id === message.id)) return;
        conv.messages.push(message);
        if (message.role === 'assistant' && conv.replaySteers) {
          restoreReplaySteers(conv.messages, conv.replaySteers, message.id);
        }
        // Unread is no longer marked here — the autosave that follows an
        // assistant message bumps updated_at, and unread derives from that.
      }
      // Mirror is by reference, so no extra sync needed for messages array
    },

    /**
     * Drop everything from the first locally-held message that the server is
     * about to replay on reattach. Everything after that point belongs to the
     * same turn, so the replay rebuilds it exactly rather than duplicating it.
     */
    SCOPED_TRUNCATE_FROM_REPLAYED_IDS(state, { conversationId, ids, preserveSteers = false }) {
      const conv = state.conversations[conversationId];
      if (!conv || !Array.isArray(ids) || ids.length === 0) return;
      const replayed = new Set(ids);
      const firstIdx = conv.messages.findIndex((m) => replayed.has(m.id));
      if (firstIdx === -1) return;
      conv.replaySteers = preserveSteers ? captureReplaySteers(repairLegacySteerReplayBlocks(conv.messages), firstIdx) : null;
      conv.messages.splice(firstIdx, conv.messages.length - firstIdx);
    },

    SCOPED_SET_MESSAGES(state, { conversationId, messages }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      const filtered = repairLegacySteerReplayBlocks(messages.filter(msg => msg && msg.role && msg.content !== undefined));
      // Conversations saved before tool calls were settled on abort carry open
      // calls that will never resolve. Heal them on every load; the live
      // streaming message (if this load races one) is left alone.
      const liveMessageId = conv.isStreaming ? (filtered[filtered.length - 1]?.id ?? null) : null;
      conv.messages = healStaleToolCalls(filtered, { liveMessageId }).messages;
      if (state.activeConversationId === conversationId) {
        state.messages = conv.messages;
      }
    },

    /**
     * Remove all messages from a given message ID onward (inclusive).
     * Used for "edit and resend" — truncates conversation back to that point.
     */
    SCOPED_TRUNCATE_FROM(state, { conversationId, messageId }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      const idx = conv.messages.findIndex(m => m.id === messageId);
      if (idx !== -1) {
        conv.messages.splice(idx);
      }
      if (state.activeConversationId === conversationId) {
        state.messages = conv.messages;
      }
    },

    SCOPED_APPEND_MESSAGE_CONTENT(state, { conversationId, messageId, delta }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      const message = conv.messages.find(m => m.id === messageId);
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

    /** Adds one label under a message, once. */
    SCOPED_ADD_MESSAGE_METADATA(state, { conversationId, messageId, tag }) {
      const conv = state.conversations[conversationId];
      const message = conv?.messages.find(m => m.id === messageId);
      if (!message || !tag) return;
      const tags = Array.isArray(message.metadata) ? message.metadata : [];
      if (!tags.includes(tag)) message.metadata = [...tags, tag];
    },

    SCOPED_APPEND_MESSAGE_REASONING(state, { conversationId, messageId, delta }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      const message = conv.messages.find(m => m.id === messageId);
      if (message) {
        message.reasoning = (message.reasoning || '') + delta;
        message.reasoning_content = (message.reasoning_content || '') + delta;
      }
    },

    // Upsert by id. The same call arrives twice: `tool_pending` the moment the
    // model names the tool (no arguments yet), then `tool_start` once the
    // arguments have finished streaming. The first draws the card; the second
    // must fill that card in, never draw another. Only fields the update
    // actually carries are merged, so a later event with `args: undefined`
    // cannot erase arguments an earlier one delivered.
    SCOPED_ADD_TOOL_CALL(state, { conversationId, messageId, toolCall }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      const message = conv.messages.find(m => m.id === messageId);
      if (!message) return;
      if (!message.toolCalls) message.toolCalls = [];
      const idx = message.toolCalls.findIndex(tc => tc.id === toolCall.id);
      if (idx === -1) {
        message.toolCalls.push(toolCall);
        // Track content parts for interleaved rendering
        if (!message.contentParts) message.contentParts = [];
        message.contentParts.push({ type: 'tool_call', toolCallId: toolCall.id });
        return;
      }
      const merged = { ...message.toolCalls[idx] };
      for (const [key, value] of Object.entries(toolCall)) {
        if (value !== undefined) merged[key] = value;
      }
      // Replace rather than mutate: MessageItem recomputes its render
      // signature from these fields and memoises on object identity.
      message.toolCalls.splice(idx, 1, merged);
    },

    SCOPED_UPDATE_TOOL_CALL_RESULT(state, { conversationId, messageId, toolCallId, result, error, status }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      let message = messageId ? conv.messages.find(m => m.id === messageId) : null;
      if (!message) {
        for (const msg of conv.messages) {
          if (msg.toolCalls && msg.toolCalls.some(tc => tc.id === toolCallId)) {
            message = msg;
            break;
          }
        }
      }
      if (message && message.toolCalls) {
        const idx = message.toolCalls.findIndex(tc => tc.id === toolCallId);
        if (idx !== -1) {
          const updated = { ...message.toolCalls[idx], result, error, ...(status && { status }) };
          message.toolCalls.splice(idx, 1, updated);
        }
      }
    },

    SCOPED_REMOVE_MESSAGE(state, { conversationId, messageId }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      const idx = conv.messages.findIndex(m => m.id === messageId);
      if (idx !== -1) conv.messages.splice(idx, 1);
    },

    /** Insert a message at an index (the compaction fold marker). */
    SCOPED_INSERT_MESSAGE_AT(state, { conversationId, index, message }) {
      const conv = state.conversations[conversationId];
      if (!conv || !message) return;
      const at = Math.max(0, Math.min(conv.messages.length, Number(index) || 0));
      conv.messages.splice(at, 0, message);
      if (state.activeConversationId === conversationId) state.messages = conv.messages;
    },

    /** Replace a message's text in place (editing a compaction summary). */
    SCOPED_SET_MESSAGE_CONTENT(state, { conversationId, messageId, content }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      const message = conv.messages.find((m) => m.id === messageId);
      if (message) message.content = typeof content === 'string' ? content : '';
    },

    /**
     * Silently replace the closing text of the latest assistant reply
     * (assistantReplyEdit.js). Re-checks editability here so no caller can
     * edit a reply that has since stopped being the latest.
     */
    SCOPED_EDIT_LAST_REPLY(state, { conversationId, messageId, content }) {
      const conv = state.conversations[conversationId];
      if (!conv || editableReplyId(conv.messages) !== messageId) return;
      const message = conv.messages.find((m) => m.id === messageId);
      applyReplyEdit(message, content);
    },

    SCOPED_SET_COMPACTING(state, { conversationId, value, error = null }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      conv.isCompacting = !!value;
      conv.compactionError = error;
    },

    SCOPED_SET_ABORT_CONTROLLER(state, { conversationId, controller }) {
      const conv = state.conversations[conversationId];
      if (conv) {
        conv.streamAbortController = controller;
        if (state.activeConversationId === conversationId) {
          state.streamAbortController = controller;
        }
      }
    },

    SCOPED_SET_STREAM_READER(state, { conversationId, reader }) {
      const conv = state.conversations[conversationId];
      if (conv) {
        conv.streamReader = reader;
        if (state.activeConversationId === conversationId) {
          state.streamReader = reader;
        }
      }
    },

    SCOPED_ADD_IMAGE_TO_CACHE(state, { conversationId, imageId, imageData, toolCallId, messageId, index }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      if (conv.imageCache.size >= MAX_IMAGE_CACHE) {
        const oldestKey = conv.imageCache.keys().next().value;
        conv.imageCache.delete(oldestKey);
      }
      conv.imageCache.set(imageId, { data: imageData, toolCallId, messageId, index });
    },

    SCOPED_ADD_DATA_TO_CACHE(state, { conversationId, dataId, fullContent, toolCallId, messageId, size, path }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      if (conv.dataCache.size >= MAX_DATA_CACHE) {
        const oldestKey = conv.dataCache.keys().next().value;
        conv.dataCache.delete(oldestKey);
      }
      conv.dataCache.set(dataId, { content: fullContent, toolCallId, messageId, size, path });
    },

    SCOPED_ADD_ACTIVE_ASYNC_TOOL(state, { conversationId, executionId, toolName, messageId, toolCallId }) {
      const conv = state.conversations[conversationId];
      if (conv) {
        conv.activeAsyncTools.set(executionId, { toolName, messageId, toolCallId });
        conv.activeAsyncTools = new Map(conv.activeAsyncTools);
        if (state.activeConversationId === conversationId) {
          state.activeAsyncTools = conv.activeAsyncTools;
        }
      }
    },

    SCOPED_REMOVE_ACTIVE_ASYNC_TOOL(state, { conversationId, executionId }) {
      const conv = state.conversations[conversationId];
      if (conv) {
        conv.activeAsyncTools.delete(executionId);
        conv.activeAsyncTools = new Map(conv.activeAsyncTools);
        if (state.activeConversationId === conversationId) {
          state.activeAsyncTools = conv.activeAsyncTools;
        }
      }
    },

    SCOPED_SET_SAVED_OUTPUT_ID(state, { conversationId, id }) {
      const conv = state.conversations[conversationId];
      if (conv) {
        conv.savedOutputId = id;
        if (state.activeConversationId === conversationId) state.savedOutputId = id;
      }
    },

    SCOPED_SET_SAVED_CONTENT_HASH(state, { conversationId, contentHash }) {
      const conv = state.conversations[conversationId];
      if (conv) conv.savedContentHash = contentHash || null;
    },

    SCOPED_SET_SAVED_OUTPUT_TITLE(state, { conversationId, title }) {
      const conv = state.conversations[conversationId];
      if (conv) {
        conv.savedOutputTitle = title;
        if (state.activeConversationId === conversationId) state.savedOutputTitle = title;
      }
    },

    SCOPED_SET_IS_SAVING(state, { conversationId, value }) {
      const conv = state.conversations[conversationId];
      if (conv) {
        conv.isSaving = value;
        if (state.activeConversationId === conversationId) state.isSaving = value;
      }
    },

    SCOPED_SET_SAVE_STATUS(state, { conversationId, status }) {
      const conv = state.conversations[conversationId];
      if (conv) {
        conv.saveStatus = status;
        if (state.activeConversationId === conversationId) state.saveStatus = status;
      }
    },

    SCOPED_SET_AUTOSAVE_TIMER(state, { conversationId, timer }) {
      const conv = state.conversations[conversationId];
      if (conv) {
        conv.autosaveDebounceTimer = timer;
        if (state.activeConversationId === conversationId) state.autosaveDebounceTimer = timer;
      }
    },

    SCOPED_SET_AGENT(state, { conversationId, agentId, agentName, agentAvatar }) {
      const conv = state.conversations[conversationId];
      if (conv) {
        conv.agentId = agentId;
        conv.agentName = agentName || null;
        conv.agentAvatar = agentAvatar || null;
        if (state.activeConversationId === conversationId) {
          state.currentAgentId = agentId;
          state.currentAgentName = agentName || null;
          state.currentAgentAvatar = agentAvatar || null;
        }
      }
    },

    // ============================================
    // SKILL/GOAL CONTEXT (per-conversation)
    // ============================================

    SET_ACTIVE_SKILL(state, { conversationId, skill }) {
      if (!conversationId) return;
      // Reassign object so Vue tracks the key change
      if (skill) {
        state.activeSkillByConv = { ...state.activeSkillByConv, [conversationId]: skill };
      } else {
        const next = { ...state.activeSkillByConv };
        delete next[conversationId];
        state.activeSkillByConv = next;
      }
    },

    SET_ACTIVE_GOAL(state, { conversationId, goal }) {
      if (!conversationId) return;
      if (goal) {
        state.activeGoalByConv = { ...state.activeGoalByConv, [conversationId]: goal };
      } else {
        const next = { ...state.activeGoalByConv };
        delete next[conversationId];
        state.activeGoalByConv = next;
      }
    },

    SET_GOAL_CREATE_MODE(state, value) {
      state.goalCreateMode = !!value;
    },

    /**
     * Set/clear a conversation's AI override. The override is atomic — a
     * provider without a model (or vice versa) is meaningless at send time,
     * so anything less than both fields clears the entry.
     */
    /**
     * Set/clear a conversation's routing mode.
     *
     * Clearing (null) is distinct from 'default': it removes the row so the
     * conversation goes back to having no opinion at all.
     */
    SET_CONV_ROUTING_MODE(state, { conversationId, mode }) {
      if (!conversationId) return;
      const next = { ...state.routingModeByConv };
      if (mode === 'pinned' || mode === 'default' || mode === 'dynamic') {
        next[conversationId] = mode;
      } else {
        delete next[conversationId];
      }
      state.routingModeByConv = next;
    },

    SET_CONV_AI(state, { conversationId, ai }) {
      if (!conversationId) return;
      if (ai && ai.provider && ai.model) {
        state.aiByConv = { ...state.aiByConv, [conversationId]: { provider: ai.provider, model: ai.model } };
      } else {
        const next = { ...state.aiByConv };
        delete next[conversationId];
        state.aiByConv = next;
      }
    },

    /**
     * On MIGRATE_CONVERSATION_ID we also need to move skill/goal bindings to
     * the new id so the chips don't disappear when the temp- id flips to a
     * server-assigned UUID at the start of streaming.
     */
    MIGRATE_CONTEXT_BINDINGS(state, { oldId, newId }) {
      if (!oldId || !newId || oldId === newId) return;
      if (state.activeSkillByConv[oldId]) {
        const skill = state.activeSkillByConv[oldId];
        const next = { ...state.activeSkillByConv };
        delete next[oldId];
        next[newId] = skill;
        state.activeSkillByConv = next;
      }
      if (state.activeGoalByConv[oldId]) {
        const goal = state.activeGoalByConv[oldId];
        const next = { ...state.activeGoalByConv };
        delete next[oldId];
        next[newId] = goal;
        state.activeGoalByConv = next;
      }
      if (state.aiByConv[oldId]) {
        const ai = state.aiByConv[oldId];
        const next = { ...state.aiByConv };
        delete next[oldId];
        next[newId] = ai;
        state.aiByConv = next;
      }
      // The routing mode is keyed by the same identity and has to make the
      // same journey, or a chat set to Dynamic silently reverts the moment the
      // temp id becomes a server UUID.
      if (state.routingModeByConv?.[oldId]) {
        const mode = state.routingModeByConv[oldId];
        const next = { ...state.routingModeByConv };
        delete next[oldId];
        next[newId] = mode;
        state.routingModeByConv = next;
      }
      // The reading position lives in localStorage rather than Vuex, but it is
      // keyed by the same conversation identity, so it has to follow the same
      // rename. Left behind under `temp-*` it is unreachable forever and just
      // occupies an LRU slot that a reachable position could have used.
      renameScrollPosition(oldId, newId);
    },
};
