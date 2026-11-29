import { Message } from '@/utils/ChatWindow.js';
import { suggestionsFor } from '@/services/conversationSuggestions.js';
import { findAgentConversationId, currentSpeakerOfConversation, speakerOfMessage } from './chatHelpers.js';

export const chatGetters = {
    formattedMessages(state) {
      if (!Array.isArray(state.messages)) {
        console.warn('chat.messages is not an array:', state.messages);
        return [];
      }
      return state.messages.map((message) => {
        if (!message || typeof message.role !== 'string' || typeof message.content !== 'string') {
          console.warn('Skipping malformed message in getter:', message);
          return '[Malformed Message]';
        }
        if (message.role === 'user') {
          return `> ${String(message.content)}`;
        } else if (message.role === 'assistant') {
          return `Annie: ${String(message.content)}`;
        } else {
          return `${message.role}: ${String(message.content)}`;
        }
      });
    },
    // Per-conversation "is this conv blocked by a running goal" check. The
    // truth-source for goal status is the goals/goals store (real-time
    // socket events keep it fresh) — activeGoalByConv only stores a snapshot
    // taken at attach time, so we look up the LIVE status here instead of
    // trusting the snapshot. A conversation with a goal in planning/
    // executing/paused/replanning state counts as "active" so the UI can
    // mirror the same indicator it shows for in-flight async tools.
    isConvBlockedByGoal: (state, _getters, rootState) => (convId) => {
      const bound = state.activeGoalByConv[convId];
      if (!bound?.id) return false;
      const live = (rootState?.goals?.goals || []).find((g) => g.id === bound.id);
      const status = live?.status || bound.status;
      return ['planning', 'executing', 'paused', 'replanning'].includes(status);
    },

    // Combined streaming indicator - true if THIS tab or ANOTHER tab is streaming,
    // an async tool is still running after the LLM turn finished, OR a goal
    // bound to the active conversation is currently running.
    isAnyStreaming: (state, getters) =>
      state.isStreaming ||
      state.isRemoteStreaming ||
      (state.activeAsyncTools && state.activeAsyncTools.size > 0) ||
      getters.isConvBlockedByGoal(state.activeConversationId),
    // Agent chat getters
    isAgentChat: (state) => !!state.currentAgentId,
    currentAgent: (state) => ({
      id: state.currentAgentId,
      name: state.currentAgentName,
      avatar: state.currentAgentAvatar,
    }),
    hasAgentConversation: (state) => (agentId) => !!state.agentConversations[agentId],
    /**
     * The conversation slot that belongs to an agent, or null.
     *
     * The address an agent-chat surface should read AND write, instead of
     * `activeConversationId` / the flat mirror — both of which follow the
     * screen rather than the agent.
     */
    agentConversationId: (state) => (agentId) => findAgentConversationId(state.conversations, agentId),
    // Concurrent conversation getters
    activeConversation: (state) => state.conversations[state.activeConversationId] || null,
    /**
     * The suggestions to show for a conversation: its own, and only while
     * they still answer its latest user turn. [] otherwise — never another
     * conversation's.
     */
    conversationSuggestions: (state) => (conversationId) => {
      const conv = conversationId ? state.conversations[conversationId] : null;
      return conv ? suggestionsFor(conv.suggestions, conv.messages) : [];
    },
    isLoadingConversationSuggestions: (state) => (conversationId) =>
      !!(conversationId && state.conversations[conversationId]?.isLoadingSuggestions),
    isAnyConversationStreaming: (state, getters) =>
      Object.values(state.conversations).some(
        (c) => c.isStreaming || (c.activeAsyncTools && c.activeAsyncTools.size > 0),
      ) ||
      Object.keys(state.activeGoalByConv).some((cid) => getters.isConvBlockedByGoal(cid)),
    streamingConversationIds: (state, getters) =>
      Object.keys(state.conversations).filter((id) => {
        const c = state.conversations[id];
        return (
          c.isStreaming ||
          (c.activeAsyncTools && c.activeAsyncTools.size > 0) ||
          getters.isConvBlockedByGoal(id)
        );
      }),
    streamingOutputIds: (state, getters) => {
      const ids = new Set();
      for (const [convId, conv] of Object.entries(state.conversations)) {
        const active =
          conv.isStreaming ||
          (conv.activeAsyncTools && conv.activeAsyncTools.size > 0) ||
          getters.isConvBlockedByGoal(convId);
        if (active && conv.savedOutputId) {
          ids.add(conv.savedOutputId);
        }
      }
      return ids;
    },

    /**
     * EVERY conversation with work in flight, for the chat inspector's
     * "Other chats" section: [{ conversationId, outputId, title, speaker, since }].
     *
     * Uses the SAME definition of "active" as streamingOutputIds and
     * speakingByOutputId, so this list, the sidebar's dots and its speaker
     * labels can never disagree about which threads are busy. Includes the
     * active conversation; the caller drops it, because the inspector shows
     * that one as its own live card.
     *
     * `since` is when the oldest still-running run in that thread started,
     * as heard over its stream; null when nothing has been announced yet.
     */
    busyConversations: (state, getters) => {
      const out = [];
      for (const [convId, conv] of Object.entries(state.conversations)) {
        if (!conv) continue;
        const active =
          conv.isStreaming ||
          conv.isRemoteStreaming ||
          (conv.activeAsyncTools && conv.activeAsyncTools.size > 0) ||
          getters.isConvBlockedByGoal(convId);
        if (!active) continue;

        let since = null;
        for (const r of Array.isArray(conv.liveRuns) ? conv.liveRuns : []) {
          if (r.status === 'running' && r.startedAt && (since == null || r.startedAt < since)) since = r.startedAt;
        }

        let title = conv.savedOutputTitle || null;
        if (!title) {
          const firstUser = (conv.messages || []).find((m) => m?.role === 'user' && typeof m.content === 'string' && m.content.trim());
          if (firstUser) title = firstUser.content.trim().slice(0, 80);
        }

        out.push({
          conversationId: convId,
          outputId: conv.savedOutputId || null,
          title,
          speaker: currentSpeakerOfConversation(conv),
          since,
        });
      }
      return out;
    },

    /**
     * WHO IS TALKING RIGHT NOW, per sidebar row: { [outputId]: { id, name } }.
     *
     * The sidebar already shows THAT a conversation is running. This says WHO
     * is running in it, which is the question a group chat actually raises —
     * with four agents on the floor, "something is happening over there" is
     * much less useful than "Sol is answering".
     *
     * Derived from the same conversation objects `streamingOutputIds` walks,
     * so a row can never be marked streaming while claiming nobody is
     * speaking, or vice versa.
     *
     * WHO, precisely: the author of the message currently being written. That
     * is the LAST assistant message — streaming appends its message up front
     * and fills the content in, so it is already there to be read. An
     * assistant message with no agent attribution is Annie, exactly as
     * speakerOfMessage() classifies it. If the last message is the user's
     * (the turn has been sent but nothing has come back yet) the floor queue
     * names whoever was handed the floor, and Annie answers when it is empty.
     */
    speakingByOutputId: (state, getters) => {
      const speaking = {};
      for (const [convId, conv] of Object.entries(state.conversations)) {
        if (!conv?.savedOutputId) continue;

        const active =
          conv.isStreaming ||
          (conv.activeAsyncTools && conv.activeAsyncTools.size > 0) ||
          getters.isConvBlockedByGoal(convId);
        if (!active) continue;

        speaking[conv.savedOutputId] = currentSpeakerOfConversation(conv);
      }
      return speaking;
    },
    // Sidebar "unread" dot — set when a conversation changes (stream ends or
    // an assistant message arrives) while the user is looking at a different
    // one. Cleared when they open that conversation.
    activeSkillForConversation: (state) => (conversationId) =>
      conversationId ? state.activeSkillByConv[conversationId] || null : null,
    activeGoalForConversation: (state) => (conversationId) =>
      conversationId ? state.activeGoalByConv[conversationId] || null : null,
    currentActiveSkill: (state) =>
      state.activeConversationId ? state.activeSkillByConv[state.activeConversationId] || null : null,
    currentActiveGoal: (state) =>
      state.activeConversationId ? state.activeGoalByConv[state.activeConversationId] || null : null,
    aiForConversation: (state) => (conversationId) =>
      conversationId ? state.aiByConv[conversationId] || null : null,
    currentConversationAi: (state) =>
      state.activeConversationId ? state.aiByConv[state.activeConversationId] || null : null,
};
