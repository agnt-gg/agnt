import { API_CONFIG } from '@/tt.config.js';
import { reconcileCompactedTranscript } from '../../../../../backend/src/utils/compactedTranscript.js';
import { resolveChannelEnabledTools } from '@/services/chatChannelConfig.js';
import { emitSteer, emitClearSteer } from '@/services/realtimeSocket.js';
import { reattachRun, cancelRun, fetchConversation } from '@/services/chatService.js';
import { serverMessagesToUi, transcriptSubstance } from '@/services/chatStreamReducer.js';
import { markRunStarted, markRunEnded } from '@/services/inflightRuns.js';
import { consumeVoiceTurn } from '@/services/voiceTurn.js';
import { getClientId } from '@/services/clientId.js';
import { waitForPendingCatchUp, ORCHESTRATOR_CHANNEL_KEY, FLOOR_TURN_BUDGET, speakerOfMessage, findTextMentions, buildChatHistory, syncMirror } from './chatHelpers.js';
import { handleScopedStreamEvent } from './chatStreamEvents.js';

export const chatStreamActions = {
    receiveNewMessage({ commit }, messageData) {
      commit('RECEIVE_MESSAGE', messageData);
    },
    createThreadFromMessage({ commit }, messageId) {
      commit('CREATE_THREAD', messageId);
    },
    addMessageToThread({ commit }, messageData) {
      commit('ADD_MESSAGE_TO_THREAD', messageData);
    },
    incrementMessageCount({ commit }) {
      commit('INCREMENT_MESSAGE_COUNT');
    },

    /**
     * Send a mid-turn steer over the socket. Backend stashes it and drains
     * between tool rounds (appending to the last tool-result message) or, if
     * the turn ends without another tool round, the frontend's auto-fire
     * watcher sends the text as a fresh user turn.
     */
    async steerInFlight({ commit, state }, { content }) {
      const conversationId = state.currentConversationId;
      if (!conversationId) return { ok: false, error: 'no_conversation' };
      const text = (content || '').trim();
      if (!text) return { ok: false, error: 'empty' };
      const resp = await emitSteer(conversationId, text);
      if (resp?.ok) {
        // The SAME id the socket call was addressed to. One id for the remote
        // stash and the local buffer means they cannot drift apart.
        commit('SCOPED_SET_PENDING_STEER', { conversationId, content: text });
      }
      return resp;
    },

    /**
     * Cancel a pending steer — user clicked the X on the chip before it
     * was drained at a tool-round seam OR auto-fired at turn end.
     */
    async cancelSteer({ commit, state }) {
      const conversationId = state.currentConversationId;
      // Always clear locally so the chip disappears immediately.
      commit('CLEAR_PENDING_STEER');
      if (conversationId) {
        emitClearSteer(conversationId).catch(() => {});
      }
    },

    /**
     * Start a streaming conversation that persists across screen changes.
     * Supports multiple concurrent streams — each conversation gets its own slot.
     *
     * RETURNS the conversation id this turn was written to, AFTER any
     * temp-id → server-id migration. Callers that fire several turns in a row
     * (multi-agent @ mentions) must thread it into the next call: re-reading
     * `activeConversationId` between turns lets a chat switch mid-sequence
     * redirect the remaining agents into whatever the user opened.
     */
    async startStreamingConversation(
      { commit, state, dispatch, rootState },
      { userInput, files = [], provider, model, reasoningValue = 'default', reasoningEnabled = false, mentionedAgent = null, isFloorDispatch = false, conversationId = null, skipLocalAnswer = false },
    ) {
      // A send right after the page wakes must build on the turns the server
      // ran meanwhile, not on the copy this tab held when it went to sleep.
      await waitForPendingCatchUp();

      // Determine which conversation to stream in. An EXPLICIT conversationId
      // (floor dispatches) is authoritative — resolving the ACTIVE conversation
      // at dispatch time is the cross-conversation bleed bug: the user switches
      // chats between 'done' and the dispatch, and the agent's turn follows
      // their eyes into the wrong conversation. Same defect class as the canvas
      // workspace binding: a write must carry its address, not look it up when
      // it executes.
      let convId = conversationId || state.activeConversationId || state.currentConversationId || `temp-${Date.now()}`;

      // Per-conversation guard: one stream owns a conversation at a time.
      //
      // Mentions used to be exempt so the old Promise.all fan-out could run
      // several agents at once. Every caller is sequential now (Chat.vue sends
      // mentioned agents one after another, floor passes and steers only
      // dispatch into an idle slot, and a submit during a live turn becomes a
      // steer). The exemption's only remaining effect was to let a tagged
      // send skip the temp-id -> server-id migration below, which left the
      // browser on an id the server never knew: every later turn arrived
      // without a conversationId and was minted as a NEW conversation, and
      // every other signed-in client dutifully saved each one as a chat.
      const existingConv = state.conversations[convId];
      if (existingConv && existingConv.isStreaming) {
        console.warn('[Chat] This conversation is already streaming, ignoring new request');
        return convId;
      }

      // Ensure conversation slot exists
      commit('ENSURE_CONVERSATION', convId);
      if (!state.activeConversationId) {
        commit('SET_ACTIVE_CONVERSATION', convId);
      }

      // A HUMAN send preempts any pending agent floor passes — the queued
      // agents were reacting to a floor that no longer exists. (Floor
      // dispatches themselves must not clear the very queue they drain.)
      if (!isFloorDispatch) {
        commit('SCOPED_RESET_FLOOR', { conversationId: convId });
      }

      // Track concurrent streams so isStreaming stays true until ALL finish
      const conv0 = state.conversations[convId];
      conv0._activeStreams = (conv0._activeStreams || 0) + 1;

      commit('SCOPED_SET_STREAMING', { conversationId: convId, value: true });

      const token = localStorage.getItem('token');
      // Read messages from the conversation slot — includes tool call context
      const conv = state.conversations[convId];

      // Per-conversation AI override wins over the caller-passed (global)
      // selection — floor dispatches and goal auto-fires pass the global pair,
      // so resolving HERE covers every caller. When the override wins, the
      // turn must NOT be written back as the account-wide default.
      const convAi = state.aiByConv[convId] || null;
      const hasConvAiOverride = !!(convAi && convAi.provider && convAi.model);

      // ROUTING MODE for this conversation.
      //
      // A stored pair IS a pin (that is how every pre-routing conversation was
      // saved), so it wins. Otherwise the conversation's own mode applies, and
      // absent that we send 'default' — which is the fix for the papercut this
      // whole field exists for: the orchestrator used to pin a concrete pair on
      // EVERY send, so the server's agent→user→auto resolution ladder was
      // unreachable and "follow my global setting" could not be expressed.
      const convRoutingMode = hasConvAiOverride
        ? 'pinned'
        : (state.routingModeByConv?.[convId] || 'default');
      const deferToServer = convRoutingMode !== 'pinned';

      const effectiveProvider = hasConvAiOverride ? convAi.provider : provider;
      const effectiveModel = hasConvAiOverride ? convAi.model : model;

      // What actually goes on the wire. Omitting the pair is the mechanism
      // that hands the choice to the server; sending it would be read as a pin.
      const wireProvider = deferToServer ? undefined : effectiveProvider;
      const wireModel = deferToServer ? undefined : effectiveModel;

      // Resolve the responding speaker BEFORE rendering history — the shared
      // transcript is rendered from that speaker's point of view (their own
      // turns as 'assistant', everyone else attributed as 'user').
      const resolvedAgentId = mentionedAgent?.id || conv.agentId || null;
      const historyViewer = resolvedAgentId && resolvedAgentId !== 'agent-chat'
        ? { id: resolvedAgentId, name: mentionedAgent?.name || conv.agentName || null }
        : null;
      const chatHistory = buildChatHistory(conv.messages, effectiveProvider, historyViewer, {
        // In the agent's own dedicated conversation, unattributed legacy
        // assistant turns are the agent's (it is the only responder there).
        assumeOwnAssistant: !!historyViewer && resolvedAgentId === conv.agentId,
      });

      // Remove duplicate trailing user message if it matches what we're about to send
      const deduped = chatHistory.length > 0 &&
        chatHistory[chatHistory.length - 1].content === userInput &&
        chatHistory[chatHistory.length - 1].role === 'user'
        ? chatHistory.slice(0, -1)
        : chatHistory;

      // This turn's own bubble, when the caller put one in the transcript: the
      // newest user message, provided it is the text being sent. Its id rides
      // to the server so a reattach or another tab rebuilds THIS message rather
      // than minting a second one that no id-keyed merge can recognise. Turns
      // with no bubble (floor passes) send none and keep the text fallback.
      let userMessageId;
      for (let i = conv.messages.length - 1; i >= 0; i--) {
        if (conv.messages[i].role !== 'user') continue;
        if (conv.messages[i].content === userInput) userMessageId = conv.messages[i].id || undefined;
        break;
      }

      // Create abort controller for this stream
      const abortController = new AbortController();
      commit('SCOPED_SET_ABORT_CONTROLLER', { conversationId: convId, controller: abortController });

      // Capture convId in closure so SSE events route to the right conversation
      // even if the user switches away from this conversation mid-stream
      const capturedConvId = convId;

      try {
        let body;
        const headers = {};
        if (token) {
          headers['Authorization'] = `Bearer ${token}`;
        }
        /**
         * SAY WHO IS SENDING, OR EVERY ECHO GUARD IS BLIND.
         *
         * The server stamps run:started and every chat:* mirror broadcast with
         * this id, and both receiving guards (adoptAnnouncedRun,
         * handleRealtimeChatEvent) treat an UNSTAMPED event as someone else's
         * — deliberately, because never showing another device's turn is worse
         * than a duplicate (clientId.js). chatService.streamChat always sent
         * this header; this hand-built request did not, so the sender's own
         * announcement came back unlabelled, the client adopted its own run,
         * and the SSE replay raced the live stream into one slot — the
         * duplicated first answer of every new conversation.
         */
        headers['X-AGNT-Client-Id'] = getClientId();
        const normalizedReasoningValue = typeof reasoningValue === 'string' && reasoningValue.trim()
          ? reasoningValue.trim().toLowerCase()
          : 'default';
        const derivedReasoningEnabled = normalizedReasoningValue !== 'default' &&
          normalizedReasoningValue !== 'off' &&
          normalizedReasoningValue !== 'none';
        const effectiveReasoningEnabled = reasoningEnabled || derivedReasoningEnabled;

        // (resolvedAgentId computed above, before history rendering)

        // Resolve per-conversation skill/goal bindings (set via /skill, /goal).
        // These get sent on every turn so the orchestrator can prepend the
        // skill instructions to the system prompt and load goal context.
        // We also forward the full `instructions` text inline because
        // filesystem-discovered skills carry synthetic ids (`fs-*`) that
        // SkillModel.findById can't resolve — the backend uses the inline
        // text when provided and falls back to a DB lookup otherwise.
        const activeSkill = state.activeSkillByConv[convId] || null;
        const activeGoal = state.activeGoalByConv[convId] || null;
        const resolvedSkillId = activeSkill?.id || null;
        const resolvedGoalId = activeGoal?.id || null;
        const resolvedSkillInstructions = activeSkill?.instructions || null;
        const resolvedSkillName = activeSkill?.name || activeSkill?.slug || null;
        const resolvedSkillDescription = activeSkill?.description || null;
        const resolvedSkillAllowedTools = activeSkill?.allowed_tools || activeSkill?.allowedTools || null;

        if (activeSkill || activeGoal) {
          console.log('[Chat] Sending request with bound context:', {
            convId,
            skillId: resolvedSkillId,
            skillName: resolvedSkillName,
            skillInstructionsLen: (resolvedSkillInstructions || '').length,
            goalId: resolvedGoalId,
          });
        }

        // Will this answer be SPOKEN as well as shown? Consumed here, once,
        // so the backend can ask for a spoken opening register
        // (system-prompts/voiceRegister.js). A typed turn during a live voice
        // session is not spoken and must not be marked — see voiceTurn.js.
        const isVoiceTurn = consumeVoiceTurn(userInput);

        // Use FormData if files are present, otherwise use JSON
        if (files && files.length > 0) {
          const formData = new FormData();
          formData.append('message', userInput);
          if (userMessageId) formData.append('userMessageId', userMessageId);
          if (isVoiceTurn) formData.append('voiceMode', 'true');
          formData.append('history', JSON.stringify(deduped));
          if (conv.conversationId && !conv.conversationId.startsWith('temp-')) {
            formData.append('conversationId', conv.conversationId);
          }
          if (wireProvider) formData.append('provider', wireProvider);
          if (wireModel) formData.append('model', wireModel);
          formData.append('routingMode', convRoutingMode);
          if (hasConvAiOverride) {
            // Turn-only provider — the backend normalizes the string 'false'.
            formData.append('persistDefault', 'false');
          }
          if (normalizedReasoningValue !== 'default') {
            formData.append('reasoningValue', normalizedReasoningValue);
          }
          if (effectiveReasoningEnabled) {
            formData.append('reasoningEnabled', 'true');
          }
          if (resolvedAgentId) {
            formData.append('agentId', resolvedAgentId);
          }
          if (resolvedSkillId) {
            formData.append('skillId', resolvedSkillId);
          }
          if (resolvedSkillInstructions) {
            formData.append('skillInstructions', resolvedSkillInstructions);
          }
          if (resolvedSkillName) {
            formData.append('skillName', resolvedSkillName);
          }
          if (resolvedSkillDescription) {
            formData.append('skillDescription', resolvedSkillDescription);
          }
          if (resolvedSkillAllowedTools) {
            formData.append(
              'skillAllowedTools',
              typeof resolvedSkillAllowedTools === 'string'
                ? resolvedSkillAllowedTools
                : JSON.stringify(resolvedSkillAllowedTools),
            );
          }
          if (resolvedGoalId) {
            formData.append('goalId', resolvedGoalId);
          }
          if (skipLocalAnswer) {
            formData.append('skipLocalAnswer', 'true');
          }
          // Send enabled tools — per-channel override wins, falls back to
          // legacy global key for users who haven't configured this chat yet.
          // We send the array even when it is *empty* so the backend can
          // distinguish "user unchecked everything" (`[]`) from "user has no
          // opinion" (field absent). Without this, turning off all tools
          // silently fell through to the no-selection branch and the LLM
          // still received every tool.
          const channelTools = resolveChannelEnabledTools(ORCHESTRATOR_CHANNEL_KEY);
          if (Array.isArray(channelTools)) {
            formData.append('enabledTools', JSON.stringify(channelTools));
          }

          files.forEach((file) => {
            formData.append('files', file);
          });

          body = formData;
        } else {
          headers['Content-Type'] = 'application/json';
          // Respect the "no opinion" / "explicit zero tools" distinction the
          // backend now enforces. `resolveChannelEnabledTools` returns
          // `undefined` when the user has never configured this channel —
          // omit the key entirely in that case so the backend uses defaults.
          const channelToolsForJson = resolveChannelEnabledTools(ORCHESTRATOR_CHANNEL_KEY);
          body = JSON.stringify({
            message: userInput,
            userMessageId,
            history: deduped,
            conversationId: conv.conversationId && !conv.conversationId.startsWith('temp-') ? conv.conversationId : undefined,
            provider: wireProvider,
            model: wireModel,
            routingMode: convRoutingMode,
            persistDefault: hasConvAiOverride ? false : undefined,
            reasoningValue: normalizedReasoningValue !== 'default' ? normalizedReasoningValue : undefined,
            reasoningEnabled: effectiveReasoningEnabled || undefined,
            agentId: resolvedAgentId || undefined,
            skillId: resolvedSkillId || undefined,
            skillInstructions: resolvedSkillInstructions || undefined,
            skillName: resolvedSkillName || undefined,
            skillDescription: resolvedSkillDescription || undefined,
            skillAllowedTools: resolvedSkillAllowedTools || undefined,
            goalId: resolvedGoalId || undefined,
            // undefined → field omitted by JSON.stringify; array (incl. []) → preserved
            enabledTools: Array.isArray(channelToolsForJson) ? channelToolsForJson : undefined,
            voiceMode: isVoiceTurn || undefined,
            // Regenerate asks a model again rather than repeating a remembered reply.
            skipLocalAnswer: skipLocalAnswer || undefined,
          });
        }

        const response = await fetch(`${API_CONFIG.BASE_URL}/orchestrator/chat`, {
          method: 'POST',
          headers: headers,
          body: body,
          signal: abortController.signal,
        });

        if (!response.ok) {
          let errorText;
          try {
            const text = await response.text();
            try {
              const json = JSON.parse(text);
              errorText = json.error || json.message || text;
            } catch {
              errorText = text.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
            }
          } catch {
            errorText = response.statusText || 'Unknown error';
          }
          throw new Error(`Server error (${response.status}): ${errorText}`);
        }

        if (!response.body) {
          throw new Error('No response body from server');
        }

        const reader = response.body.getReader();
        commit('SCOPED_SET_STREAM_READER', { conversationId: capturedConvId, reader });

        const decoder = new TextDecoder();
        let buffer = '';
        // Track the current conversation ID (may change on conversation_started event)
        let activeConvId = capturedConvId;
        // Did the server actually FINISH this turn? A stream that ends without
        // 'done'/'error' died in transport (backend restart, socket drop,
        // renderer reload race) — the run itself is usually still alive or
        // already completed server-side, so that case gets recovery, not a
        // silent mid-word truncation.
        let sawTerminal = false;

        // Process stream — returns a promise that resolves when the stream ends
        // so callers can await sequential streams (e.g. multi-agent mentions)
        const processStream = () => new Promise((resolveStream) => {
          (async () => {
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) {
                // Decrement concurrent stream counter; only clear isStreaming when all done
                const doneConv = state.conversations[activeConvId];
                if (doneConv) {
                  doneConv._activeStreams = Math.max(0, (doneConv._activeStreams || 1) - 1);
                  if (doneConv._activeStreams === 0) {
                    commit('SCOPED_SET_STREAMING', { conversationId: activeConvId, value: false });
                  }
                }
                commit('SCOPED_SET_STREAM_READER', { conversationId: activeConvId, reader: null });
                commit('SCOPED_SET_ABORT_CONTROLLER', { conversationId: activeConvId, controller: null });
                // Reader exhausted WITHOUT a terminal event = transport death,
                // not turn completion. (User Stop also lands here via
                // reader.cancel(), but Stop aborts the controller first — the
                // signal check keeps deliberate stops out of recovery.)
                if (!sawTerminal && !abortController.signal.aborted) {
                  await dispatch('recoverInterruptedStream', { conversationId: activeConvId });
                }
                resolveStream();
                break;
              }

              buffer += decoder.decode(value, { stream: true });
              const lines = buffer.split('\n\n');
              buffer = lines.pop() || '';

              for (const line of lines) {
                if (line.startsWith('event: ')) {
                  const eventLine = line.substring(7);
                  const dataLine = eventLine.substring(eventLine.indexOf('\n') + 6);
                  const eventName = eventLine.split('\n')[0].trim();
                  if (eventName === 'done' || eventName === 'error') sawTerminal = true;

                  try {
                    const data = JSON.parse(dataLine);

                    // Handle conversation_started: migrate temp ID to server-assigned ID.
                    // Unconditional — this stream is the only one in the slot, so it is
                    // the one that must adopt the id the server minted for it.
                    if (eventName === 'conversation_started' && data.conversationId) {
                      const oldId = activeConvId;
                      if (oldId !== data.conversationId) {
                        commit('MIGRATE_CONVERSATION_ID', { oldId, newId: data.conversationId });
                        commit('MIGRATE_CONTEXT_BINDINGS', { oldId, newId: data.conversationId });
                        // An AI override picked before the first message was
                        // keyed on the temp id and couldn't be persisted —
                        // persist it now under the server-assigned id.
                        if (state.aiByConv[data.conversationId]) {
                          dispatch('persistConversationAi', { conversationId: data.conversationId });
                        }
                        activeConvId = data.conversationId;
                      }
                      // Note the in-flight turn under its SERVER id (the temp id
                      // is unknown to the backend and cannot be reattached to).
                      markRunStarted(data.conversationId, { chatType: 'orchestrator', channelKey: null });
                    }

                    // Emit event to all registered callbacks.
                    // Pass activeConvId so consumers can filter events for
                    // conversations the user isn't currently viewing.
                    state.streamEventCallbacks.forEach((callback) => {
                      try {
                        callback(eventName, data, activeConvId);
                      } catch (callbackError) {
                        console.error('Error in stream event callback:', callbackError);
                      }
                    });

                    // Handle core events in store — scoped to this conversation
                    handleScopedStreamEvent({ commit, state, dispatch }, eventName, data, activeConvId);
                  } catch (e) {
                    console.error('Error parsing stream data:', e, 'Raw data:', dataLine);
                    if (eventName === 'error') {
                      handleScopedStreamEvent({ commit, state, dispatch }, 'error', {
                        error: `Stream error (unparseable response): ${dataLine?.substring(0, 200) || 'No data'}`,
                      }, activeConvId);
                    }
                  }
                }
              }
            }
          } catch (error) {
            if (error.name === 'AbortError') {
              console.log('Stream aborted by user');
            } else {
              console.error('Error processing stream:', error);
              commit('SCOPED_SET_STREAM_READER', { conversationId: activeConvId, reader: null });
              commit('SCOPED_SET_ABORT_CONTROLLER', { conversationId: activeConvId, controller: null });
            }
            // Decrement counter on error too
            const errConv = state.conversations[activeConvId];
            if (errConv) {
              errConv._activeStreams = Math.max(0, (errConv._activeStreams || 1) - 1);
              if (errConv._activeStreams === 0) {
                commit('SCOPED_SET_STREAMING', { conversationId: activeConvId, value: false });
              }
            }
            // A thrown read (network reset, backend restart) is the same
            // transport death as a premature done — recover, don't truncate.
            if (error.name !== 'AbortError' && !abortController.signal.aborted) {
              await dispatch('recoverInterruptedStream', { conversationId: activeConvId });
            }
            resolveStream();
          }
          })();
        });

        await processStream();
        // The id AFTER migration — `conversation_started` renames a temp slot
        // to the server's real id partway through this stream.
        return activeConvId;
      } catch (error) {
        console.error('Error starting stream:', error);
        commit('SCOPED_SET_STREAMING', { conversationId: capturedConvId, value: false });
        commit('SCOPED_SET_STREAM_READER', { conversationId: capturedConvId, reader: null });
        commit('SCOPED_SET_ABORT_CONTROLLER', { conversationId: capturedConvId, controller: null });

        const errorMessage = error.message || 'An unexpected error occurred.';
        const errorMessageId = `msg-${Date.now()}-error`;
        commit('SCOPED_ADD_MESSAGE', {
          conversationId: capturedConvId,
          message: {
            id: errorMessageId,
            role: 'assistant',
            content: `Sorry, I encountered an error: ${errorMessage}`,
            timestamp: Date.now(),
            metadata: ['Error'],
          },
        });
        return capturedConvId;
      }
    },

    /**
     * Scan the turn's finished assistant message for text @AgentName mentions
     * and queue floor passes for them. This is the ZERO-FRICTION group-chat
     * path — any speaker (Annie or an agent) just writes @Name in its reply,
     * no tool call required. Runs on 'done', immediately before the queue
     * drains, so text mentions and mention_agent tool passes share one
     * scheduler and one set of guards (budget, cycle, preemption, dedupe).
     */
    queueTextMentionFloorPasses({ commit, state, rootState }, { conversationId }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      const messages = conv.messages || [];
      let last = null;
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'assistant') { last = messages[i]; break; }
      }
      if (!last || !last.content) return;
      const speaker = speakerOfMessage(last);
      const exclude = speaker.type === 'agent' ? speaker : null;
      const mentioned = findTextMentions(last.content, rootState.agents?.agents || [], exclude);
      for (const agent of mentioned) {
        commit('SCOPED_QUEUE_FLOOR_PASS', { conversationId, agent });
      }
    },

    /**
     * Drain the group-chat floor queue: dispatch the next agent queued by a
     * mention_agent floor pass. Called from the 'done' stream event, so each
     * dispatched agent's own 'done' drains the next entry — sequential by
     * construction, every speaker sees all prior replies.
     *
     * Guards (non-negotiable — an agent↔agent mention loop is an unbounded
     * token fire):
     *  - FLOOR_TURN_BUDGET agent-initiated turns per human message
     *  - self-repeat cycle guard (an agent can never immediately follow itself)
     *  - a new human message resets the queue (see startStreamingConversation)
     */
    /**
     * Send a steer whose turn ended before the backend ever applied it.
     *
     * A steer is aimed at ONE conversation's turn. If the backend drained it at
     * a tool-round seam, `steering_applied` already cleared the buffer and put
     * the text in the transcript. If the turn ended first, the text is still
     * parked and has to go as a fresh user turn — into the conversation it was
     * aimed at, NEVER the one the user happens to be looking at now.
     *
     * WHY THIS IS IN THE STORE, NEXT TO processFloorQueue
     * ---------------------------------------------------
     * Same trigger, same target rule, so it belongs in the same place. The old
     * implementation lived in Chat.vue and read the FLAT mirror
     * (`state.chat.pendingSteer`), which always names the conversation ON
     * SCREEN. Identical to the owner until the user clicks away, and then:
     *
     *   1. the owning conversation's steer was never drained, because the view
     *      doing the draining was looking somewhere else, and
     *   2. `syncMirror` re-published that stale text into the flat mirror when
     *      the user came BACK, which tripped `watch(pendingSteer)` and sent it
     *      a second time.
     *
     * That is the duplicate-message bug: one utterance, two runs — and because
     * the buffer appends, the next utterance went out joined to the stale one
     * by a newline. Hydrating a mirror is not a user action and must never
     * send anything, so that watcher is gone and the drain is edge-triggered
     * by the stream ending, here, where the owning id is known.
     */
    async drainPendingSteer({ commit, state, dispatch, rootState }, { conversationId }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      if (conv.isStreaming) return; // another stream took the conversation
      const steer = conv.pendingSteer;
      if (!steer) return;

      // Cleared BEFORE the send. Two terminators can fire for one run ('done'
      // racing a 'run_ended'), and a re-entrant drain must find an empty
      // buffer. A steer lost to a failed send is a visible failure; a steer
      // that resends for ever is not.
      commit('SCOPED_CLEAR_PENDING_STEER', { conversationId });

      // The user must SEE what they said. startStreamingConversation sends a
      // turn but never draws its bubble (Chat.vue's submit does that), so a
      // steer that missed every tool seam used to go out invisibly: the agent
      // answered it, the transcript never showed it. It lands directly after
      // the reply it interrupted, marked as a steer. The id is deliberately
      // NOT legacy-shaped (msg-steer-<digits>) so replay repair never touches it.
      const interrupted = [...conv.messages].reverse().find((message) => message.role === 'assistant');
      const now = Date.now();
      commit('SCOPED_ADD_MESSAGE', {
        conversationId,
        message: {
          id: `msg-${now}-steer`,
          role: 'user',
          content: steer,
          timestamp: now,
          steered: true,
          ...(interrupted?.id ? { steerAfterMessageId: interrupted.id } : {}),
        },
      });

      await dispatch('startStreamingConversation', {
        userInput: steer,
        files: [],
        provider: rootState.aiProvider?.selectedProvider,
        model: rootState.aiProvider?.selectedModel,
        reasoningValue: rootState.aiProvider?.reasoningValue,
        reasoningEnabled: rootState.aiProvider?.reasoningEnabled,
        // The steer belongs to the conversation whose turn it was aimed at —
        // NEVER the conversation the user happens to be looking at now.
        conversationId,
      });
    },

    async processFloorQueue({ commit, state, dispatch, rootState }, { conversationId }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      if (conv.isStreaming) return; // another stream took the conversation
      const queue = conv.floorQueue || [];
      if (queue.length === 0) return;

      if ((conv.floorTurnsUsed || 0) >= FLOOR_TURN_BUDGET) {
        console.warn(`[Floor] Turn budget (${FLOOR_TURN_BUDGET}) exhausted — floor returns to the user; dropping ${queue.length} queued pass(es)`);
        commit('SCOPED_RESET_FLOOR', { conversationId });
        return;
      }

      const next = queue[0];
      if (conv.lastFloorAgentId === next.id) {
        console.warn(`[Floor] Cycle guard: @${next.name || next.id} would immediately follow itself — floor returns to the user`);
        commit('SCOPED_RESET_FLOOR', { conversationId });
        return;
      }

      commit('SCOPED_FLOOR_DISPATCHED', { conversationId, agentId: next.id });
      console.log(`[Floor] Dispatching @${next.name || next.id} (turn ${conv.floorTurnsUsed} of ${FLOOR_TURN_BUDGET})`);

      await dispatch('startStreamingConversation', {
        userInput: next.note
          ? `[Floor] @${next.name || 'agent'}, you have the floor. ${next.note}`
          : `[Floor] @${next.name || 'agent'}, you have the floor — respond to the conversation above.`,
        files: [],
        provider: rootState.aiProvider?.selectedProvider,
        model: rootState.aiProvider?.selectedModel,
        reasoningValue: rootState.aiProvider?.reasoningValue,
        reasoningEnabled: rootState.aiProvider?.reasoningEnabled,
        mentionedAgent: { id: next.id, name: next.name, avatar: next.icon },
        isFloorDispatch: true,
        // The floor pass belongs to the conversation whose 'done' queued it —
        // NEVER the conversation the user happens to be looking at now.
        conversationId,
      });
    },

    /**
     * Rejoin a turn that was still generating when this tab last went away.
     *
     * The server replays the turn from `conversation_started` and then continues
     * live, so these events land in the same handler a fresh stream uses and
     * converge on the same state — no separate catch-up path to keep in sync.
     *
     * @returns {Promise<boolean>} true when a live run was found and consumed.
     */
    async reattachConversation({ commit, state, dispatch }, conversationId) {
      if (!conversationId || String(conversationId).startsWith('temp-')) return false;

      const existing = state.conversations[conversationId];
      // isReattaching as well as isStreaming: two announcements for the same
      // run (or an announcement racing boot resume) would otherwise open two
      // replays of one turn into one slot.
      if (existing && (existing.isStreaming || existing.isReattaching)) return false;

      commit('ENSURE_CONVERSATION', conversationId);
      // Claimed BEFORE the request goes out — the round trip is exactly the
      // window in which the socket mirror would write content the replay is
      // about to deliver again.
      commit('SCOPED_SET_REATTACHING', { conversationId, value: true });

      const abortController = new AbortController();
      commit('SCOPED_SET_ABORT_CONTROLLER', { conversationId, controller: abortController });

      // Only raise the streaming indicator once the server has actually sent
      // something — otherwise every page load would flash a spinner.
      let live = false;

      try {
        return await reattachRun({
          conversationId,
          signal: abortController.signal,
          onEvent: (eventName, data) => {
            if (!live) {
              live = true;
              commit('SCOPED_SET_STREAMING', { conversationId, value: true });
              // Post-reload fork prevention: if the user is staring at a BLANK
              // temp conversation (nothing typed yet), surface the resumed run
              // there instead of leaving it invisible in a background slot —
              // an invisible resume is what makes users re-ask the question in
              // a fresh thread, forking the conversation server-side.
              const activeId = state.activeConversationId;
              if (
                activeId &&
                activeId !== conversationId &&
                String(activeId).startsWith('temp-') &&
                !(state.conversations[activeId]?.messages || []).some((m) => m.role === 'user')
              ) {
                commit('SET_ACTIVE_CONVERSATION', conversationId);
              }
            }
            state.streamEventCallbacks.forEach((callback) => {
              try {
                callback(eventName, data, conversationId);
              } catch (callbackError) {
                console.error('Error in stream event callback:', callbackError);
              }
            });
            handleScopedStreamEvent({ commit, state, dispatch }, eventName, data, conversationId);
          },
        });
      } catch (error) {
        if (error?.name !== 'AbortError') {
          console.warn('[Chat] reattachConversation failed:', error?.message || error);
        }
        return false;
      } finally {
        if (live) commit('SCOPED_SET_STREAMING', { conversationId, value: false });
        // Released on every path, including a 204 "nothing running" and an
        // abort: a claim that outlived its request would make the conversation
        // permanently deaf to the socket mirror.
        commit('SCOPED_SET_REATTACHING', { conversationId, value: false });
        commit('SCOPED_SET_ABORT_CONTROLLER', { conversationId, controller: null });
        markRunEnded(conversationId);
      }
    },

    /**
     * Recover a turn whose SSE transport died without a terminal event.
     *
     * The backend deliberately keeps runs alive when their socket closes
     * (see activeRuns.js) and holds the completed transcript in
     * conversation_logs — so a dead stream is NEVER a reason to show a
     * truncated reply. Order of preference:
     *
     *   1. Reattach: the run is still generating — replay + continue live.
     *      Two attempts, because the most common death (backend restart)
     *      needs a moment before the new instance accepts connections.
     *   2. Reconcile: the run finished while we were deaf — replace the
     *      local transcript with the server's completed one, then autosave
     *      so the truncated version is never persisted as truth.
     *   3. Announce: nothing recoverable — say so in the transcript instead
     *      of dying silently mid-word.
     *
     * @returns {Promise<boolean>} true when the turn was recovered.
     */
    async recoverInterruptedStream({ commit, state, dispatch }, { conversationId }) {
      if (!conversationId || String(conversationId).startsWith('temp-')) return false;

      const conv = state.conversations[conversationId];
      // Another concurrent stream (multi-agent mentions) still owns this
      // conversation — its own end-of-stream handling will run; a second
      // recovery would race it.
      if (conv && (conv._activeStreams || 0) > 0) return false;

      console.warn(`[Chat] Stream for ${conversationId} ended without a terminal event — attempting recovery`);

      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const resumed = await dispatch('reattachConversation', conversationId);
          if (resumed) {
            console.log(`[Chat] Recovered ${conversationId} via live reattach`);
            return true;
          }
        } catch { /* fall through to the next attempt / reconcile */ }
        // Backend restarts take a beat before the fresh instance listens.
        if (attempt === 0) await new Promise((r) => setTimeout(r, 1500));
      }

      // No live run — the turn may have COMPLETED while the tab was deaf.
      // conversation_logs is only written at turn end, so a transcript that
      // says at least as much as ours is the completed truth; one that says
      // less is a previous turn and must never clobber local content.
      // Measured by SUBSTANCE, not row count: the provider log adds two rows
      // per tool round-trip, so length would hand the win to a transcript that
      // had more rows and less content.
      try {
        const remote = await fetchConversation(conversationId);
        const localMessages = state.conversations[conversationId]?.messages || [];
        const remoteMessages = reconcileCompactedTranscript(localMessages, serverMessagesToUi(remote?.messages));
        if (remoteMessages?.length > 0
          && transcriptSubstance(remoteMessages) >= transcriptSubstance(localMessages)) {
          commit('SCOPED_SET_MESSAGES', { conversationId, messages: remoteMessages });
          markRunEnded(conversationId);
          dispatch('autosaveConversation', { debounce: false, conversationId });
          console.log(`[Chat] Recovered ${conversationId} from the server transcript (${remoteMessages.length} messages)`);
          return true;
        }
      } catch (e) {
        console.warn('[Chat] Server-transcript reconcile failed:', e?.message || e);
      }

      markRunEnded(conversationId);
      commit('SCOPED_ADD_MESSAGE', {
        conversationId,
        message: {
          id: `msg-${Date.now()}-interrupted`,
          role: 'assistant',
          content: '⚠️ Connection to the backend was lost mid-response and the turn could not be recovered automatically. The reply above may be incomplete — it may finish on its own; reloading may restore it.',
          timestamp: Date.now(),
          metadata: ['Error'],
        },
      });
      return false;
    },

    /**
     * Stop a streaming conversation AND all its active async tools.
     * Accepts optional conversationId; defaults to the active conversation.
     */
    async stopStreamingConversation({ commit, state }, conversationId) {
      const convId = conversationId || state.activeConversationId;
      const conv = convId ? state.conversations[convId] : null;

      // Gather abort resources from conversation slot AND global mirror (belt and suspenders)
      const abortController = (conv && conv.streamAbortController) || state.streamAbortController;
      const streamReader = (conv && conv.streamReader) || state.streamReader;
      const asyncTools = (conv && conv.activeAsyncTools) || state.activeAsyncTools;

      // Stop the SERVER, not just this tab's reader. Closing the socket no
      // longer cancels generation (runs deliberately outlive their transport),
      // so without this explicit request Stop would only hide the output while
      // the model kept running and billing.
      const serverConvId = (conv && conv.conversationId) || convId;
      if (serverConvId && !String(serverConvId).startsWith('temp-')) {
        cancelRun(serverConvId).catch(() => {});
        markRunEnded(serverConvId);
      }

      if (abortController) {
        abortController.abort();
        if (conv) {
          commit('SCOPED_SET_ABORT_CONTROLLER', { conversationId: convId, controller: null });
        } else {
          commit('SET_STREAM_ABORT_CONTROLLER', null);
        }
      }
      if (streamReader) {
        try {
          // Abort above can make cancel() reject asynchronously. Catching only
          // synchronous throws left an unhandled rejection on every such Stop.
          await streamReader.cancel();
        } catch (error) {
          if (error?.name !== 'AbortError') console.warn('[Chat] Reader cleanup after stop failed:', error);
        }
        if (conv) {
          commit('SCOPED_SET_STREAM_READER', { conversationId: convId, reader: null });
        } else {
          commit('SET_STREAM_READER', null);
        }
      }

      // Stop cancels the whole group-chat round, not just the current
      // stream — pending floor passes must not fire after the user said stop.
      if (conv) {
        commit('SCOPED_RESET_FLOOR', { conversationId: convId });
      }

      // Stop ALL active async tools
      const asyncToolsToStop = Array.from(asyncTools.keys());
      if (asyncToolsToStop.length > 0) {
        console.log(`[Chat] Stopping ${asyncToolsToStop.length} active async tool(s):`, asyncToolsToStop);

        const token = localStorage.getItem('token');
        const stopPromises = asyncToolsToStop.map(async (executionId) => {
          try {
            const response = await fetch(`${API_CONFIG.BASE_URL}/async-tools/cancel/${executionId}`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`,
              },
            });

            if (response.ok) {
              console.log(`[Chat] Cancelled async tool: ${executionId}`);
              if (conv) {
                commit('SCOPED_REMOVE_ACTIVE_ASYNC_TOOL', { conversationId: convId, executionId });
              } else {
                commit('REMOVE_ACTIVE_ASYNC_TOOL', executionId);
              }
            } else {
              console.error(`[Chat] Failed to cancel async tool ${executionId}:`, await response.text());
            }
          } catch (error) {
            console.error(`[Chat] Error cancelling async tool ${executionId}:`, error);
          }
        });

        await Promise.all(stopPromises);
      }

      // Emit 'done' event to all callbacks to trigger cleanup.
      // Pass the stopped conversation id so scoped consumers can filter.
      state.streamEventCallbacks.forEach((callback) => {
        try {
          callback('done', {}, convId);
        } catch (callbackError) {
          console.error('Error in stream event callback during stop:', callbackError);
        }
      });

      if (conv) {
        commit('SCOPED_SET_STREAMING', { conversationId: convId, value: false });
      }
      // Always clear the global mirror so the UI stop button disappears
      state.isStreaming = false;

      // Add a system message indicating the stream was stopped
      const stoppedCount = asyncToolsToStop.length;
      const message = stoppedCount > 0
        ? `Generation stopped by user. ${stoppedCount} async tool(s) cancelled.`
        : 'Generation stopped by user.';

      const stopMsg = {
        id: `msg-${Date.now()}-stopped`,
        role: 'system',
        content: message,
        timestamp: Date.now(),
        metadata: ['User Action'],
      };

      if (conv) {
        commit('SCOPED_ADD_MESSAGE', { conversationId: convId, message: stopMsg });
      } else {
        commit('ADD_MESSAGE', stopMsg);
      }
    },

    /**
     * Register a callback for stream events
     */
    registerStreamEventCallback({ commit }, callback) {
      commit('ADD_STREAM_EVENT_CALLBACK', callback);
    },

    /**
     * Unregister a callback for stream events
     */
    unregisterStreamEventCallback({ commit }, callback) {
      commit('REMOVE_STREAM_EVENT_CALLBACK', callback);
    },

};
