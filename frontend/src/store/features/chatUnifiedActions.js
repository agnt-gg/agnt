import { CATCH_UP_MAX_CHANNELS, CATCH_UP_WINDOW_MS, RECOVERED_HYDRATIONS, SCOPES_RECLAIMED_KEY, STREAM_RECOVERY_RETRY_MS, TERMINAL_STREAM_EVENTS, blankConversation, generateMessageId, readWorkspaceChannelConversation, resolveWorkspaceAiForChannel, sleep, waitForPendingCatchUp, writeWorkspaceChannelConversation } from './chatUnifiedHelpers.js';
import { streamChat, toChatHistory, reattachRun, cancelRun, fetchConversation, saveReplyEdit, truncateConversation } from '@/services/chatService.js';
import { deleteCut } from '@/services/messageBranching.js';
import { editableReplyId, closingText } from '@/services/assistantReplyEdit.js';
import { markRunStarted, markRunEnded } from '@/services/inflightRuns.js';
import { catchUpTranscript } from '@/services/transcriptCatchUp.js';
import { consumeVoiceTurn } from '@/services/voiceTurn.js';
import { resolveChannelProviderModel, resolveChannelEnabledTools, resolveChannelRouting } from '@/services/chatChannelConfig.js';
import { emitSteer, emitClearSteer } from '@/services/realtimeSocket.js';
import { serverMessagesToUi, transcriptSubstance } from '@/services/chatStreamReducer.js';
import { saveTranscript, loadTranscriptByConversationId, scopeTranscriptToChannel, deriveTitle } from '@/services/conversationTranscript.js';
import { anchorSuggestions, requestSuggestions, suggestionAnchor } from '@/services/conversationSuggestions.js';
import { handleStreamEvent } from './chatUnifiedStreamEvents.js';

/**
 * Every per-turn choice that must be resolved BEFORE the request goes out:
 * provider/model (with the workspace override and the routing-mode rules),
 * enabled tools, reasoning, and the voice register.
 */
export function resolveTurnSendOptions({ channelKey, provider, model, rootState, pageContext, isVoiceTurn }) {
  // Per-channel provider/model/tools take precedence over the global Vuex
  // aiProvider state, so each chat surface carries its own remembered config.
  const channelPM = resolveChannelProviderModel(channelKey, rootState.aiProvider);
  const wsAi = resolveWorkspaceAiForChannel(channelKey);
  const channelRouting = resolveChannelRouting(channelKey, rootState.aiProvider);
  const hasExplicitChoice = !!(provider || wsAi?.provider);
  const deferToServer = !hasExplicitChoice && channelRouting.mode !== 'pinned';

  return {
    provider: deferToServer ? undefined : (provider || wsAi?.provider || channelPM.provider),
    model: deferToServer ? undefined : (model || (wsAi ? (wsAi.model || channelPM.model) : channelPM.model)),
    routingMode: hasExplicitChoice ? 'pinned' : channelRouting.mode,
    persistDefault: wsAi ? false : undefined,
    pageContext: isVoiceTurn ? { ...pageContext, voiceMode: true } : pageContext,
    enabledTools: resolveChannelEnabledTools(channelKey),
    reasoningValue: rootState.aiProvider?.reasoningValue || 'default',
    reasoningEnabled: rootState.aiProvider?.reasoningEnabled || false,
  };
}

/**
 * Everything that must happen once the stream is over, whatever its outcome:
 * rejoin a lost transport, report only when recovery failed, close the
 * in-flight run marker, save the transcript, and re-fire an undrained steer.
 */
async function settleFinishedTurn({ commit, dispatch, state, channelKey, chatType, streamError, sawTerminalEvent, controller, pageContext, pageState, provider, model, onFrontendEvent }) {
  const recovered = !controller.signal.aborted && !sawTerminalEvent
    ? await dispatch('recoverChannelStream', {
      channelKey,
      conversationId: state.conversations[channelKey]?.conversationId,
    }).catch(() => false)
    : null;

  if (recovered === false || (recovered === null && streamError)) {
    commit('ADD_MESSAGE', {
      channelKey,
      message: {
        id: generateMessageId(channelKey),
        role: 'assistant',
        content: streamError
          ? `Sorry, I encountered an error: ${streamError.message || 'unknown error'}`
          : 'The connection dropped before this reply finished. Reopen the conversation to see whether it completed.',
        timestamp: Date.now(),
      },
    });
  }

  markRunEnded(state.conversations[channelKey]?.conversationId);
  dispatch('saveChannelTranscript', { channelKey });

  const leftoverSteer = state.pendingSteers[channelKey];
  if (leftoverSteer) {
    commit('CLEAR_PENDING_STEER', { channelKey });
    setTimeout(() => {
      dispatch('sendMessage', {
        channelKey, chatType, content: leftoverSteer, steered: true, pageContext, pageState, provider, model, onFrontendEvent,
      });
    }, 0);
  }
}

export const chatUnifiedActions = {
    initializeChannel({ commit }, { channelKey, welcomeMessage = null }) {
      if (!channelKey) return;
      commit('INITIALIZE_CHANNEL', { channelKey, welcomeMessage });
    },

    /**
     * Hydrate a workspace chat channel from the server conversation log when
     * this device has no (or shorter) local transcript. Uses the conversationId
     * stored on the workspace (synced via /api/workspaces) or already on the
     * local channel. No-op for non-workspace channels and when offline.
     */
    async hydrateWorkspaceChannel({ commit, state, dispatch }, { channelKey } = {}) {
      if (!channelKey) return { ok: false, reason: 'no_channel' };
      if (state.streamingChannels[channelKey]) return { ok: false, reason: 'streaming' };

      const isWorkspace = channelKey.startsWith('workspace:');
      const local = state.conversations[channelKey] || blankConversation();
      const localCount = Array.isArray(local.messages) ? local.messages.length : 0;
      // Which conversation the seat held BEFORE this call. Read now: the id
      // realignment below writes the incoming id onto this same object, after
      // which the seat's old thread and the incoming one look identical.
      const heldConversationId = local.conversationId || null;
      // Prefer the id already on this channel, then the id synced via workspaces.
      let conversationId = local.conversationId || (isWorkspace ? readWorkspaceChannelConversation(channelKey) : null);
      // Publish any local id so other devices can discover this thread even
      // before the next chat turn (backfill for pre-sync conversations).
      if (isWorkspace && local.conversationId) {
        writeWorkspaceChannelConversation(channelKey, local.conversationId);
      }
      if (!conversationId) return { ok: false, reason: 'no_conversation_id' };

      // Always keep the workspace map + local channel id aligned.
      if (local.conversationId !== conversationId) {
        commit('SET_CONVERSATION_ID', { channelKey, conversationId });
      }
      if (isWorkspace) writeWorkspaceChannelConversation(channelKey, conversationId);

      // ── The saved transcript is the system of record ──────────────────────
      // What we render is what we saved, byte for byte, exactly like the main
      // chat. The provider-log path below is a FALLBACK for conversations that
      // predate durable saving; reconstructing a UI transcript from the wire
      // format is lossy by construction and cost two shipped bugs.
      const saved = await loadTranscriptByConversationId(conversationId);
      if (saved) {
        if (saved.outputId && local.savedOutputId !== saved.outputId) {
          commit('SET_SAVED_OUTPUT_ID', { channelKey, outputId: saved.outputId });
        }
        commit('SET_SAVED_CONTENT_HASH', { channelKey, contentHash: saved.contentHash || null });
        const localSubstance = transcriptSubstance(local.messages);
        const savedSubstance = transcriptSubstance(saved.messages);
        if (localCount > 0 && savedSubstance <= localSubstance) {
          return { ok: true, reason: 'local_newer_or_equal', source: 'transcript', localSubstance, savedSubstance };
        }
        commit('SET_CONVERSATION', {
          channelKey,
          conversation: {
            messages: saved.messages,
            conversationId,
            savedOutputId: saved.outputId || null,
            savedContentHash: saved.contentHash || null,
            lastUpdate: saved.updatedAt ? Date.parse(saved.updatedAt) || Date.now() : Date.now(),
            // The adopted conversation's own set. The channel's previous set
            // belongs to whatever conversation this channel held before, so
            // it is kept only when that was this same conversation.
            suggestions: saved.suggestions || (heldConversationId === conversationId ? local.suggestions : null),
          },
        });
        if (isWorkspace) writeWorkspaceChannelConversation(channelKey, conversationId);
        return { ok: true, reason: 'hydrated', source: 'transcript', count: saved.messages.length };
      }

      const remote = await fetchConversation(conversationId);
      if (!remote) return { ok: false, reason: 'not_found' };

      const remoteMessages = serverMessagesToUi(remote.messages);
      // Adopt the transcript that SAYS MORE, never the one with more ROWS. The
      // provider log carries two extra rows per tool round-trip, so row count
      // is not a fidelity signal — it is exactly how a transcript that had lost
      // its text used to win this race and overwrite good local history.
      const localSubstance = transcriptSubstance(local.messages);
      const remoteSubstance = transcriptSubstance(remoteMessages);
      if (localCount > 0 && remoteSubstance <= localSubstance) {
        return {
          ok: true,
          reason: 'local_newer_or_equal',
          localCount,
          remoteCount: remoteMessages.length,
          localSubstance,
          remoteSubstance,
        };
      }
      if (remoteMessages.length === 0) {
        return { ok: true, reason: 'remote_empty' };
      }

      commit('SET_CONVERSATION', {
        channelKey,
        conversation: {
          messages: remoteMessages,
          conversationId: remote.conversationId || conversationId,
          savedOutputId: local.savedOutputId || null,
          savedContentHash: local.savedContentHash || null,
          lastUpdate: remote.updatedAt ? Date.parse(remote.updatedAt) || Date.now() : Date.now(),
          // The provider log carries no suggestions; keep the channel's only
          // when it was already this conversation (see the transcript path).
          suggestions: heldConversationId === (remote.conversationId || conversationId) ? local.suggestions : null,
        },
      });
      if (isWorkspace) writeWorkspaceChannelConversation(channelKey, remote.conversationId || conversationId);
      // Reconstructed from the log — save it properly so this conversation is
      // never rebuilt from the wire format again.
      dispatch('saveChannelTranscript', { channelKey });
      return { ok: true, reason: 'hydrated', source: 'provider_log', count: remoteMessages.length };
    },

    /**
     * Persist this channel's transcript to the server.
     *
     * localStorage is a paint cache, not storage: it is per-origin, per-device,
     * silently evictable under quota, and it cannot survive a reinstall. A chat
     * the user can lose by clearing site data is not saved. This writes the
     * rendered transcript to content_outputs — the same table, same shape, and
     * now the same serializer as the main chat.
     */
    async saveChannelTranscript({ commit, state, dispatch }, { channelKey, rebased = false } = {}) {
      const conv = channelKey ? state.conversations[channelKey] : null;
      if (!conv?.conversationId) return { ok: false, reason: 'no_conversation_id' };

      // Only real turns are worth a row: a channel showing nothing but its
      // welcome message has no conversation to lose.
      const meaningful = (conv.messages || []).filter(
        (m) => (m.role === 'user' || m.role === 'assistant') && (m.content || m.toolCalls?.length),
      );
      if (!meaningful.length) return { ok: false, reason: 'empty' };

      const result = await saveTranscript({
        outputId: conv.savedOutputId,
        conversationId: conv.conversationId,
        title: deriveTitle(conv.messages),
        messages: conv.messages,
        suggestions: conv.suggestions,
        // This transcript belongs to the surface it was typed into, not to the
        // user's main conversation list. Without this the sidebar lists every
        // workspace, artifact and widget chat alongside real conversations.
        channelKey,
        baseContentHash: conv.savedContentHash || null,
      });
      // Record the row id so the next save updates it instead of inserting a
      // second row for the same conversation.
      if (result.ok && result.outputId && result.outputId !== conv.savedOutputId) {
        commit('SET_SAVED_OUTPUT_ID', { channelKey, outputId: result.outputId });
      }
      if (result.ok && result.contentHash) {
        commit('SET_SAVED_CONTENT_HASH', { channelKey, contentHash: result.contentHash });
      }
      if (result.error === 'stale' && !rebased) {
        // The server holds turns this chat missed. Adopt them (keeping anything
        // typed here), then save once on top. If nothing is missing there is
        // nothing to save over, so the stored copy is left as it is.
        const saved = await loadTranscriptByConversationId(conv.conversationId);
        const latest = state.conversations[channelKey];
        const next = saved && latest && !state.streamingChannels[channelKey] ? catchUpTranscript(latest.messages, saved.messages) : null;
        if (!next) return result;
        commit('SET_CONVERSATION', {
          channelKey,
          conversation: { ...latest, messages: next, savedOutputId: saved.outputId || latest.savedOutputId, savedContentHash: saved.contentHash || null },
        });
        return dispatch('saveChannelTranscript', { channelKey, rebased: true });
      }
      return result;
    },

    async catchUpChannels({ state, dispatch }) {
      const now = Date.now();
      const channelKeys = Object.entries(state.conversations || {})
        .filter(([channelKey, conv]) => (
          conv?.conversationId
          && !String(conv.conversationId).startsWith('temp-')
          && !state.streamingChannels[channelKey]
          && now - (conv.lastUpdate || 0) <= CATCH_UP_WINDOW_MS
        ))
        .sort(([, a], [, b]) => (b.lastUpdate || 0) - (a.lastUpdate || 0))
        .slice(0, CATCH_UP_MAX_CHANNELS)
        .map(([channelKey]) => channelKey);
      const results = await Promise.allSettled(
        channelKeys.map((channelKey) => dispatch('hydrateWorkspaceChannel', { channelKey })),
      );
      const updated = results.filter((r) => r.status === 'fulfilled' && r.value?.reason === 'hydrated').length;
      return { checked: channelKeys.length, updated };
    },

    async recoverChannelStream({ dispatch }, { channelKey, conversationId } = {}) {
      if (!channelKey || !conversationId || String(conversationId).startsWith('temp-')) return false;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const resumed = await dispatch('reattachChannel', { channelKey, conversationId }).catch(() => false);
        if (resumed) return true;
        if (attempt === 0) await sleep(STREAM_RECOVERY_RETRY_MS);
      }
      const hydrated = await dispatch('hydrateWorkspaceChannel', { channelKey }).catch(() => null);
      return RECOVERED_HYDRATIONS.has(hydrated?.reason);
    },

    /**
     * One-time repair: tell the server which saved rows belong to a channel.
     *
     * Durable transcripts shipped before channel scope existed, so every
     * embedded chat's transcript was written as an ordinary conversation and
     * appeared in the main chat list. Saves from now on carry their channelKey,
     * but a row is only rewritten when that chat is USED again — a workspace
     * the user does not reopen would sit in their sidebar forever.
     *
     * This has to run on the client: the channel -> conversation mapping lives
     * here, so the server cannot tell which of its rows are channel-scoped.
     *
     * Idempotent, and marked done ONLY when every row was successfully
     * scoped — a sweep that runs offline must retry on the next launch rather
     * than record a repair that never happened.
     */
    async reclaimChannelScopes({ state }) {
      let alreadyDone = false;
      try {
        alreadyDone = localStorage.getItem(SCOPES_RECLAIMED_KEY) === '1';
      } catch { /* private mode: just do the work */ }
      if (alreadyDone) return { ok: true, reason: 'already_done', scoped: 0 };

      const rows = Object.entries(state.conversations)
        .filter(([channelKey, conv]) => channelKey && conv?.savedOutputId);
      if (!rows.length) return { ok: true, reason: 'nothing_to_scope', scoped: 0 };

      let scoped = 0;
      for (const [channelKey, conv] of rows) {
        // Sequential on purpose: this is a background repair of at most a
        // handful of rows, and it must not compete with the first paint.
        // eslint-disable-next-line no-await-in-loop
        if (await scopeTranscriptToChannel(conv.savedOutputId, channelKey)) scoped += 1;
      }

      if (scoped === rows.length) {
        try {
          localStorage.setItem(SCOPES_RECLAIMED_KEY, '1');
        } catch { /* not worth failing the repair over */ }
      }
      return { ok: true, scoped, total: rows.length };
    },

    clearConversation({ commit }, { channelKey, welcomeMessage = null }) {
      if (!channelKey) return;
      commit('CLEAR_CONVERSATION', { channelKey, welcomeMessage });
    },

    addMessage({ commit }, { channelKey, message }) {
      if (!channelKey || !message) return;
      commit('ADD_MESSAGE', { channelKey, message });
    },

    toggleToolCallExpansion({ commit, state }, { channelKey, messageId, toolCallIndex }) {
      const current = state.expandedToolCalls[channelKey]?.[messageId] || [];
      const next = [...current];
      const idx = next.indexOf(toolCallIndex);
      if (idx > -1) next.splice(idx, 1);
      else next.push(toolCallIndex);
      commit('SET_EXPANDED_TOOL_CALLS', { channelKey, messageId, expandedIndexes: next });
    },

    /**
     * Send a user message and stream the assistant response.
     *
     * @param {object} payload
     * @param {string} payload.channelKey
     * @param {string} payload.chatType
     * @param {string} payload.content     The user's message text
     * @param {object} [payload.pageContext]
     * @param {object} [payload.pageState]
     * @param {string} [payload.provider]  Defaults to store.state.aiProvider.selectedProvider
     * @param {string} [payload.model]     Defaults to store.state.aiProvider.selectedModel
     * @param {Array<object>} [payload.onFrontendEvents] Side-effect callbacks for tool-result frontend events
     * @param {boolean} [payload.skipLocalAnswer] Ask a model rather than repeat a remembered reply
     */
    async sendMessage({ commit, dispatch, state, rootState }, payload) {
      const {
        channelKey,
        chatType,
        content,
        pageContext = {},
        pageState = {},
        provider,
        model,
        onFrontendEvent,
        files,
        steered = false,
        skipLocalAnswer = false,
      } = payload;

      // A send needs *something* — text OR attached files. Files alone with no
      // text are valid: processUploadedFiles injects the file body into the
      // LLM prompt on the backend, so the assistant still has context to
      // respond to. Rejecting empty text unconditionally silently dropped
      // drag-and-drop uploads in sidebar chats.
      const trimmedContent = (content || '').trim();
      const hasFiles = Array.isArray(files) && files.length > 0;
      if (!channelKey || !chatType) return;
      if (!trimmedContent && !hasFiles) return;
      await waitForPendingCatchUp();
      if (state.streamingChannels[channelKey]) return;

      // When the user drops files without typing, put a short placeholder in
      // the visible user message so the transcript reads coherently. The
      // backend still receives the actual files via multipart.
      const displayContent = trimmedContent
        || `Attached ${files.length} file${files.length === 1 ? '' : 's'}: ${files.map((f) => f.name).join(', ')}`;

      const userMessage = {
        id: generateMessageId(channelKey),
        role: 'user',
        content: displayContent,
        timestamp: Date.now(),
        // A steer that missed every tool seam is still a steer.
        ...(steered ? { steered: true } : {}),
      };
      commit('ADD_MESSAGE', { channelKey, message: userMessage });

      const conv = state.conversations[channelKey];
      const history = toChatHistory(conv?.messages || []);

      const controller = new AbortController();
      commit('REGISTER_ABORT_CONTROLLER', { channelKey, controller });
      commit('SET_STREAMING', { channelKey, isStreaming: true });

      // Will this answer be SPOKEN as well as shown? Consumed here, once, so the
      // backend can ask for a spoken opening register. A typed turn during a
      // live voice session is NOT spoken: the arm is keyed by the message text,
      // so only the turn the voice path armed can consume it. See voiceTurn.js.
      const isVoiceTurn = consumeVoiceTurn(trimmedContent);

      const turnOptions = resolveTurnSendOptions({ channelKey, provider, model, rootState, pageContext, isVoiceTurn });

      let sawTerminalEvent = false;
      let streamError = null;
      try {
        await streamChat({
          chatType,
          messages: history,
          // Names this bubble to a reattaching client, so it is rebuilt under
          // the same id rather than as a second copy.
          userMessageId: userMessage.id,
          provider: turnOptions.provider,
          model: turnOptions.model,
          routingMode: turnOptions.routingMode,
          // Turn-only when a workspace override is active: do not write this
          // provider back to the user's account-wide default.
          persistDefault: turnOptions.persistDefault,
          conversationId: state.conversations[channelKey]?.conversationId || null,
          // voiceMode rides the shared page-context field list, so streamChat
          // carries it like every other per-turn fact and no transport change
          // is needed. See backend orchestrator/pageContext.js.
          pageContext: turnOptions.pageContext,
          pageState,
          enabledTools: turnOptions.enabledTools,
          reasoningValue: turnOptions.reasoningValue,
          reasoningEnabled: turnOptions.reasoningEnabled,
          files,
          skipLocalAnswer,
          signal: controller.signal,
          onEvent: (eventName, data) => {
            if (TERMINAL_STREAM_EVENTS.has(eventName)) sawTerminalEvent = true;
            // Record the run the instant the server names it. This marker is
            // what a future page load reads to know a turn was left mid-flight.
            if (eventName === 'conversation_started' && data?.conversationId) {
              markRunStarted(data.conversationId, { chatType, channelKey });
            }
            handleStreamEvent({ commit, channelKey, eventName, data, onFrontendEvent });
          },
        });
      } catch (error) {
        if (error?.name === 'AbortError') {
          // User-initiated stop — drop any pending steer too. They aborted
          // for a reason; auto-firing the steer as a new turn would override
          // their intent.
          commit('CLEAR_PENDING_STEER', { channelKey });
        } else {
          console.error('[chatUnified] sendMessage error:', error);
          streamError = error;
        }
      } finally {
        commit('SET_STREAMING', { channelKey, isStreaming: false });
        commit('CLEAR_ABORT_CONTROLLER', { channelKey });
        await settleFinishedTurn({
          commit,
          dispatch,
          state,
          channelKey,
          chatType,
          streamError,
          sawTerminalEvent,
          controller,
          pageContext,
          pageState,
          provider,
          model,
          onFrontendEvent,
        });
      }
    },

    /**
     * Send a mid-run steer instead of starting a new turn. The chat input
     * dispatcher routes here when isStreaming(channelKey) is true.
     */
    async steerInFlight({ commit, state }, { channelKey, content }) {
      const conversationId = state.conversations[channelKey]?.conversationId || null;
      if (!conversationId) return { ok: false, error: 'no_conversation' };
      if (!content || !content.trim()) return { ok: false, error: 'empty' };
      const resp = await emitSteer(conversationId, content.trim());
      if (resp?.ok) {
        commit('SET_PENDING_STEER', { channelKey, content: content.trim() });
      }
      return resp;
    },

    /**
     * Cancel a pending steer — user clicked the X on the chip before it
     * was drained at a tool-round seam OR auto-fired at turn end.
     */
    async cancelSteer({ commit, state }, { channelKey }) {
      const conversationId = state.conversations[channelKey]?.conversationId || null;
      // Always clear locally so the chip disappears, even if the socket
      // call fails — local state is what's user-visible.
      commit('CLEAR_PENDING_STEER', { channelKey });
      if (conversationId) {
        // Fire-and-forget — backend cleanup is best-effort.
        emitClearSteer(conversationId).catch(() => {});
      }
    },

    /**
     * Edit the latest assistant reply in place — no resend, no branch. See
     * assistantReplyEdit.js for why this cannot disturb the prompt cache.
     *
     * The saved transcript is written immediately: hydration adopts whichever
     * copy says MORE, so a shortening edit left unsaved would lose to the old
     * words on the next load. The provider log is mirrored too, for the
     * fallback hydration path.
     *
     * @returns {Promise<{ ok: boolean, reason?: string, serverSynced?: boolean }>}
     */
    async editLastReply({ commit, dispatch, state }, { channelKey, messageId, content } = {}) {
      const conv = channelKey ? state.conversations[channelKey] : null;
      if (!conv) return { ok: false, reason: 'no-conversation' };
      if (state.streamingChannels[channelKey]) return { ok: false, reason: 'streaming' };
      const newText = typeof content === 'string' ? content.trim() : '';
      if (!newText) return { ok: false, reason: 'empty' };
      if (!messageId || editableReplyId(conv.messages) !== messageId) return { ok: false, reason: 'not-latest-reply' };

      const previousText = closingText(conv.messages.find((m) => m.id === messageId));
      if (previousText.trim() === newText) return { ok: true, unchanged: true };

      commit('EDIT_LAST_REPLY', { channelKey, messageId, content: newText });
      dispatch('saveChannelTranscript', { channelKey }).catch(() => { /* logged by saveTranscript */ });

      if (!conv.conversationId) return { ok: true, serverSynced: false };
      const synced = await saveReplyEdit(conv.conversationId, { previousText, content: newText });
      if (!synced.ok) {
        console.warn(`[chatUnified] Reply edit kept locally; server transcript not updated (${synced.status}: ${synced.error})`);
      }
      return { ok: true, serverSynced: synced.ok };
    },

    /**
     * Edit a previous user message: truncate everything from that message onward,
     * then resend with the new content. Mirrors Chat.vue's handleEditMessage.
     */
    async editMessage({ commit, dispatch, state }, payload) {
      const {
        channelKey,
        chatType,
        messageId,
        newContent,
        skipLocalAnswer = false,
        pageContext = {},
        pageState = {},
        provider,
        model,
        onFrontendEvent,
      } = payload;
      if (!channelKey || !messageId || !newContent || !newContent.trim()) return;
      if (state.streamingChannels[channelKey]) return;

      commit('TRUNCATE_FROM', { channelKey, messageId });

      await dispatch('sendMessage', {
        channelKey,
        chatType,
        content: newContent,
        skipLocalAnswer,
        pageContext,
        pageState,
        provider,
        model,
        onFrontendEvent,
      });
    },

    /**
     * Delete a message and everything after it. Both copies are cut, as in
     * the main chat (chat.js deleteFromMessage): the saved transcript now,
     * because workspace hydration adopts whichever copy says more, and the
     * provider log, which that hydration falls back to.
     *
     * @returns {Promise<{ ok: boolean, reason?: string, removed?: number, serverSynced?: boolean }>}
     */
    async deleteFromMessage({ commit, dispatch, state }, { channelKey, messageId } = {}) {
      const conv = channelKey ? state.conversations[channelKey] : null;
      if (!conv) return { ok: false, reason: 'no-conversation' };
      if (state.streamingChannels[channelKey]) return { ok: false, reason: 'streaming' };
      const plan = deleteCut(conv.messages, messageId);
      if (!plan) return { ok: false, reason: 'not-found' };
      if (plan.emptied) return { ok: false, reason: 'would-empty' };

      commit('TRUNCATE_FROM', { channelKey, messageId });
      const saving = dispatch('saveChannelTranscript', { channelKey }).catch(() => { /* logged by saveTranscript */ });

      let serverSynced = false;
      if (conv.conversationId && plan.cut) {
        const synced = await truncateConversation(conv.conversationId, plan.cut);
        serverSynced = synced.ok;
        if (!synced.ok) console.warn(`[chatUnified] Delete kept locally; server transcript not cut (${synced.status}: ${synced.error})`);
      }
      await saving;
      return { ok: true, removed: plan.removed, serverSynced };
    },

    stopStream({ commit, state }, { channelKey }) {
      const conversationId = state.conversations[channelKey]?.conversationId || null;

      // Tell the SERVER to stop. Aborting the fetch below only closes this tab's
      // socket, and a closed socket no longer cancels generation — that is the
      // whole point of making runs survive a refresh. Without this call, Stop
      // would hide the answer while the model kept billing.
      if (conversationId) {
        cancelRun(conversationId).catch(() => {});
        markRunEnded(conversationId);
      }

      const ctrl = state.abortControllers[channelKey];
      if (ctrl) {
        try { ctrl.abort(); } catch (e) { /* ignore */ }
      }
      commit('CLEAR_ABORT_CONTROLLER', { channelKey });
      commit('SET_STREAMING', { channelKey, isStreaming: false });
      // Server-side `tool_end` / `final_content` events won't arrive after an
      // abort, so the "Annie is thinking…" indicator and any tool spinners
      // would stay lit forever. Clear them client-side as part of the stop.
      commit('CLEAR_CHANNEL_TRANSIENT_STATE', { channelKey });
    },

    /**
     * Rejoin a turn that was still generating when this tab last went away.
     *
     * The server replays the whole turn from `conversation_started` and then
     * continues live, so the events arrive in exactly the order a fresh turn
     * would produce. That means this needs no reconciliation logic of its own —
     * it feeds the same handler and converges on the same state.
     */
    async reattachChannel({ commit, state }, { channelKey, conversationId, onFrontendEvent }) {
      if (!channelKey || !conversationId) return false;
      if (state.streamingChannels[channelKey]) return false;

      commit('INITIALIZE_CHANNEL', { channelKey });
      commit('SET_CONVERSATION_ID', { channelKey, conversationId });

      const controller = new AbortController();
      commit('REGISTER_ABORT_CONTROLLER', { channelKey, controller });

      // Streaming state is raised on the FIRST replayed event, not before it.
      // Flipping it on optimistically would flash a spinner on every page load
      // where nothing turned out to be running.
      let live = false;
      const raiseStreaming = () => {
        if (live) return;
        live = true;
        commit('SET_STREAMING', { channelKey, isStreaming: true });
      };

      try {
        const attached = await reattachRun({
          conversationId,
          signal: controller.signal,
          onEvent: (eventName, data) => {
            raiseStreaming();
            handleStreamEvent({ commit, channelKey, eventName, data, onFrontendEvent });
          },
        });
        return attached;
      } catch (error) {
        if (error?.name !== 'AbortError') {
          console.warn('[chatUnified] reattachChannel failed:', error?.message || error);
        }
        return false;
      } finally {
        if (live) commit('SET_STREAMING', { channelKey, isStreaming: false });
        commit('CLEAR_ABORT_CONTROLLER', { channelKey });
        commit('CLEAR_CHANNEL_TRANSIENT_STATE', { channelKey });
        markRunEnded(conversationId);
      }
    },

    /**
     * Fetch contextual suggestions for the channel's CURRENT conversation.
     *
     * The result is kept only if, when it lands, the channel still holds the
     * same conversation at the same user turn — a channel can be cleared or
     * re-pointed at another conversation while the request is out, and the
     * answer must not follow the channel into it. Saved with the transcript.
     *
     * @returns {Promise<boolean>} true when a new set was stored.
     */
    async fetchSuggestions({ commit, dispatch, state, rootState }, { channelKey, chatType, contextLabel }) {
      if (!channelKey || state.loadingSuggestionsChannels[channelKey]) return false;
      const conv = state.conversations[channelKey];
      const messages = conv?.messages || [];
      const requestedFor = suggestionAnchor(messages);
      if (!requestedFor) return false;
      const conversationId = conv.conversationId;

      commit('SET_LOADING_SUGGESTIONS', { channelKey, isLoading: true });
      try {
        const channelPM = resolveChannelProviderModel(channelKey, rootState.aiProvider);
        const items = await requestSuggestions({
          messages,
          provider: channelPM.provider,
          model: channelPM.model,
          context: contextLabel || chatType,
        });
        if (!items) return false;

        const live = state.conversations[channelKey];
        if (!live || live.conversationId !== conversationId) return false;
        const anchored = anchorSuggestions(items.slice(0, 2), live.messages);
        if (
          !anchored ||
          anchored.anchor.userTurns !== requestedFor.userTurns ||
          anchored.anchor.lastUserHash !== requestedFor.lastUserHash
        ) {
          return false;
        }
        commit('SET_SUGGESTIONS', { channelKey, suggestions: anchored });
        dispatch('saveChannelTranscript', { channelKey }).catch(() => { /* logged by saveTranscript */ });
        return true;
      } finally {
        commit('SET_LOADING_SUGGESTIONS', { channelKey, isLoading: false });
      }
    },
};
