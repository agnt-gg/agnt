// Workspace / panel chats: replies repeated from the reflex memory.
//
// Pinned here:
//  1. A `reflex_hit` stream event labels the reply it belongs to, once.
//  2. Regenerate's resend asks for a model answer all the way to the
//     transport; an ordinary edit does not.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { regenerateRequest } from '@/services/messageBranching.js';

const streamChat = vi.fn();

vi.mock('@/services/chatService.js', () => ({
  streamChat: (...a) => streamChat(...a),
  toChatHistory: vi.fn((messages) => messages.map((m) => ({ role: m.role, content: m.content }))),
  reattachRun: vi.fn(async () => false),
  cancelRun: vi.fn(async () => true),
  fetchConversation: vi.fn(async () => null),
  saveReplyEdit: vi.fn(),
  truncateConversation: vi.fn(async () => ({ ok: true, status: 200 })),
}));
vi.mock('@/services/runResume.js', () => ({ pendingCatchUp: vi.fn(() => null) }));
vi.mock('@/services/chatChannelConfig.js', () => ({
  resolveChannelProviderModel: vi.fn(() => ({ provider: 'p', model: 'm' })),
  resolveChannelRouting: vi.fn(() => ({ mode: 'pinned', provider: 'p', model: 'm' })),
  resolveChannelEnabledTools: vi.fn(() => []),
}));
vi.mock('@/composables/useRealtimeSync.js', () => ({ emitSteer: vi.fn(), emitClearSteer: vi.fn() }));
vi.mock('@/services/inflightRuns.js', () => ({ markRunStarted: vi.fn(), markRunEnded: vi.fn() }));
vi.mock('@/services/conversationTranscript.js', () => ({
  loadTranscriptByConversationId: vi.fn(async () => null),
  saveTranscript: vi.fn(async () => ({ ok: true, outputId: 'out-1', contentHash: 'h-saved' })),
  scopeTranscriptToChannel: vi.fn(async () => true),
  deriveTitle: (messages) => messages.find((m) => m.role === 'user')?.content || 'Untitled',
}));

const CHANNEL = 'workspace:w1';
const REPLY = 'msg-asst-9';
const QUESTION = 'What is the uptime target?';

let chatUnified;
let state;
let commit;
let dispatch;

const makeState = () => ({
  conversations: {
    [CHANNEL]: {
      conversationId: 'srv-9',
      messages: [
        { id: 'u1', role: 'user', content: QUESTION },
        { id: 'a1', role: 'assistant', content: '99.9 percent.' },
      ],
    },
  },
  streamingChannels: {},
  loadingSuggestionsChannels: {},
  expandedToolCalls: {},
  runningToolCalls: {},
  messageStates: {},
  abortControllers: {},
  pendingSteers: {},
  imageCaches: {},
  dataCaches: {},
  _migrated: {},
});

const context = () => ({ commit, dispatch, state, rootState: { aiProvider: {} } });
const messages = () => state.conversations[CHANNEL].messages;

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  localStorage.clear();
  streamChat.mockImplementation(async ({ onEvent }) => onEvent('done', {}));

  chatUnified = (await import('./chatUnified.js')).default;
  state = makeState();
  // Real mutations, real state.
  commit = (type, payload) => {
    const fn = chatUnified.mutations[type];
    if (!fn) throw new Error(`Unknown mutation: ${type}`);
    fn(state, payload);
  };
  // The resend is followed into the real send path; nothing else is.
  dispatch = vi.fn((type, payload) => (type === 'sendMessage' ? chatUnified.actions.sendMessage(context(), payload) : Promise.resolve()));
});

describe('a reflex_hit stream event in an embedded chat', () => {
  it('labels the reply as answered from memory, once, and keeps its text', async () => {
    streamChat.mockImplementationOnce(async ({ onEvent }) => {
      onEvent('assistant_message', { id: REPLY, assistantMessageId: REPLY, content: '' });
      onEvent('reflex_hit', { assistantMessageId: REPLY, local: true, sightings: 3 });
      onEvent('reflex_hit', { assistantMessageId: REPLY, local: true, sightings: 3 });
      onEvent('content_delta', { assistantMessageId: REPLY, delta: '99.9 percent.' });
      onEvent('done', {});
    });

    await chatUnified.actions.sendMessage(context(), { channelKey: CHANNEL, chatType: 'orchestrator', content: QUESTION });

    expect(messages().find((m) => m.id === REPLY)).toMatchObject({ content: '99.9 percent.', metadata: ['Answered from memory'] });
  });

  it('keeps the labels a reply already had', () => {
    messages()[1].metadata = ['Agent Chat'];
    commit('ADD_MESSAGE_METADATA', { channelKey: CHANNEL, messageId: 'a1', tag: 'Answered from memory' });
    expect(messages()[1].metadata).toEqual(['Agent Chat', 'Answered from memory']);
  });

  it('ignores a reply that is not in the channel', () => {
    commit('ADD_MESSAGE_METADATA', { channelKey: CHANNEL, messageId: 'nope', tag: 'Answered from memory' });
    commit('ADD_MESSAGE_METADATA', { channelKey: 'workspace:other', messageId: 'a1', tag: 'Answered from memory' });
    expect(messages().every((m) => m.metadata === undefined)).toBe(true);
  });
});

describe('Regenerate in an embedded chat', () => {
  const edit = (payload) => chatUnified.actions.editMessage(context(), { channelKey: CHANNEL, chatType: 'orchestrator', ...payload });

  it('resends the message asking for a model answer, all the way to the transport', async () => {
    await edit(regenerateRequest(messages(), 'a1'));

    expect(streamChat).toHaveBeenCalledTimes(1);
    expect(streamChat.mock.calls[0][0]).toMatchObject({ chatType: 'orchestrator', skipLocalAnswer: true });
    expect(messages().filter((m) => m.role === 'user').map((m) => m.content)).toEqual([QUESTION]);
    expect(messages().some((m) => m.id === 'a1')).toBe(false);
  });

  it('an ordinary edit does not ask for one', async () => {
    await edit({ messageId: 'u1', newContent: 'What is the latency target?' });

    expect(streamChat).toHaveBeenCalledTimes(1);
    expect(streamChat.mock.calls[0][0].skipLocalAnswer).toBe(false);
  });
});
