import { chatState } from './chat/chatState.js';
import { chatLegacyMutations } from './chat/chatLegacyMutations.js';
import { chatScopedMutations } from './chat/chatScopedMutations.js';
import { chatGetters } from './chat/chatGetters.js';
import { chatStreamActions } from './chat/chatStreamActions.js';
import { chatConversationActions } from './chat/chatConversationActions.js';
import { chatAgentActions } from './chat/chatAgentActions.js';

export {
  resolveRealtimeTarget,
  findAgentConversationId,
  currentSpeakerOfConversation,
  speakerOfMessage,
  findTextMentions,
  buildChatHistory,
} from './chat/chatHelpers.js';

export { handleScopedStreamEvent } from './chat/chatStreamEvents.js';

export default {
  namespaced: true,
  state: chatState,
  mutations: {
    ...chatLegacyMutations,
    ...chatScopedMutations,
  },
  getters: chatGetters,
  actions: {
    ...chatStreamActions,
    ...chatConversationActions,
    ...chatAgentActions,
  },
};
