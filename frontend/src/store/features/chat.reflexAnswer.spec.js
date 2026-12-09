// Replies repeated from the reflex memory.
//
// Pinned here:
//  1. A `reflex_hit` stream event labels the reply it belongs to, once.
//  2. The send path forwards `skipLocalAnswer` only when asked to.
// That Regenerate asks for it is pinned in services/messageBranching.spec.js.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/utils/ChatWindow.js', () => ({ Message: class {}, ChatWindow: class {} }));
vi.mock('@/tt.config.js', () => ({ API_CONFIG: { BASE_URL: 'http://localhost:3333' } }));
vi.mock('@/services/chatChannelConfig.js', () => ({
  resolveChannelProviderModel: vi.fn(),
  resolveChannelEnabledTools: vi.fn(),
}));
vi.mock('@/composables/useRealtimeSync.js', () => ({ emitSteer: vi.fn(), emitClearSteer: vi.fn() }));
vi.mock('@/utils/safeTruncate.js', () => ({ safeTruncate: (s) => s }));

const CONV = 'conv-1';
const REPLY = 'msg-asst-1';

let chat;
let streamEvents;
let state;
let commit;

const makeState = () => ({
  activeConversationId: CONV,
  currentConversationId: null,
  unreadOutputIds: {},
  pendingSteer: '',
  messages: [],
  conversations: {},
  activeSkillByConv: {},
  activeGoalByConv: {},
  aiByConv: {},
});

beforeEach(async () => {
  vi.resetModules();
  localStorage.clear();
  global.fetch = vi.fn();
  chat = (await import('./chat.js')).default;
  streamEvents = await import('./chat/chatStreamEvents.js');
  state = makeState();
  // Real mutations, real state — only the commit indirection is stubbed.
  commit = vi.fn((type, payload) => {
    const fn = chat.mutations[type];
    if (fn) fn(state, payload);
  });
});

describe('a reflex_hit stream event', () => {
  const reply = () => state.conversations[CONV].messages.find((message) => message.id === REPLY);
  const hit = (assistantMessageId = REPLY) =>
    streamEvents.handleScopedStreamEvent({ commit, state, dispatch: vi.fn() }, 'reflex_hit', { assistantMessageId, local: true, sightings: 3 }, CONV);

  beforeEach(() => {
    state.conversations[CONV] = { messages: [{ id: 'msg-user-1', role: 'user', content: 'hi' }, { id: REPLY, role: 'assistant', content: '' }] };
  });

  it('labels the reply as answered from memory, once', () => {
    hit();
    hit();
    expect(reply().metadata).toEqual([streamEvents.ANSWERED_FROM_MEMORY_TAG]);
    expect(streamEvents.ANSWERED_FROM_MEMORY_TAG).toBe('Answered from memory');
  });

  it('keeps the labels the reply already had', () => {
    reply().metadata = ['Agent Chat'];
    hit();
    expect(reply().metadata).toEqual(['Agent Chat', 'Answered from memory']);
  });

  it('leaves other messages alone, and ignores a reply that is not in the conversation', () => {
    hit('msg-asst-unknown');
    expect(reply().metadata).toBeUndefined();
    hit();
    expect(state.conversations[CONV].messages[0].metadata).toBeUndefined();
  });

  it('still appends the streamed text to the same reply', () => {
    hit();
    streamEvents.handleScopedStreamEvent({ commit, state, dispatch: vi.fn() }, 'content_delta', { assistantMessageId: REPLY, delta: '99.9 percent.' }, CONV);
    expect(reply()).toMatchObject({ content: '99.9 percent.', metadata: ['Answered from memory'] });
  });
});

describe('the send path and skipLocalAnswer', () => {
  const send = async (extra = {}) => {
    global.fetch.mockResolvedValue({ ok: true, body: { getReader: () => ({ read: async () => ({ done: true }) }) } });
    const dispatch = vi.fn(() => Promise.resolve());
    await chat.actions.startStreamingConversation(
      { commit, state, dispatch, rootState: { aiProvider: {} } },
      { userInput: 'hello', provider: 'global-provider', model: 'global-model', ...extra },
    );
    const call = global.fetch.mock.calls.find(([url]) => String(url).includes('/orchestrator/chat'));
    expect(call).toBeTruthy();
    return JSON.parse(call[1].body);
  };

  it('omits the field on an ordinary send', async () => {
    expect(await send()).not.toHaveProperty('skipLocalAnswer');
  });

  it('sends it when the caller asks for a model answer', async () => {
    expect((await send({ skipLocalAnswer: true })).skipLocalAnswer).toBe(true);
  });
});
