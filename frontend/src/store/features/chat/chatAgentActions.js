import { API_CONFIG } from '@/tt.config.js';
import { safeTruncate } from '@/utils/safeTruncate.js';
import { consumeVoiceTurn } from '@/services/voiceTurn.js';
import { getClientId, isOwnAnnouncement } from '@/services/clientId.js';
import { resolveRealtimeTarget, findAgentConversationId, buildChatHistory, buildGoalCompletionPrompt } from './chatHelpers.js';
import { handleScopedStreamEvent } from './chatStreamEvents.js';

export const chatAgentActions = {
    /**
     * Start a streaming conversation with an agent.
     * Uses the agent-specific endpoint. Supports concurrent streams.
     */
    async startAgentStreamingConversation(
      { commit, state, dispatch },
      {
        agentId,
        userInput,
        files = [],
        // THE WIRE PIN. Null means "this surface has no opinion" and the pair is
        // OMITTED from the request entirely — see the body below, where the
        // absence is the mechanism.
        provider = null,
        model = null,
        // 'pinned' | 'dynamic', or null for "say nothing".
        routingMode = null,
        /**
         * FORMATTING ONLY — never reaches the wire as a routing choice.
         *
         * buildChatHistory uses a provider name for exactly one decision:
         * whether to replay `reasoning_content` (deepseek / kimi / zai keep it,
         * everyone else drops it). A wrong guess here costs one dropped
         * reasoning block; a wrong guess in `provider` above answers the user
         * on a model they did not choose. They are different questions, so they
         * are different parameters, and this one may fall back to a global
         * selection while the pin above may not.
         */
        historyProvider = null,
        reasoningValue = null,
        reasoningEnabled = false,
        conversationId = null,
      },
    ) {
      // A WRITE MUST CARRY ITS ADDRESS — the same rule startStreamingConversation
      // documents for floor dispatches. An explicit conversationId wins; failing
      // that we resolve the AGENT'S slot, never "whatever is on screen".
      //
      // Reading activeConversationId first sent the agent's turn into the main
      // conversation whenever that id had drifted, and — because the outbound
      // history is built from the target slot's messages below — handed the
      // ORCHESTRATOR'S transcript to the agent as its own context.
      let convId = conversationId
        || findAgentConversationId(state.conversations, agentId)
        || `agent-${agentId}`;

      const existingConv = state.conversations[convId];
      if (existingConv && existingConv.isStreaming) {
        console.warn('This conversation is already streaming, ignoring new request');
        return;
      }

      commit('ENSURE_CONVERSATION', convId);
      // Stamp ownership so the slot stays findable by agent after the server
      // renames it, including when this action created it without a prior
      // switchToAgentChat.
      const slot = state.conversations[convId];
      if (slot && !slot.agentId) {
        commit('SCOPED_SET_AGENT', {
          conversationId: convId,
          agentId,
          agentName: slot.agentName || null,
          agentAvatar: slot.agentAvatar || null,
        });
      }
      if (!state.activeConversationId) {
        commit('SET_ACTIVE_CONVERSATION', convId);
      }
      commit('SCOPED_SET_STREAMING', { conversationId: convId, value: true });

      const token = localStorage.getItem('token');
      const conv = state.conversations[convId];
      // Dedicated agent conversation: the agent is the viewer, and every
      // assistant turn here is the agent's own (assumeOwnAssistant covers
      // messages persisted before agent attribution existed).
      const chatHistory = buildChatHistory(conv.messages, historyProvider || provider, { id: agentId, name: conv.agentName || null }, { assumeOwnAssistant: true });

      // Remove duplicate trailing user message if it matches what we're about to send
      const deduped = chatHistory.length > 0 &&
        chatHistory[chatHistory.length - 1].content === userInput &&
        chatHistory[chatHistory.length - 1].role === 'user'
        ? chatHistory.slice(0, -1)
        : chatHistory;

      const abortController = new AbortController();
      commit('SCOPED_SET_ABORT_CONTROLLER', { conversationId: convId, controller: abortController });

      const capturedConvId = convId;

      try {
        const headers = { 'Content-Type': 'application/json' };
        if (token) {
          headers['Authorization'] = `Bearer ${token}`;
        }
        // Same contract as sendMessage: an unstamped turn cannot be recognised
        // as our own when it is announced back to us. See the comment there.
        headers['X-AGNT-Client-Id'] = getClientId();
        // NO GLOBAL FALLBACK. These read `rootState.aiProvider` until now — the
        // MAIN CHAT's composer toggles. An agent chat has no reasoning control
        // of its own, so it was silently inheriting another surface's setting;
        // turning reasoning on to think through one orchestrator question then
        // billed every agent turn for it. With no control, the honest answer is
        // the provider default.
        const normalizedReasoningValue = typeof reasoningValue === 'string' && reasoningValue.trim()
          ? reasoningValue.trim().toLowerCase()
          : 'default';
        const effectiveReasoningEnabled = reasoningEnabled === true;

        // Spoken turns ask for a two-register answer. This endpoint funnels
        // into universalChatHandler like every other chat, so voiceMode reaches
        // the prompt builder the same way here as it does in the main chat.
        const isVoiceTurn = consumeVoiceTurn(userInput);

        /**
         * OMITTING THE PAIR IS THE MECHANISM, NOT AN OVERSIGHT.
         *
         * This used to send `selectedProvider`/`selectedModel` — the MAIN
         * CHAT's model popover — on every agent turn. Two bugs fell out of it:
         *
         *   1. The main chat's picker chose the agent's model.
         *   2. `requestHasPin = !!(provider && model)` was therefore ALWAYS
         *      true, so resolveRoutingMode read every agent turn as an explicit
         *      pin. `agents.routing_mode` was unreachable and "Let Annie
         *      choose" could never apply to an agent chat.
         *
         * Send nothing and the server resolves it properly: AgentService
         * injects the agent's OWN provider/model before the handler runs, so an
         * agent that names a pair still reads as pinned (its owner chose it),
         * and an agent that names none falls through the ladder to the account
         * default with its routing mode intact.
         *
         * JSON.stringify drops `undefined` keys, so these vanish from the body.
         */
        const body = JSON.stringify({
          message: userInput,
          history: deduped,
          provider: provider || undefined,
          model: model || undefined,
          routingMode: routingMode || undefined,
          /**
           * AN AGENT TURN MAY NOT REDEFINE THE ACCOUNT DEFAULT.
           *
           * The handler's write-back keeps users.selected_provider in step with
           * "what the frontend is actually using" — correct for the main chat,
           * where the value came from the user's own picker. Here the resolved
           * provider is the AGENT'S, so chatting with a Claude agent rewrote the
           * account default to Claude and the main chat came back on it. That is
           * the reverse half of the same bleed, and the direction that visibly
           * moves the selector.
           */
          persistDefault: false,
          reasoningValue: normalizedReasoningValue !== 'default' ? normalizedReasoningValue : undefined,
          reasoningEnabled: effectiveReasoningEnabled || undefined,
          voiceMode: isVoiceTurn || undefined,
        });

        const response = await fetch(`${API_CONFIG.BASE_URL}/agents/${agentId}/chat-stream`, {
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
        let activeConvId = capturedConvId;

        const processStream = async () => {
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) {
                commit('SCOPED_SET_STREAMING', { conversationId: activeConvId, value: false });
                commit('SCOPED_SET_STREAM_READER', { conversationId: activeConvId, reader: null });
                commit('SCOPED_SET_ABORT_CONTROLLER', { conversationId: activeConvId, controller: null });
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

                  try {
                    const data = JSON.parse(dataLine);

                    if (eventName === 'conversation_started' && data.conversationId) {
                      const oldId = activeConvId;
                      if (oldId !== data.conversationId) {
                        commit('MIGRATE_CONVERSATION_ID', { oldId, newId: data.conversationId });
                        commit('MIGRATE_CONTEXT_BINDINGS', { oldId, newId: data.conversationId });
                        activeConvId = data.conversationId;
                      }
                    }

                    state.streamEventCallbacks.forEach((callback) => {
                      try {
                        callback(eventName, data, activeConvId);
                      } catch (callbackError) {
                        console.error('Error in stream event callback:', callbackError);
                      }
                    });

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
              commit('SCOPED_SET_STREAMING', { conversationId: activeConvId, value: false });
              commit('SCOPED_SET_STREAM_READER', { conversationId: activeConvId, reader: null });
              commit('SCOPED_SET_ABORT_CONTROLLER', { conversationId: activeConvId, controller: null });
            }
          }
        };

        processStream();
      } catch (error) {
        console.error('Error starting agent stream:', error);
        commit('SCOPED_SET_STREAMING', { conversationId: capturedConvId, value: false });
        commit('SCOPED_SET_STREAM_READER', { conversationId: capturedConvId, reader: null });
        commit('SCOPED_SET_ABORT_CONTROLLER', { conversationId: capturedConvId, controller: null });

        const errorMessage = error.message || 'An unexpected error occurred.';
        commit('SCOPED_ADD_MESSAGE', {
          conversationId: capturedConvId,
          message: {
            id: `msg-${Date.now()}-error`,
            role: 'assistant',
            content: `Sorry, I encountered an error: ${errorMessage}`,
            timestamp: Date.now(),
            metadata: ['Error'],
          },
        });
      }
    },

    /**
     * Handle real-time chat events from Socket.IO (messages from other tabs).
     * Routes events to the correct conversation slot.
     */
    handleRealtimeChatEvent({ commit, state, dispatch }, eventData) {
      const { type, conversationId, assistantMessageId } = eventData;

      /**
       * YOUR OWN ECHO IS NOT ANOTHER TAB.
       *
       * This handler exists to apply turns that happened somewhere else. The
       * server broadcasts to the whole user room, so the sender receives its
       * own turn here as well — while already streaming it over SSE. Applied
       * twice, it renders twice, and neither mutation is idempotent.
       *
       * IDENTITY, NOT ID, AND FIRST. The ownership check below asks whether
       * the named conversation is streaming HERE, which is unanswerable on the
       * first message of a new conversation: this client's slot is still keyed
       * by a temp id until `conversation_started` arrives over SSE, while this
       * event already carries the server's real id. `state.conversations[id]`
       * is undefined, the guard cannot fire, and ENSURE_CONVERSATION below
       * builds a SECOND slot for a turn that is already being written — which
       * duplicated the first answer of every new chat, and left
       * MIGRATE_CONVERSATION_ID renaming the temp slot onto an id that was
       * already taken.
       *
       * The id guard stays: it covers the reattach window, where the events
       * are legitimately someone else's and ownership is about a claim rather
       * than an origin.
       *
       * An unstamped event is deliberately treated as NOT ours — see
       * clientId.js. Showing a turn twice is recoverable; never showing it is
       * not.
       */
      if (isOwnAnnouncement(eventData.originClientId)) return;

      const isAutonomousEvent = type && type.startsWith('autonomous_');
      const isAsyncToolEvent = type && type.startsWith('async_tool_');

      // WHICH CONVERSATION IS THIS FOR?
      //
      // Answered by an explicit rule that can only ever name the conversation
      // the EVENT named (resolveRealtimeTarget). An event we cannot address is
      // DROPPED — never redirected onto whatever chat is on screen, which is
      // how orchestrator turns used to end up inside agent transcripts.
      const target = resolveRealtimeTarget(state, eventData);
      if (!target) {
        console.log('[Realtime Chat] Dropping unaddressable event:', type, 'conversation:', conversationId);
        return;
      }
      const targetConvId = target.conversationId;

      // Check if the target conversation is actively streaming via SSE in this tab
      const targetConv = state.conversations[targetConvId] || null;
      // isReattaching counts as owned too. The replay about to arrive covers
      // this turn from its first event, so anything applied here in the
      // meantime is content the replay will deliver a second time.
      if (targetConv && (targetConv.isStreaming || targetConv.isReattaching) && !isAutonomousEvent && !isAsyncToolEvent) {
        console.log('[Realtime Chat] Ignoring Socket.IO event - conversation is owned by an SSE stream');
        return;
      }

      // A turn beginning in another tab is the one legitimate way a
      // conversation this client has never seen arrives. Only a turn START may
      // create a slot; mid-turn events for an unknown conversation were already
      // dropped above, because the SSE replay (runResume.js) is the only
      // recovery that delivers such a turn from its beginning.
      if (target.create) {
        commit('ENSURE_CONVERSATION', targetConvId);
        if (!state.activeConversationId) {
          commit('SET_ACTIVE_CONVERSATION', targetConvId);
        }
      }

      console.log('[Realtime Chat] Processing event:', type, 'for conversation:', targetConvId);

      // Every write below is addressed to targetConvId. There is deliberately
      // no unscoped fallback: the flat mirror mutations write to whichever
      // conversation is active, which is precisely the bleed this action had.

      switch (type) {
        case 'user_message': {
          const userMsg = eventData.message;
          const convMessages = state.conversations[targetConvId].messages;
          // The sender's own id for the bubble, when its server forwards one:
          // present under that id means present, and the copy made here keeps
          // it, so this tab's autosave and the sender's describe ONE message.
          // Older senders send none and keep the text match.
          const mirroredId = typeof eventData.userMessageId === 'string' && eventData.userMessageId
            ? eventData.userMessageId
            : null;
          const alreadyHere = mirroredId
            ? convMessages.some((m) => m.id === mirroredId)
            : convMessages.some((m) => m.content === userMsg?.content && m.role === 'user');
          if (userMsg && !alreadyHere) {
            commit('SCOPED_ADD_MESSAGE', {
              conversationId: targetConvId,
              message: {
                id: mirroredId || `msg-user-${Date.now()}`,
                role: 'user',
                content: userMsg.content,
                timestamp: eventData.timestamp || Date.now(),
              },
            });
          }
          break;
        }

        case 'message_start':
          commit('SCOPED_SET_REMOTE_STREAMING', { conversationId: targetConvId, value: true });
          if (!state.conversations[targetConvId].messages.find((m) => m.id === assistantMessageId)) {
            commit('SCOPED_ADD_MESSAGE', {
              conversationId: targetConvId,
              message: { id: assistantMessageId, role: 'assistant', content: '', timestamp: eventData.timestamp || Date.now() },
            });
          }
          break;

        case 'content_delta':
          commit('SCOPED_APPEND_MESSAGE_CONTENT', { conversationId: targetConvId, messageId: assistantMessageId, delta: eventData.delta });
          break;

        case 'reasoning_delta':
          commit('SCOPED_APPEND_MESSAGE_REASONING', { conversationId: targetConvId, messageId: assistantMessageId, delta: eventData.delta });
          break;

        case 'tool_start':
          if (eventData.toolCall) {
            commit('SCOPED_ADD_TOOL_CALL', {
              conversationId: targetConvId,
              messageId: assistantMessageId,
              toolCall: { id: eventData.toolCall.id, name: eventData.toolCall.name, args: eventData.toolCall.args, status: 'running' },
            });
          }
          break;

        case 'tool_end':
          if (eventData.toolCall) {
            const payload = {
              messageId: assistantMessageId,
              toolCallId: eventData.toolCall.id,
              result: eventData.toolCall.result,
              error: eventData.toolCall.error,
              // An explicit status (the server's abort settlement sends
              // 'interrupted') wins over the error/completed inference.
              status: eventData.toolCall.status || (eventData.toolCall.error ? 'error' : 'completed'),
            };
            commit('SCOPED_UPDATE_TOOL_CALL_RESULT', { conversationId: targetConvId, ...payload });
          }
          break;

        case 'message_end':
          commit('SCOPED_SET_REMOTE_STREAMING', { conversationId: targetConvId, value: false });
          break;

        case 'autonomous_message_start': {
          console.log('[Realtime Chat] Autonomous message started');
          const convMessages = state.conversations[targetConvId].messages;
          if (!convMessages.find((m) => m.id === assistantMessageId)) {
            commit('SCOPED_ADD_MESSAGE', {
              conversationId: targetConvId,
              message: { id: assistantMessageId, role: 'assistant', content: '', timestamp: eventData.timestamp || Date.now(), autonomous: true },
            });
            commit('SCOPED_SET_REMOTE_STREAMING', { conversationId: targetConvId, value: true });
          }
          break;
        }

        case 'autonomous_content_delta':
          commit('SCOPED_APPEND_MESSAGE_CONTENT', { conversationId: targetConvId, messageId: assistantMessageId, delta: eventData.delta });
          break;

        case 'autonomous_message_end':
          commit('SCOPED_SET_REMOTE_STREAMING', { conversationId: targetConvId, value: false });
          if (eventData.isEmpty && assistantMessageId) {
            commit('SCOPED_REMOVE_MESSAGE', { conversationId: targetConvId, messageId: assistantMessageId });
          }
          // Only autosave if this conversation already has a savedOutputId.
          // Without one, autosave would create a duplicate content output.
          // The backend already persists autonomous messages via ConversationLogModel.
          if (dispatch) {
            const targetConv = targetConvId ? state.conversations[targetConvId] : null;
            if (targetConv?.savedOutputId) {
              dispatch('autosaveConversation', { debounce: true, conversationId: targetConvId });
            }
          }
          break;

        case 'async_tool_queued':
          if (eventData.executionId) {
            commit('SCOPED_ADD_ACTIVE_ASYNC_TOOL', {
              conversationId: targetConvId, executionId: eventData.executionId,
              toolName: eventData.functionName, messageId: assistantMessageId, toolCallId: eventData.toolCallId,
            });
          }
          break;

        case 'async_tool_started':
          if (eventData.toolCallId) {
            const payload = {
              messageId: assistantMessageId, toolCallId: eventData.toolCallId,
              result: { success: true, status: 'running', executionId: eventData.executionId, message: `${eventData.functionName} is now executing...` },
              status: 'running',
            };
            commit('SCOPED_UPDATE_TOOL_CALL_RESULT', { conversationId: targetConvId, ...payload });
          }
          break;

        case 'async_tool_progress':
          break;

        case 'async_tool_completed':
          if (eventData.executionId) {
            commit('SCOPED_REMOVE_ACTIVE_ASYNC_TOOL', { conversationId: targetConvId, executionId: eventData.executionId });
          }
          if (eventData.toolCallId) {
            const payload = {
              messageId: assistantMessageId, toolCallId: eventData.toolCallId,
              result: { success: true, status: 'completed', executionId: eventData.executionId, result: eventData.result, duration: eventData.duration },
              status: 'completed',
            };
            commit('SCOPED_UPDATE_TOOL_CALL_RESULT', { conversationId: targetConvId, ...payload });
          }
          break;

        case 'async_tool_failed':
          if (eventData.executionId) {
            commit('SCOPED_REMOVE_ACTIVE_ASYNC_TOOL', { conversationId: targetConvId, executionId: eventData.executionId });
          }
          if (eventData.toolCallId) {
            const payload = {
              messageId: assistantMessageId, toolCallId: eventData.toolCallId,
              result: { success: false, status: 'failed', executionId: eventData.executionId, error: eventData.error },
              error: eventData.error, status: 'failed',
            };
            commit('SCOPED_UPDATE_TOOL_CALL_RESULT', { conversationId: targetConvId, ...payload });
          }
          break;

        case 'provider_fallback':
        case 'provider_recovered':
        case 'provider_status':
          // Handled by Chat.vue stream callback (activity feed + terminal).
          // Acknowledge here so we don't log "Unknown event type".
          break;

        default:
          console.warn('[Realtime Chat] Unknown event type:', type);
      }
    },

    // ============================================
    // SKILL/GOAL ATTACH/DETACH (per-conversation)
    // ============================================

    /**
     * Attach a skill to the current conversation. Persists to backend so
     * reloading restores the chip and the orchestrator system-prompt
     * injection picks it back up.
     */
    async attachSkill({ commit, state }, { conversationId, skill }) {
      const convId = conversationId || state.activeConversationId;
      if (!convId || !skill) return;

      commit('SET_ACTIVE_SKILL', { conversationId: convId, skill });

      // Don't persist temp- ids — they get migrated to a server UUID once the
      // first message starts streaming, and MIGRATE_CONTEXT_BINDINGS will
      // carry the chip over. We persist on the next attach/detach call.
      if (convId.startsWith('temp-')) return;

      try {
        const token = localStorage.getItem('token');
        await fetch(`${API_CONFIG.BASE_URL}/conversations/${convId}/settings`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ activeSkillId: skill.id }),
        });
      } catch (e) {
        console.warn('[Chat] Failed to persist active skill:', e);
      }
    },

    async detachSkill({ commit, state }, { conversationId } = {}) {
      const convId = conversationId || state.activeConversationId;
      if (!convId) return;

      commit('SET_ACTIVE_SKILL', { conversationId: convId, skill: null });

      if (convId.startsWith('temp-')) return;

      try {
        const token = localStorage.getItem('token');
        await fetch(`${API_CONFIG.BASE_URL}/conversations/${convId}/settings`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ activeSkillId: null }),
        });
      } catch (e) {
        console.warn('[Chat] Failed to clear active skill:', e);
      }
    },

    async attachGoal({ commit, state }, { conversationId, goal }) {
      const convId = conversationId || state.activeConversationId;
      if (!convId || !goal) return;

      commit('SET_ACTIVE_GOAL', { conversationId: convId, goal });

      if (convId.startsWith('temp-')) return;

      try {
        const token = localStorage.getItem('token');
        await fetch(`${API_CONFIG.BASE_URL}/conversations/${convId}/settings`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ activeGoalId: goal.id }),
        });
      } catch (e) {
        console.warn('[Chat] Failed to persist active goal:', e);
      }
    },

    async detachGoal({ commit, state }, { conversationId } = {}) {
      const convId = conversationId || state.activeConversationId;
      if (!convId) return;

      commit('SET_ACTIVE_GOAL', { conversationId: convId, goal: null });

      if (convId.startsWith('temp-')) return;

      try {
        const token = localStorage.getItem('token');
        await fetch(`${API_CONFIG.BASE_URL}/conversations/${convId}/settings`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ activeGoalId: null }),
        });
      } catch (e) {
        console.warn('[Chat] Failed to clear active goal:', e);
      }
    },

    /**
     * Append-only goal trace events. Whenever a Socket.IO goal:* event fires
     * (dispatched from useRealtimeSync), this action figures out which
     * conversation(s) have that goal bound and appends a tagged user message
     * so the LLM picks up the verdict/task results on the next turn — without
     * mutating any prior message (cache-friendly).
     *
     * Filter intentionally skips noisy intermediate events (task_started,
     * iteration_start/evaluate/replan/checkpoint). Defaults appended:
     *   - task_updated (status=completed | failed)
     *   - loop_completed   → verdict
     *   - loop_error       → error
     *   - updated          → terminal status marker (validated/needs_review/...)
     */
    async appendGoalEvent({ commit, state, rootState, dispatch }, { event, data }) {
      if (!event || !data) return;
      const goalId = data.goalId || data.id;
      if (!goalId) return;

      // Reverse-lookup: which conversation(s) have this goal bound?
      const targetConvIds = Object.keys(state.activeGoalByConv).filter(
        (convId) => state.activeGoalByConv[convId]?.id === goalId,
      );
      if (targetConvIds.length === 0) return;

      // Decide eventKind + truncated payloads. Truncation caps:
      //   task output: 400 chars
      //   feedback / error: 600 chars      const truncate = (s, max) => safeTruncate(s, max, ' [...]');

      const goalTitle =
        targetConvIds[0] && state.activeGoalByConv[targetConvIds[0]]?.title;
      let eventKind = null;
      let summary = '';
      let detail = '';
      let llmTag = '';

      if (event === 'goal:task_updated') {
        const status = data.status;
        const title = data.title || `task ${(data.taskId || '').slice(0, 8)}`;
        const agent = data.agentName ? ` (agent: ${data.agentName})` : '';

        if (status === 'completed') {
          eventKind = 'task_completed';
          summary = `${title} completed${agent}`;
          detail = truncate(data.output || data.result || '', 400);
          llmTag = `[goal-event id=${goalId} kind=task_complete] task "${title}" completed${agent}${
            detail ? `: "${detail}"` : ''
          }`;
        } else if (status === 'failed') {
          eventKind = 'task_failed';
          summary = `${title} failed${agent}`;
          detail = truncate(data.error || data.output || '', 400);
          llmTag = `[goal-event id=${goalId} kind=task_failed] task "${title}" failed${
            detail ? `: ${detail}` : ''
          }`;
        } else {
          // started/running/etc. — skip to avoid context spam.
          return;
        }
      } else if (event === 'goal:loop_completed') {
        eventKind = 'verdict';
        const score = data.score != null ? Math.round(data.score) : null;
        const passed = !!data.passed;
        summary = `Verdict: score=${score ?? '?'}${passed ? ' (passed)' : ' (needs review)'}`;
        detail = truncate(data.feedback || data.evaluationFeedback || '', 600);
        // llmTag gets enriched below with the full goal trace before append
        llmTag = `[goal-event id=${goalId} kind=verdict] score=${score ?? 'unknown'} passed=${passed}${
          detail ? `. feedback: ${detail}` : ''
        }`;
      } else if (event === 'goal:loop_error') {
        eventKind = 'loop_error';
        const reason = data.error || data.reason || 'unknown error';
        summary = `Goal error: ${truncate(reason, 200)}`;
        detail = truncate(reason, 600);
        llmTag = `[goal-event id=${goalId} kind=loop_error] ${truncate(reason, 600)}`;
      } else if (event === 'goal:updated') {
        const terminal = ['validated', 'completed', 'needs_review', 'failed', 'stopped'];
        if (!terminal.includes(data.status)) return;
        eventKind = 'loop_completed';
        summary = `Goal ${data.status}`;
        detail = '';
        llmTag = `[goal-event id=${goalId} kind=finished] status=${data.status}`;
      } else {
        // Intermediate iteration events are intentionally not appended —
        // the inline GoalProgressWidget already shows them live.
        return;
      }

      const terminal = ['verdict', 'loop_completed', 'loop_error'].includes(eventKind);

      // For TERMINAL events, enrich llmTag with the full goal trace —
      // verdict + per-task outputs + tool-use summary + a strong instruction
      // telling Annie to summarize the work, NOT redo it. Without this
      // enrichment Annie sees only "score=X passed=true" and re-attempts
      // the goal because she has no idea what was already accomplished.
      if (terminal) {
        try {
          const token = localStorage.getItem('token');
          const res = await fetch(`${API_CONFIG.BASE_URL}/goals/${goalId}`, {
            headers: token ? { Authorization: `Bearer ${token}` } : {},
          });
          if (res.ok) {
            const fullData = await res.json();
            const goal = fullData.goal || fullData;
            llmTag = buildGoalCompletionPrompt(goal, eventKind, data, truncate);
          }
        } catch (e) {
          console.warn('[Chat] Failed to fetch full goal for terminal event:', e);
          // fall through to the sparse llmTag
        }
      }

      // Push to every conversation that has this goal bound. Uses role='user'
      // with a tagged content prefix so buildChatHistory's user|assistant
      // filter passes it to the LLM, but Annie can recognize it as a goal
      // event (vs. a real user turn) by the [goal-event ...] / [GOAL …] tag.
      for (const convId of targetConvIds) {
        commit('SCOPED_ADD_MESSAGE', {
          conversationId: convId,
          message: {
            id: `goal-event-${goalId}-${event}-${data.taskId || data.iteration || Date.now()}`,
            role: 'user',
            content: llmTag,
            timestamp: Date.now(),
            kind: 'goal-event',
            eventKind,
            goalId,
            goalTitle: goalTitle || undefined,
            summary,
            detail,
          },
        });
      }

      // Auto-fire Annie's response on terminal events.
      if (!terminal) return;

      const provider = rootState?.aiProvider?.selectedProvider;
      const model = rootState?.aiProvider?.selectedModel;
      if (!provider || !model) return;

      const activeConvId = state.activeConversationId;
      if (!targetConvIds.includes(activeConvId)) return;

      const conv = state.conversations[activeConvId];
      if (!conv || conv.isStreaming) return; // don't race an in-flight turn

      // Use the enriched llmTag as the userInput. startStreamingConversation
      // dedupes the trailing user message if it matches userInput, so we
      // don't double-post — the LLM sees one rich goal-trace user turn and
      // produces a summary. Defer one tick so the SCOPED_ADD_MESSAGE commit
      // has fully settled before the dispatch reads conv.messages.
      setTimeout(() => {
        dispatch('startStreamingConversation', {
          userInput: llmTag,
          provider,
          model,
        }).catch((e) => console.warn('[Chat] Goal auto-fire failed:', e));
      }, 0);
    },

    /**
     * Set this conversation's AI override ({ provider, model }). Mirrors
     * attachSkill/attachGoal: Vuex first, then persist to
     * conversation_settings for non-temp ids. Temp ids are persisted after
     * MIGRATE_CONTEXT_BINDINGS assigns the server UUID (see the
     * conversation_started handler in startStreamingConversation).
     */
    async setConversationAi({ commit, state, dispatch }, { conversationId, provider, model }) {
      const convId = conversationId || state.activeConversationId;
      if (!convId) return;
      const ai = provider && model ? { provider, model } : null;
      commit('SET_CONV_AI', { conversationId: convId, ai });
      if (convId.startsWith('temp-')) return;
      await dispatch('persistConversationAi', { conversationId: convId });
    },

    /** Clear the override — the conversation follows the global default again. */
    async clearConversationAi({ dispatch }, { conversationId } = {}) {
      await dispatch('setConversationAi', { conversationId, provider: null, model: null });
    },

    /**
     * Set this conversation's routing mode.
     *
     * Switching to 'default' or 'dynamic' CLEARS the pinned pair, because a
     * stored pair is itself read as a pin on the next send — leaving it behind
     * would make the new mode a no-op and look like the control is broken.
     * Switching to 'pinned' with no pair is meaningless and is ignored; the
     * model pickers set the pair and the mode together.
     */
    async setConversationRoutingMode({ commit, state, dispatch }, { conversationId, mode }) {
      const convId = conversationId || state.activeConversationId;
      if (!convId) return;
      commit('SET_CONV_ROUTING_MODE', { conversationId: convId, mode });
      if (mode === 'default' || mode === 'dynamic') {
        commit('SET_CONV_AI', { conversationId: convId, ai: null });
      }
      if (convId.startsWith('temp-')) return;
      await dispatch('persistConversationAi', { conversationId: convId });
    },

    /**
     * Write the conversation's current override state (or its absence) to the
     * backend. Kept separate so the temp→UUID migration path can reuse it.
     */
    async persistConversationAi({ state }, { conversationId }) {
      if (!conversationId || conversationId.startsWith('temp-')) return;
      const ai = state.aiByConv[conversationId] || null;
      try {
        const token = localStorage.getItem('token');
        await fetch(`${API_CONFIG.BASE_URL}/conversations/${conversationId}/settings`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({
            provider: ai?.provider || null,
            model: ai?.model || null,
            routingMode: state.routingModeByConv?.[conversationId] || null,
          }),
        });
      } catch (e) {
        console.warn('[Chat] Failed to persist conversation AI override:', e);
      }
    },

    /**
     * Restore skill/goal bindings for a conversation from the backend.
     * Called when a saved conversation is opened so the chips reappear.
     */
    async loadConversationContext({ commit, rootState }, conversationId) {
      if (!conversationId || conversationId.startsWith('temp-')) return;
      try {
        const token = localStorage.getItem('token');
        const res = await fetch(`${API_CONFIG.BASE_URL}/conversations/${conversationId}/settings`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        if (!res.ok) return;
        const data = await res.json();

        if (data.activeSkillId) {
          // Try resolving from the skills store first; fall back to API fetch.
          const cachedSkill = (rootState.skills?.skills || []).find((s) => s.id === data.activeSkillId);
          let skill = cachedSkill || null;
          if (!skill) {
            try {
              const sRes = await fetch(`${API_CONFIG.BASE_URL}/skills/${data.activeSkillId}`, {
                headers: token ? { Authorization: `Bearer ${token}` } : {},
              });
              if (sRes.ok) {
                const sJson = await sRes.json();
                skill = sJson.skill || null;
              }
            } catch (e) { /* ignore */ }
          }
          if (skill) commit('SET_ACTIVE_SKILL', { conversationId, skill });
        }

        if (data.activeGoalId) {
          const cachedGoal = (rootState.goals?.goals || []).find((g) => g.id === data.activeGoalId);
          let goal = cachedGoal || null;
          if (!goal) {
            try {
              const gRes = await fetch(`${API_CONFIG.BASE_URL}/goals/${data.activeGoalId}`, {
                headers: token ? { Authorization: `Bearer ${token}` } : {},
              });
              if (gRes.ok) {
                const gJson = await gRes.json();
                goal = gJson.goal || null;
              }
            } catch (e) { /* ignore */ }
          }
          if (goal) commit('SET_ACTIVE_GOAL', { conversationId, goal });
        }

        // AI override — atomic pair; a partial row (legacy or manual edit)
        // is treated as unset rather than half-applied.
        if (data.provider && data.model) {
          commit('SET_CONV_AI', { conversationId, ai: { provider: data.provider, model: data.model } });
        }

        // Routing mode. Restored so reopening a saved chat shows the mode it
        // was actually left in — without this the selector would read
        // "Default" on a chat that is routing dynamically, which is worse than
        // no indicator at all.
        if (data.routingMode) {
          commit('SET_CONV_ROUTING_MODE', { conversationId, mode: data.routingMode });
        }
      } catch (e) {
        console.warn('[Chat] Failed to load conversation context:', e);
      }
    },
};
