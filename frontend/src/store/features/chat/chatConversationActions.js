import { API_CONFIG } from '@/tt.config.js';
import { safeTruncate } from '@/utils/safeTruncate.js';
import { saveReplyEdit, truncateConversation, forkConversation } from '@/services/chatService.js';
import { deleteCut, forkCut } from '@/services/messageBranching.js';
import { editableReplyId, closingText } from '@/services/assistantReplyEdit.js';
import { serializeTranscript, parseTranscript, deriveTitle } from '@/services/conversationTranscript.js';
import { mergeSteeredTranscripts } from '@/services/steeredTranscript.js';
import { anchorSuggestions, isAnchoredTo, requestSuggestions, suggestionAnchor } from '@/services/conversationSuggestions.js';
import { catchUpTranscript } from '@/services/transcriptCatchUp.js';
import { chooseFoldIndex, activeCompactionIndex, createCompactionMessage, estimateTokens as estimateCompactionTokens, estimateMessagesTokens as estimateUiMessagesTokens, requestCompaction } from '@/services/conversationCompaction.js';
import { ACTIVE_SLOT, requestResave, takeResave, CATCH_UP_MAX_CONVERSATIONS, findAgentConversationId, buildChatHistory, slotKeyOf } from './chatHelpers.js';

export const chatConversationActions = {
    /**
     * Bring one saved conversation up to date with the server's copy.
     * See services/transcriptCatchUp.js for what counts as "behind".
     *
     * @returns {Promise<{adopted: boolean, reason?: string}>}
     */
    async catchUpConversation({ commit, state }, { conversationId }) {
      const conv = conversationId ? state.conversations[conversationId] : null;
      if (!conv?.savedOutputId || conv.agentId || conv.discarded) return { adopted: false, reason: 'not_saved' };
      if (conv.isStreaming || conv.isReattaching || (conv._activeStreams || 0) > 0) return { adopted: false, reason: 'streaming' };
      const token = localStorage.getItem('token');
      if (!token) return { adopted: false, reason: 'signed_out' };

      const outputId = conv.savedOutputId;
      const response = await fetch(`${API_CONFIG.BASE_URL}/content-outputs/${outputId}`, {
        headers: { Authorization: `Bearer ${token}` },
      }).catch(() => null);
      if (!response?.ok) return { adopted: false, reason: 'unreachable' };
      const row = await response.json().catch(() => null);
      const latest = state.conversations[conversationId];
      // The user may have switched it, started a turn or cleared it while the
      // request was out; only an idle slot on the same row is caught up.
      if (!row || !latest || latest.savedOutputId !== outputId || latest.isStreaming || latest.isReattaching) {
        return { adopted: false, reason: 'changed' };
      }
      if (row.content_hash && row.content_hash === latest.savedContentHash) return { adopted: false, reason: 'current' };

      const stored = parseTranscript(row.content);
      const next = catchUpTranscript(latest.messages, stored.messages);
      commit('SCOPED_SET_SAVED_CONTENT_HASH', { conversationId, contentHash: row.content_hash || null });
      if (!next) return { adopted: false, reason: 'local_current' };
      commit('SCOPED_SET_MESSAGES', { conversationId, messages: next });
      console.log(`[Chat] Caught up ${conversationId} with the saved copy (${stored.messages.length} messages).`);
      return { adopted: true };
    },

    /**
     * Catch up every recently used saved conversation, the open one first.
     * Run when the page is seen again and when the realtime socket reconnects.
     */
    async catchUpConversations({ state, dispatch }) {
      const active = state.activeConversationId;
      const ids = Object.entries(state.conversations || {})
        .filter(([, conv]) => conv?.savedOutputId && !conv.agentId && !conv.discarded)
        .sort(([idA, a], [idB, b]) => (idB === active) - (idA === active) || (b.lastSaveTimestamp || 0) - (a.lastSaveTimestamp || 0))
        .slice(0, CATCH_UP_MAX_CONVERSATIONS)
        .map(([id]) => id);
      const results = await Promise.allSettled(ids.map((conversationId) => dispatch('catchUpConversation', { conversationId })));
      return { checked: ids.length, updated: results.filter((r) => r.status === 'fulfilled' && r.value?.adopted).length };
    },

    /**
     * Adopt the server's stored transcript after it refused a truncating save.
     *
     * Runs when this tab holds FEWER messages than the row on disk — the
     * reload-into-an-empty-transcript case. The stored copy is the history;
     * ours is a fragment of it. So stored messages come first and anything we
     * hold that the server has never seen (the turn in flight right now) is
     * appended by id, never dropped.
     *
     * Adopting the outputId matters as much as the messages: once this
     * conversation names its row, later saves are no longer blind adoptions,
     * so the guard stops firing and normal saving resumes.
     */
    async reconcileTruncatedConversation({ commit, state }, { conversationId, outputId }) {
      const token = localStorage.getItem('token');
      if (!token || !outputId) return;

      const response = await fetch(`${API_CONFIG.BASE_URL}/content-outputs/${outputId}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!response.ok) throw new Error(`Could not fetch stored transcript: ${response.status}`);

      const row = await response.json();
      const stored = parseTranscript(row.content ?? row.output?.content);
      if (!stored || !Array.isArray(stored.messages) || stored.messages.length === 0) return;

      const local = state.conversations[conversationId]?.messages || [];
      const storedIds = new Set(stored.messages.map((m) => m.id).filter(Boolean));
      // Keep only what the stored copy genuinely lacks. Messages without an id
      // cannot be matched, so they are treated as ours and kept — losing a
      // live message to de-duplication would repeat the bug we are fixing.
      const unsaved = local.filter((m) => !m.id || !storedIds.has(m.id));

      commit('SCOPED_SET_MESSAGES', { conversationId, messages: mergeSteeredTranscripts(stored.messages, local) });
      commit('SCOPED_SET_SAVED_OUTPUT_ID', { conversationId, id: outputId });
      commit('SCOPED_SET_SAVED_CONTENT_HASH', { conversationId, contentHash: row.content_hash || null });
      if (row.title) commit('SCOPED_SET_SAVED_OUTPUT_TITLE', { conversationId, title: row.title });
      // Adopt the stored suggestions only when this tab has none of its own
      // for the adopted transcript; the anchor decides whether they still show.
      const adopted = state.conversations[conversationId];
      if (stored.suggestions && adopted && !isAnchoredTo(adopted.suggestions, adopted.messages)) {
        commit('SCOPED_SET_SUGGESTIONS', { conversationId, suggestions: stored.suggestions });
      }

      console.log(
        `[Chat] Restored ${stored.messages.length} stored messages for ${conversationId}`
        + `${unsaved.length ? ` and kept ${unsaved.length} unsaved` : ''}.`
      );
    },

    /**
     * Context & Cost → Compress: distil everything above the fold into one
     * summary and insert the fold marker. Nothing is deleted; the screen keeps
     * every message and the next turn sends summary + tail.
     *
     * `provider`/`model` are the caller's (global) selection; the per-
     * conversation override wins, exactly as it does for a send, so the
     * distiller is the model the conversation is actually running on.
     *
     * @returns {Promise<{ok:boolean, reason?:string, error?:string, marker?:object}>}
     */
    async compressConversation({ commit, state, dispatch }, { conversationId, provider, model, tokensBefore = null, keepTail } = {}) {
      const convId = conversationId || state.activeConversationId;
      const conv = convId ? state.conversations[convId] : null;
      if (!conv) return { ok: false, reason: 'no_conversation' };
      if (conv.isStreaming) return { ok: false, reason: 'streaming' };
      if (conv.isCompacting) return { ok: false, reason: 'in_flight' };

      const foldIndex = chooseFoldIndex(conv.messages, keepTail ? { keepTail } : undefined);
      if (foldIndex === -1) return { ok: false, reason: 'too_short' };

      const convAi = state.aiByConv[convId] || null;
      const useProvider = convAi?.provider && convAi?.model ? convAi.provider : provider;
      const useModel = convAi?.provider && convAi?.model ? convAi.model : model;
      if (!useProvider || !useModel) return { ok: false, reason: 'no_model' };

      // The distiller reads what the model would have read: the wire history
      // of the folded slice, which already honours any earlier fold.
      const foldable = conv.messages.slice(0, foldIndex);
      const tail = conv.messages.slice(foldIndex);
      const wire = buildChatHistory(foldable, useProvider, null);
      if (wire.length === 0) return { ok: false, reason: 'too_short' };
      const sourceFingerprint = JSON.stringify(wire);
      const boundaryId = tail[0]?.id;
      const foldedCount = foldable.filter((m) => m.role === 'user' || m.role === 'assistant').length;

      commit('SCOPED_SET_COMPACTING', { conversationId: convId, value: true, error: null });
      try {
        const serverConvId = conv.conversationId && !String(conv.conversationId).startsWith('temp-') ? conv.conversationId : null;
        const result = await requestCompaction({
          conversationId: serverConvId,
          messages: wire,
          provider: useProvider,
          model: useModel,
        });

        const before = Number(tokensBefore) > 0 ? Number(tokensBefore) : estimateUiMessagesTokens(foldable) + estimateUiMessagesTokens(tail);
        const after = estimateCompactionTokens(result.summary) + estimateUiMessagesTokens(tail);
        const marker = createCompactionMessage({
          summary: result.summary,
          foldedCount,
          tokensBefore: before,
          tokensAfter: after,
          estimatedCost: result.estimatedCost,
          provider: result.provider || useProvider,
          model: result.model || useModel,
          executionId: result.executionId || null,
          tokenUsage: result.tokenUsage || null,
        });

        // The slot may have moved on while the request was out (a floor pass,
        // a reattach). Re-derive the index against the CURRENT list so the
        // marker lands on the same boundary it was computed for.
        const liveConv = state.conversations[convId];
        const insertAt = liveConv?.messages.findIndex((m) => m.id === boundaryId) ?? -1;
        if (!boundaryId || insertAt < 0 || liveConv.isStreaming ||
            JSON.stringify(buildChatHistory(liveConv.messages.slice(0, insertAt), useProvider, null)) !== sourceFingerprint) {
          throw new Error('Conversation changed during compression. No summary was applied; try again.');
        }
        commit('SCOPED_INSERT_MESSAGE_AT', {
          conversationId: convId,
          index: insertAt,
          message: marker,
        });
        commit('SCOPED_SET_COMPACTING', { conversationId: convId, value: false, error: null });
        dispatch('autosaveConversation', { debounce: false, conversationId: convId });
        return { ok: true, marker, result };
      } catch (e) {
        const error = e?.message || 'Compression failed';
        console.error('[Chat] Compression failed:', error);
        commit('SCOPED_SET_COMPACTING', { conversationId: convId, value: false, error });
        return { ok: false, reason: 'failed', error };
      }
    },

    /** Remove the fold marker in force; the full history is sent again. */
    async undoCompaction({ commit, state, dispatch }, { conversationId } = {}) {
      const convId = conversationId || state.activeConversationId;
      const conv = convId ? state.conversations[convId] : null;
      if (!conv) return false;
      const idx = activeCompactionIndex(conv.messages);
      if (idx === -1) return false;
      commit('SCOPED_REMOVE_MESSAGE', { conversationId: convId, messageId: conv.messages[idx].id });
      commit('SCOPED_SET_COMPACTING', { conversationId: convId, value: false, error: null });
      dispatch('autosaveConversation', { debounce: false, conversationId: convId });
      return true;
    },

    /** The summary is the model's memory; the user may correct it in place. */
    async updateCompactionSummary({ commit, state, dispatch }, { conversationId, messageId, content } = {}) {
      const convId = conversationId || state.activeConversationId;
      if (!convId || !messageId) return false;
      commit('SCOPED_SET_MESSAGE_CONTENT', { conversationId: convId, messageId, content });
      // An explicit Save, like undo and editLastReply: written now, not after the
      // typing debounce. Debounced, it reached the server ~6s after the click
      // (measured), so closing the app in that window lost the edit.
      dispatch('autosaveConversation', { debounce: false, conversationId: convId });
      return true;
    },

    /**
     * Edit the latest assistant reply in place — no resend, no branch. See
     * assistantReplyEdit.js for why this cannot disturb the prompt cache.
     *
     * Saved locally first (that copy feeds the next turn's history), then
     * mirrored to the server transcript so other devices and stream recovery
     * do not resurrect the old words.
     *
     * @returns {Promise<{ ok: boolean, reason?: string, serverSynced?: boolean }>}
     */
    async editLastReply({ commit, state, dispatch }, { conversationId, messageId, content } = {}) {
      const convId = conversationId || state.activeConversationId;
      const conv = convId ? state.conversations[convId] : null;
      if (!conv) return { ok: false, reason: 'no-conversation' };
      if (conv.isStreaming || (conv._activeStreams || 0) > 0) return { ok: false, reason: 'streaming' };
      const newText = typeof content === 'string' ? content.trim() : '';
      if (!newText) return { ok: false, reason: 'empty' };
      if (!messageId || editableReplyId(conv.messages) !== messageId) return { ok: false, reason: 'not-latest-reply' };

      const previousText = closingText(conv.messages.find((m) => m.id === messageId));
      if (previousText.trim() === newText) return { ok: true, unchanged: true };

      commit('SCOPED_EDIT_LAST_REPLY', { conversationId: convId, messageId, content: newText });
      dispatch('autosaveConversation', { debounce: false, conversationId: convId });

      const serverConvId = conv.conversationId && !String(conv.conversationId).startsWith('temp-') ? conv.conversationId : null;
      if (!serverConvId) return { ok: true, serverSynced: false };
      const synced = await saveReplyEdit(serverConvId, { previousText, content: newText });
      if (!synced.ok) {
        console.warn(`[Chat] Reply edit kept locally; server transcript not updated (${synced.status}: ${synced.error})`);
      }
      return { ok: true, serverSynced: synced.ok };
    },

    /**
     * Delete a message and everything after it.
     *
     * Two copies hold the conversation and both are cut. The saved transcript
     * is written now, not debounced, so a reload or another device cannot
     * bring the deleted messages back. The provider log is cut too, or the
     * next server-run turn (a sub-chat report, a texted turn) would re-project
     * them from it. A server refusal keeps the local delete; the next typed
     * turn rewrites the log from this copy anyway.
     *
     * @returns {Promise<{ ok: boolean, reason?: string, removed?: number, serverSynced?: boolean }>}
     */
    async deleteFromMessage({ commit, state, dispatch }, { conversationId, messageId } = {}) {
      const convId = conversationId || state.activeConversationId;
      const conv = convId ? state.conversations[convId] : null;
      if (!conv) return { ok: false, reason: 'no-conversation' };
      if (conv.isStreaming || conv.isReattaching || (conv._activeStreams || 0) > 0) return { ok: false, reason: 'streaming' };
      const plan = deleteCut(conv.messages, messageId);
      if (!plan) return { ok: false, reason: 'not-found' };
      if (plan.emptied) return { ok: false, reason: 'would-empty' };

      commit('SCOPED_TRUNCATE_FROM', { conversationId: convId, messageId });
      const saving = dispatch('autosaveConversation', { debounce: false, conversationId: convId });

      const serverConvId = conv.conversationId && !String(conv.conversationId).startsWith('temp-') ? conv.conversationId : null;
      let serverSynced = false;
      if (serverConvId && plan.cut) {
        const synced = await truncateConversation(serverConvId, plan.cut);
        serverSynced = synced.ok;
        if (!synced.ok) console.warn(`[Chat] Delete kept locally; server transcript not cut (${synced.status}: ${synced.error})`);
      }
      await saving;
      return { ok: true, removed: plan.removed, serverSynced };
    },

    /**
     * Fork a new conversation from a message: everything up to and including
     * it, as a new saved conversation the caller then opens.
     *
     * The server forks its own state at the same point first (provider
     * transcript, prompt state, settings, data refs) and names the new
     * conversation, so the fork's first turn has the full context above the
     * cut rather than this client's lossy copy of it. When the server cannot
     * place the cut, the fork still happens from this transcript alone.
     *
     * @returns {Promise<{ ok: boolean, reason?: string, outputId?: string, conversationId?: string, contextCopied?: boolean }>}
     */
    async forkFromMessage({ state, dispatch, rootState }, { conversationId, messageId } = {}) {
      const convId = conversationId || state.activeConversationId;
      const conv = convId ? state.conversations[convId] : null;
      if (!conv) return { ok: false, reason: 'no-conversation' };
      if (conv.agentId) return { ok: false, reason: 'agent-chat' }; // agent chats are not saved conversations
      if (conv.isStreaming || conv.isReattaching || (conv._activeStreams || 0) > 0) return { ok: false, reason: 'streaming' };
      const plan = forkCut(conv.messages, messageId);
      if (!plan) return { ok: false, reason: 'not-found' };
      const token = localStorage.getItem('token');
      if (!token) return { ok: false, reason: 'signed-out' };

      const sourceConvId = conv.conversationId && !String(conv.conversationId).startsWith('temp-') ? conv.conversationId : null;
      let forkedId = null;
      if (sourceConvId && plan.cut) {
        const forked = await forkConversation(sourceConvId, plan.cut);
        if (forked.ok && forked.conversationId) forkedId = forked.conversationId;
        else console.warn(`[Chat] Fork carries this transcript only; server context not copied (${forked.status}: ${forked.error})`);
      }
      // A fork always gets an id of its own: never the source's, and never a
      // temp- id, which the server would neither persist state nor bindings for.
      const newConversationId = forkedId || crypto.randomUUID();

      const sourceTitle = (rootState?.contentOutputs?.outputs || []).find((o) => o.id === conv.savedOutputId)?.title
        || conv.savedOutputTitle
        || deriveTitle(conv.messages);
      const title = `Fork: ${sourceTitle}`;
      const snapshotStartedAt = Date.now();
      try {
        const response = await fetch(`${API_CONFIG.BASE_URL}/content-outputs/save`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            content: serializeTranscript({ conversationId: newConversationId, title, messages: plan.messages }),
            contentType: 'conversation',
            conversationId: newConversationId,
            isShareable: false,
            title,
          }),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const result = await response.json();
        if (result.output) {
          dispatch('contentOutputs/applyOutputMeta', { output: result.output, snapshotStartedAt }, { root: true });
        }
        return { ok: true, outputId: result.id, conversationId: newConversationId, contextCopied: !!forkedId };
      } catch (error) {
        console.error('[Chat] Fork could not be saved:', error);
        return { ok: false, reason: 'save-failed' };
      }
    },

    /**
     * Generate the quick-reply suggestions for ONE conversation.
     *
     * The result is written to the conversation that asked, never to the one
     * on screen when it lands, and only if that conversation has not moved
     * past the user turn the request was made for. Saved with the transcript.
     *
     * `force` regenerates even when a valid set exists — a new assistant
     * reply (a floor pass) can change what is worth suggesting without the
     * user having said anything new.
     *
     * @returns {Promise<boolean>} true when a new set was stored.
     */
    async fetchConversationSuggestions({ commit, state, dispatch }, { conversationId, provider, model, force = false } = {}) {
      const conv = conversationId ? state.conversations[conversationId] : null;
      if (!conv || conv.isLoadingSuggestions || conv.agentId) return false;
      if (!force && isAnchoredTo(conv.suggestions, conv.messages)) return false;
      const requestedFor = suggestionAnchor(conv.messages);
      if (!requestedFor) return false;

      commit('SCOPED_SET_SUGGESTIONS_LOADING', { conversationId, value: true });
      try {
        const items = await requestSuggestions({ messages: conv.messages, provider, model });
        // Evicted while the request was out: there is nowhere left to write.
        const slotKey = slotKeyOf(state, conv);
        if (!items || !slotKey) return false;
        const anchored = anchorSuggestions(items, conv.messages);
        // The user said something newer (or edited and resent) meanwhile, so
        // these answer a question the conversation has already moved past.
        if (
          !anchored ||
          anchored.anchor.userTurns !== requestedFor.userTurns ||
          anchored.anchor.lastUserHash !== requestedFor.lastUserHash
        ) {
          return false;
        }
        commit('SCOPED_SET_SUGGESTIONS', { conversationId: slotKey, suggestions: anchored });
        dispatch('autosaveConversation', { debounce: true, conversationId: slotKey });
        return true;
      } finally {
        const slotKey = slotKeyOf(state, conv);
        if (slotKey) commit('SCOPED_SET_SUGGESTIONS_LOADING', { conversationId: slotKey, value: false });
      }
    },

    /**
     * Autosave conversation with debouncing.
     * Accepts optional conversationId to save a background conversation.
     */
    async autosaveConversation({ commit, state, dispatch, rootState }, { debounce = true, conversationId } = {}) {
      // Determine which conversation to save
      const convId = conversationId || state.activeConversationId;
      const conv = convId ? state.conversations[convId] : null;

      // Read from conversation slot if available, else fall back to global state
      const messages = conv ? conv.messages : state.messages;
      const isSaving = conv ? conv.isSaving : state.isSaving;
      const agentId = conv ? conv.agentId : state.currentAgentId;
      const agentName = conv ? conv.agentName : state.currentAgentName;
      const savedOutputId = conv ? conv.savedOutputId : state.savedOutputId;
      const savedOutputTitle = conv ? conv.savedOutputTitle : state.savedOutputTitle;
      const currentConvId = conv ? conv.conversationId : state.currentConversationId;

      if (!state.autosaveEnabled || conv?.discarded) return;
      if (agentId) return; // Don't autosave agent chats
      if (isSaving) {
        requestResave(state, convId || ACTIVE_SLOT);
        return;
      }

      const meaningfulMessages = messages.filter((msg) => msg.role === 'user' || (msg.role === 'assistant' && !msg.showProviderSetup));
      if (meaningfulMessages.length === 0) return;

      // Clear existing debounce timer
      const existingTimer = conv ? conv.autosaveDebounceTimer : state.autosaveDebounceTimer;
      if (existingTimer) {
        clearTimeout(existingTimer);
        if (conv) {
          commit('SCOPED_SET_AUTOSAVE_TIMER', { conversationId: convId, timer: null });
        } else {
          commit('SET_AUTOSAVE_DEBOUNCE_TIMER', null);
        }
      }

      if (debounce) {
        const timer = setTimeout(() => {
          dispatch('autosaveConversation', { debounce: false, conversationId: convId });
        }, 3000);
        if (conv) {
          commit('SCOPED_SET_AUTOSAVE_TIMER', { conversationId: convId, timer });
        } else {
          commit('SET_AUTOSAVE_DEBOUNCE_TIMER', timer);
        }
        return;
      }

      // Perform the actual save
      if (conv) {
        commit('SCOPED_SET_IS_SAVING', { conversationId: convId, value: true });
        commit('SCOPED_SET_SAVE_STATUS', { conversationId: convId, status: 'saving' });
      } else {
        commit('SET_IS_SAVING', true);
        commit('SET_SAVE_STATUS', 'saving');
      }

      const token = localStorage.getItem('token');
      if (!token) {
        console.error('No authentication token found for autosave');
        if (conv) {
          commit('SCOPED_SET_IS_SAVING', { conversationId: convId, value: false });
          commit('SCOPED_SET_SAVE_STATUS', { conversationId: convId, status: 'error' });
        } else {
          commit('SET_IS_SAVING', false);
          commit('SET_SAVE_STATUS', 'error');
        }
        return;
      }

      try {
        // Resolve the title with this priority order so user renames are NEVER
        // overwritten by autosave's auto-generated title:
        //   1. Title currently in the contentOutputs cache (reflects renames).
        //   2. Cached savedOutputTitle on this conversation (from prior save/restore).
        //   3. Auto-generate from the first user message (only used on FIRST save).
        let conversationTitle = null;
        if (savedOutputId) {
          const cached = (rootState?.contentOutputs?.outputs || []).find((o) => o.id === savedOutputId);
          if (cached?.title) conversationTitle = cached.title;
        }
        if (!conversationTitle) conversationTitle = savedOutputTitle || null;
        if (!conversationTitle) {
          const firstUserMessage = messages.find((msg) => msg.role === 'user');
          const agentPrefix = agentId && agentName ? `[${agentName}] ` : '';          conversationTitle = firstUserMessage
            ? agentPrefix + safeTruncate(firstUserMessage.content, 100, '...')
            : agentPrefix + 'Untitled Conversation';
        }

        // Serialized by conversationTranscript, which is the ONE definition of
        // this payload — shared with the unified chats and the phone client so
        // the three copies of it cannot drift apart again.
        //
        // Note it persists {{IMAGE_REF:id}} tokens AS-IS rather than inlining
        // base64: generated images are already on disk server-side
        // (ImageStorage) and MessageItem resolves refs to /api/images/:id.
        // Inlining made image-heavy blobs ~6x larger (measured: 85% of a
        // typical 5.5MB conversation was duplicated base64) and slowed every
        // autosave, load, and JSON.parse round-trip.
        const serializedConversation = serializeTranscript({
          conversationId: currentConvId,
          title: conversationTitle,
          messages,
          agentId: agentId || null,
          agentName: agentName || null,
          suggestions: conv ? conv.suggestions : null,
        });

        // Saves never mark read — the email model. A save records that the
        // conversation changed; only the user opening it (the read PATCH in
        // loadSavedOutput) moves the watermark. There used to be a `viewing`
        // flag here that stamped the ACTIVE conversation read on every
        // autosave — selection is not attention, so a run finishing in the
        // selected chat while the user was on another screen was born read:
        // no dot, no chime. Stream-time chime noise is handled where it
        // belongs — notifiableUnreadIds excludes conversations that are
        // still streaming.
        const saveStartedAt = Date.now();

        const response = await fetch(`${API_CONFIG.BASE_URL}/content-outputs/save`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            id: savedOutputId,
            content: serializedConversation,
            contentType: 'conversation',
            conversationId: currentConvId,
            isShareable: false,
            title: conversationTitle,
            ...(conv?.savedContentHash ? { baseContentHash: conv.savedContentHash } : {}),
          }),
        });

        // ── THE SERVER REFUSED TO SHRINK THIS CONVERSATION ─────────────────
        //
        // 409 means this tab tried to overwrite a stored transcript that is
        // LONGER than the one it holds, without ever having loaded it. The
        // server kept its copy — nothing was lost — and we are now the side
        // that is wrong.
        //
        // So repair ourselves rather than retrying: pull the stored
        // transcript in and adopt it. This is what turns the guard from a
        // refusal into a recovery — a tab that reloaded into a short
        // transcript visibly gets its history back instead of quietly
        // continuing with a truncated one.
        if (conv?.discarded) return;
        if (response.status === 409) {
          const refusal = await response.json().catch(() => ({}));
          if (refusal.error === 'conversation_reset') {
            await dispatch('detachSavedOutput', savedOutputId);
            return;
          }
          if (refusal.error === 'transcript_stale') {
            // The server ran turns here while this tab was away (a sub-chat
            // reporting back) and kept them. Catch up, then save once more on
            // top of them. Never mid-stream: the turn's own end-of-stream save
            // comes back here once the slot is idle.
            console.warn(`[Autosave] ${convId} is behind the saved copy; catching up before saving.`);
            commit('SCOPED_SET_IS_SAVING', { conversationId: convId, value: false });
            commit('SCOPED_SET_SAVE_STATUS', { conversationId: convId, status: null });
            const caughtUp = await dispatch('catchUpConversation', { conversationId: convId });
            if (caughtUp?.adopted) dispatch('autosaveConversation', { debounce: false, conversationId: convId });
            // Busy right now (a turn is streaming): try again once it settles.
            else if (caughtUp?.reason === 'streaming' || caughtUp?.reason === 'changed') dispatch('autosaveConversation', { debounce: true, conversationId: convId });
            return;
          }
          console.warn(
            `[Autosave] Server refused a truncating save for ${convId}: `
            + `stored ${refusal.storedMessageCount} messages vs our ${refusal.incomingMessageCount}. `
            + 'Reloading the stored transcript.'
          );
          if (conv) {
            commit('SCOPED_SET_IS_SAVING', { conversationId: convId, value: false });
            commit('SCOPED_SET_SAVE_STATUS', { conversationId: convId, status: null });
          } else {
            commit('SET_IS_SAVING', false);
            commit('SET_SAVE_STATUS', null);
          }
          if (refusal.id) {
            // Naming the row is also what re-arms normal saving: once we hold
            // its id, later saves are no longer blind adoptions.
            dispatch('reconcileTruncatedConversation', {
              conversationId: convId,
              outputId: refusal.id,
            }).catch((e) => console.error('[Autosave] Reconcile failed:', e));
          }
          return;
        }

        if (!response.ok) {
          throw new Error(`HTTP error! status: ${response.status}`);
        }

        const result = await response.json();

        // The response carries the row's authoritative list metadata — merge
        // that ONE row instead of refetching the whole sidebar list (which is
        // what the conversation-saved event used to trigger, twice, on every
        // autosave). The realtime broadcast does the same for other tabs.
        if (result.output) {
          dispatch(
            'contentOutputs/applyOutputMeta',
            { output: result.output, snapshotStartedAt: saveStartedAt },
            { root: true }
          );
        }

        // The server ranks titles (an auto-title or a rename beats the
        // first-message title sent above), so cache what it STORED.
        const storedTitle = result.output?.title || conversationTitle;
        if (conv) {
          commit('SCOPED_SET_SAVED_OUTPUT_ID', { conversationId: convId, id: result.id });
          if (result.contentHash) commit('SCOPED_SET_SAVED_CONTENT_HASH', { conversationId: convId, contentHash: result.contentHash });
          commit('SCOPED_SET_SAVED_OUTPUT_TITLE', { conversationId: convId, title: storedTitle });
          commit('SCOPED_SET_IS_SAVING', { conversationId: convId, value: false });
          commit('SCOPED_SET_SAVE_STATUS', { conversationId: convId, status: 'saved' });
        } else {
          commit('SET_SAVED_OUTPUT_ID', result.id);
          commit('SET_SAVED_OUTPUT_TITLE', storedTitle);
          commit('SET_IS_SAVING', false);
          commit('SET_SAVE_STATUS', 'saved');
        }
        commit('SET_LAST_SAVE_TIMESTAMP', Date.now());
        if (takeResave(state, convId || ACTIVE_SLOT)) dispatch('autosaveConversation', { debounce: false, conversationId: convId });

        window.dispatchEvent(new CustomEvent('conversation-saved', { detail: { id: result.id } }));

        setTimeout(() => {
          const currentStatus = conv ? conv.saveStatus : state.saveStatus;
          if (currentStatus === 'saved') {
            if (conv) {
              commit('SCOPED_SET_SAVE_STATUS', { conversationId: convId, status: null });
            } else {
              commit('SET_SAVE_STATUS', null);
            }
          }
        }, 3000);

        console.log('[Autosave] Conversation saved successfully:', result.id);
      } catch (error) {
        console.error('[Autosave] Error saving conversation:', error);
        if (conv) {
          commit('SCOPED_SET_IS_SAVING', { conversationId: convId, value: false });
          commit('SCOPED_SET_SAVE_STATUS', { conversationId: convId, status: 'error' });
        } else {
          commit('SET_IS_SAVING', false);
          commit('SET_SAVE_STATUS', 'error');
        }
        // One more attempt carries the change that arrived during this one;
        // it runs only when such a change exists, so a failure cannot loop.
        if (takeResave(state, convId || ACTIVE_SLOT)) dispatch('autosaveConversation', { debounce: false, conversationId: convId });

        setTimeout(() => {
          const currentStatus = conv ? conv.saveStatus : state.saveStatus;
          if (currentStatus === 'error') {
            if (conv) {
              commit('SCOPED_SET_SAVE_STATUS', { conversationId: convId, status: null });
            } else {
              commit('SET_SAVE_STATUS', null);
            }
          }
        }, 5000);
      }
    },

    /**
     * Update conversation title
     */
    async updateConversationTitle({ commit, state }, { outputId, title }) {
      const token = localStorage.getItem('token');
      if (!token) {
        console.error('No authentication token found');
        throw new Error('Not authenticated');
      }

      try {
        const response = await fetch(`${API_CONFIG.BASE_URL}/content-outputs/${outputId}/rename`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ title }),
        });

        if (!response.ok) {
          throw new Error(`HTTP error! status: ${response.status}`);
        }

        const result = await response.json();

        // Cache the new title so autosave doesn't overwrite it
        if (state.savedOutputId === outputId) {
          commit('SET_SAVED_OUTPUT_TITLE', title);
        }
        // Also update the scoped per-conversation title
        for (const [convId, conv] of Object.entries(state.conversations)) {
          if (conv.savedOutputId === outputId) {
            commit('SCOPED_SET_SAVED_OUTPUT_TITLE', { conversationId: convId, title });
            break;
          }
        }

        // Patch the outputs list in place so the sidebar shows the new
        // title without a full contentOutputs/refreshOutputs refetch.
        commit('contentOutputs/PATCH_OUTPUT', { id: outputId, updates: { title } }, { root: true });

        // Dispatch event for any other listeners (kept for compatibility;
        // OutputList no longer needs to refetch on this event).
        window.dispatchEvent(new CustomEvent('conversation-renamed', { detail: { id: outputId, title } }));

        return result;
      } catch (error) {
        console.error('Error renaming conversation:', error);
        throw error;
      }
    },

    // ============================================
    // AGENT CHAT ACTIONS
    // ============================================

    /**
     * Switch to an agent chat context.
     * Uses per-conversation slots so agent chats persist independently.
     */
    switchToAgentChat({ commit, state, dispatch }, { agentId, agentName, agentAvatar }) {
      // The agent's LIVE slot. `agent-<id>` is only its birth name: the server
      // renames the slot to a real conversation id on the first turn
      // (MIGRATE_CONVERSATION_ID). Reconstructing the birth name instead of
      // looking the slot up opened a fresh EMPTY chat on every re-entry after
      // turn one.
      const agentConvId = findAgentConversationId(state.conversations, agentId) || `agent-${agentId}`;

      // Already on this agent AND already pointed at its slot.
      //
      // The second half is not redundant. activeConversationId can drift while
      // currentAgentId still names this agent (a reattach adopting a
      // conversation, a KeepAlive remount on a route that never runs Chat.vue's
      // initializeScreen guard). Returning early on the agent id alone then
      // left every following write — and the outbound history — addressed to
      // whatever conversation had drifted in.
      if (state.currentAgentId === agentId && state.activeConversationId === agentConvId) return;

      // Save the current main conversation ID before switching to agent chat
      if (!state.currentAgentId && state.activeConversationId) {
        state.savedMainConversationId = state.activeConversationId;
      }

      // Ensure the agent conversation slot exists
      commit('ENSURE_CONVERSATION', agentConvId);
      commit('SCOPED_SET_AGENT', { conversationId: agentConvId, agentId, agentName, agentAvatar });

      // Also save to legacy agent conversations for backward compatibility
      if (state.currentAgentId) {
        commit('SAVE_AGENT_CONVERSATION', { agentId: state.currentAgentId });
      }

      // Switch to the agent conversation
      commit('SET_ACTIVE_CONVERSATION', agentConvId);
      commit('SET_CURRENT_AGENT', { agentId, agentName, agentAvatar });

      // Load cached messages if available (backward compat with legacy cache)
      const cached = state.agentConversations[agentId];
      if (cached && state.conversations[agentConvId].messages.length === 0) {
        commit('SCOPED_SET_MESSAGES', { conversationId: agentConvId, messages: cached.messages });
      }

      // If no existing conversation, add welcome message
      if (state.conversations[agentConvId].messages.length === 0) {
        commit('SCOPED_ADD_MESSAGE', {
          conversationId: agentConvId,
          message: {
            id: `agent-welcome-${Date.now()}`,
            role: 'assistant',
            content: `Hi! I'm **${agentName}**. How can I help you today?`,
            timestamp: Date.now(),
            metadata: ['Agent Chat', `Agent: ${agentName}`],
          },
        });
      }

      console.log(`[Agent Chat] Switched to agent: ${agentName} (${agentId})`);
    },

    /**
     * Switch back to main chat (exit agent chat).
     * The agent conversation remains in the conversations map.
     */
    switchToMainChat({ commit, state }) {
      if (state.currentAgentId) {
        commit('SAVE_AGENT_CONVERSATION', { agentId: state.currentAgentId });
      }

      commit('CLEAR_CURRENT_AGENT');

      // Restore the saved main conversation, or start a fresh 'main' slot
      const mainConvId = state.savedMainConversationId || 'main';
      state.savedMainConversationId = null;
      commit('ENSURE_CONVERSATION', mainConvId);
      commit('SET_ACTIVE_CONVERSATION', mainConvId);

      console.log('[Agent Chat] Switched to main chat');
    },

    /**
     * Forget every in-memory copy of a saved conversation, so the next open
     * reloads it from the server.
     *
     * For when the server REPLACED a row's transcript (clearing the Main
     * chat). Opening a conversation reuses a cached slot whenever one holds
     * its savedOutputId, so a stale slot would be reopened as-is — and its
     * next autosave, naming the row by id, would write the old transcript
     * straight back over the cleared one. An emptied, detached slot can do
     * neither: autosave skips a slot with no messages.
     */
    detachSavedOutput({ commit, state }, outputId) {
      if (!outputId) return;
      for (const [convId, conv] of Object.entries(state.conversations)) {
        if (conv?.savedOutputId !== outputId) continue;
        conv.discarded = true;
        if (conv.autosaveDebounceTimer) clearTimeout(conv.autosaveDebounceTimer);
        commit('SCOPED_SET_AUTOSAVE_TIMER', { conversationId: convId, timer: null });
        commit('SCOPED_SET_SAVED_OUTPUT_ID', { conversationId: convId, id: null });
        commit('SCOPED_SET_MESSAGES', { conversationId: convId, messages: [] });
      }
    },

    /**
     * Clear an agent's conversation
     */
    clearAgentConversation({ commit, state, dispatch }, { agentId, agentName }) {
      // Clear from cache
      commit('CLEAR_AGENT_CONVERSATION', { agentId });

      // If we're currently in this agent's chat, reset and add welcome message
      if (state.currentAgentId === agentId) {
        commit('RESET_CHAT');

        const welcomeMessage = {
          id: `agent-welcome-${Date.now()}`,
          role: 'assistant',
          content: `Hi! I'm **${agentName || 'your agent'}**. How can I help you today?`,
          timestamp: Date.now(),
          metadata: ['Agent Chat', `Agent: ${agentName || 'Agent'}`],
        };
        commit('ADD_MESSAGE', welcomeMessage);
      }

      console.log(`[Agent Chat] Cleared conversation for agent: ${agentId}`);
    },

};
