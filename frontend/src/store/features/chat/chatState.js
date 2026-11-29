import { ChatWindow } from '@/utils/ChatWindow.js';

export const chatState = {
    mainChatWindow: new ChatWindow(),
    activeStreamId: null,
    isStreaming: false,
    isRemoteStreaming: false, // True when another tab is streaming (for "thinking" indicator)
    // Mid-turn steer text awaiting drain. Set when the user submits a message
    // while a turn is already streaming. Auto-fires as a new user turn when
    // the current turn ends if it was never drained at a tool-round seam.
    pendingSteer: '',
    messageCount: 0,
    messages: [],
    page: null,
    // Stream processing state
    activeStream: null,
    streamReader: null,
    streamAbortController: null,
    currentConversationId: null,
    // Event callbacks for stream events
    streamEventCallbacks: [],
    // Active async tool executions (for stopping them)
    activeAsyncTools: new Map(), // Map<executionId, { toolName, messageId, toolCallId }>
    // Image cache for generated images
    imageCache: new Map(),
    // Data cache for offloaded large content (DATA_REF resolution)
    dataCache: new Map(),
    // Autosave state
    savedOutputId: null,
    savedOutputTitle: null, // Cached title to avoid re-fetching full record on autosave
    lastSaveTimestamp: null,
    isSaving: false,
    autosaveEnabled: true,
    saveStatus: null, // 'saving', 'saved', 'error'
    autosaveDebounceTimer: null,
    // Agent chat support - unified with main chat
    currentAgentId: null, // ID of agent being chatted with (null for main chat)
    currentAgentName: null, // Name of agent for display
    currentAgentAvatar: null, // Avatar URL for agent
    // Agent conversation cache - stores conversations per agent for quick switching
    agentConversations: {}, // { agentId: { messages: [], conversationId: null, savedOutputId: null } }
    // Per-conversation state map for concurrent conversations
    conversations: {}, // { conversationId: ConversationState }
    activeConversationId: null, // ID of the conversation currently displayed in the UI
    savedMainConversationId: null, // Saved main conversation ID when switching to agent chat
    // Per-conversation context bindings — the full skill/goal objects attached
    // to each conversation. Persisted to backend via /api/conversations/:id/settings
    // so reloading restores the chips and the orchestrator system prompt injection.
    activeSkillByConv: {}, // { conversationId: skillObj }
    activeGoalByConv: {},  // { conversationId: goalObj }
    // Per-conversation AI override — the { provider, model } this conversation
    // pinned for itself. Wins over the caller-passed global selection at send
    // time; persisted alongside skill/goal bindings in conversation_settings
    // so it survives reloads and follows the conversation across devices.
    aiByConv: {}, // { conversationId: { provider, model } }
    // { conversationId: 'pinned'|'default'|'dynamic' }. Absent = the
    // conversation has expressed nothing and inherits the account setting.
    // Deliberately a SEPARATE map from aiByConv: that override is atomic
    // (provider AND model or nothing), and folding a third field into it would
    // make "clear the pin but keep the mode" impossible to express.
    routingModeByConv: {},
    // /goal create flow flag: when true, the next submitted message creates a
    // new goal (POST /api/goals) and auto-attaches it instead of being chatted.
    goalCreateMode: false,
    // NOTE: sidebar unread state used to live here as a localStorage-backed
    // id map. It is now DERIVED from server columns (last_read_at vs
    // updated_at on content_outputs) — see store/features/contentOutputs.js
    // and utils/conversationAttention.js. Server truth is cross-device;
    // the localStorage map was per-device and drifted.
};
