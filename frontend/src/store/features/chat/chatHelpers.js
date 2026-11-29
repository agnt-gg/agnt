import { pendingCatchUp } from '@/services/runResume.js';
import { findAgentMentions } from '@/utils/agentMentions.js';
import { ANNIE_ID, ANNIE_NAME } from '@/utils/agentAvatar.js';
import { foldHistorySource } from '@/services/conversationCompaction.js';

/**
 * NO TRANSCRIPT SAVES WHILE A REPLY STREAMS.
 *
 * There used to be a 5 s throttle here that POSTed the whole transcript while
 * text streamed, so a refresh mid-answer would not restore a snapshot from
 * before the answer. Every one of those saves rewrote the whole saved row and
 * its search index (~9.8 MB written per save on a real 2 MB conversation), so
 * a turn's disk cost grew with how long it ran.
 *
 * The server now owns that durability: the run outlives the socket
 * (activeRuns.js), is journalled to disk (runJournal.js), a reload reattaches
 * and replays it, and persistTurnTranscript writes the saved row when the turn
 * ends with no client involved. The client saves once, at the end of the turn
 * ('done' / 'run_ended'). Pinned by chat.streamPersistence.spec.js.
 */

/**
 * A save asked for while another save of the same conversation is in flight.
 * That save serialised the transcript before the change, so returning early
 * (as autosave did) dropped the change: a summary edit, an undo or a reply
 * edit made mid-save never reached the server. It is remembered instead and
 * saved once the in-flight save ends. Keyed per store, because tests build several.
 */
const resaveRequests = new WeakMap();
export const ACTIVE_SLOT = Symbol('active conversation');

export function requestResave(state, key) {
  let pending = resaveRequests.get(state);
  if (!pending) resaveRequests.set(state, (pending = new Set()));
  pending.add(key);
}

export function takeResave(state, key) {
  return !!resaveRequests.get(state)?.delete(key);
}

// Catch-up after the page was away: how many saved conversations to refresh,
// and how long a send waits for a refresh already under way.
export const CATCH_UP_MAX_CONVERSATIONS = 8;
export const CATCH_UP_WAIT_BEFORE_SEND_MS = 4000;

export async function waitForPendingCatchUp() {
  const pending = pendingCatchUp();
  if (!pending) return;
  await Promise.race([pending.catch(() => {}), new Promise((resolve) => setTimeout(resolve, CATCH_UP_WAIT_BEFORE_SEND_MS))]);
}

// The orchestrator chat surface owns this channelKey; every send from chat.js
// resolves provider/model from Vuex (already kept in sync by the popover) and
// the enabled tool list from chatChannelConfig — same convention chatUnified
// uses for sidebar chats.
export const ORCHESTRATOR_CHANNEL_KEY = 'orchestrator:default';

export const MAX_TOOL_RESULT_CHARS = 2000; // Cap tool results in history to avoid huge payloads

// Agent-initiated floor passes (mention_agent) allowed per human message.
// Guards against runaway agent↔agent loops — when the budget is spent the
// floor silently returns to the user.
export const FLOOR_TURN_BUDGET = 6;

/**
 * Which conversation slot does a realtime (socket) chat event belong to?
 *
 * A WRITE MUST CARRY ITS ADDRESS. This is the same rule startStreamingConversation
 * already documents for floor dispatches, and its absence here was a live
 * cross-chat bleed: an event that NAMED a conversation this client had no slot
 * for used to be re-addressed to `activeConversationId` — i.e. delivered to
 * whatever the user happened to be looking at. With an agent chat on screen,
 * the orchestrator's deltas, tool cards and async-tool results were committed
 * into the agent's transcript.
 *
 * The rules, in order:
 *
 *   1. A NAMED conversation is the address, and is never overridden. If the
 *      slot exists we use it; if it does not and this is the first event of a
 *      turn, we create it (that is how another tab's new conversation appears
 *      here). Otherwise we DROP: a mid-turn event for an unknown conversation
 *      means we missed the start, and the only correct recovery is the SSE
 *      replay that run:started / runResume.js performs — which delivers the
 *      turn from `conversation_started` onward rather than from the middle.
 *
 *   2. An UNNAMED event is degenerate (no address at all). It may only apply
 *      to the conversation on screen, and only if that slot really exists.
 *
 * Never returns a conversation the caller did not ask for. Pure, so the
 * routing rule is asserted directly instead of inferred from commit spies.
 *
 * @returns {{conversationId: string, create: boolean}|null} null = drop the event.
 */
export function resolveRealtimeTarget({ conversations = {}, activeConversationId = null } = {}, { type, conversationId } = {}) {
  const isTurnStart = type === 'message_start'
    || type === 'user_message'
    || type === 'autonomous_message_start';

  if (conversationId) {
    if (conversations[conversationId]) return { conversationId, create: false };
    if (isTurnStart) return { conversationId, create: true };
    return null;
  }

  if (activeConversationId && conversations[activeConversationId]) {
    return { conversationId: activeConversationId, create: false };
  }
  return null;
}

/**
 * The live conversation slot for an agent, derived from the slots themselves.
 *
 * Agent conversations are created as `agent-<agentId>` but are RENAMED to the
 * server's UUID by MIGRATE_CONVERSATION_ID as soon as `conversation_started`
 * arrives, so the construct-the-id-again approach silently starts a brand new
 * empty chat from the second turn onward. `conv.agentId` survives that rename
 * (the whole object is moved), which makes it the durable address.
 *
 * Pure, and O(open conversations) — a handful.
 */
export function findAgentConversationId(conversations = {}, agentId) {
  if (!agentId) return null;
  const match = Object.keys(conversations).find((id) => conversations[id]?.agentId === agentId);
  return match || null;
}

/**
 * The participant a conversation is CURRENTLY hearing from, as { id, name }.
 *
 * `id` is an agent id, or ANNIE_ID for the orchestrator — the sentinel the
 * avatar components match against, so a caller never has to special-case her.
 *
 * Pure and O(messages-from-the-end): it stops at the first assistant message
 * rather than scanning a transcript that can run to hundreds of turns.
 *
 * The sentinel is IMPORTED, not redeclared: the avatar components match
 * against the same literal, and two copies of a magic string in two files is
 * the drift this whole change is meant to avoid.
 */
export function currentSpeakerOfConversation(conv) {
  const messages = Array.isArray(conv?.messages) ? conv.messages : [];

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg) continue;

    // The human's turn is in flight: nobody has started answering yet, so the
    // speaker is whoever holds the floor next rather than whoever held it last.
    if (msg.role === 'user') break;

    if (msg.role === 'assistant') {
      if (msg.agentId || msg.agentName) {
        return { id: msg.agentId || msg.agentName, name: msg.agentName || 'Agent' };
      }
      return { id: ANNIE_ID, name: ANNIE_NAME };
    }
  }

  const nextOnFloor = Array.isArray(conv?.floorQueue) ? conv.floorQueue[0] : null;
  if (nextOnFloor) {
    const id = nextOnFloor.agentId || nextOnFloor.id || null;
    const name = nextOnFloor.agentName || nextOnFloor.name || null;
    if (id || name) return { id: id || name, name: name || 'Agent' };
  }

  return { id: ANNIE_ID, name: ANNIE_NAME };
}

/**
 * Classify who a stored message belongs to. Attribution derives from fields
 * that already persist: role 'user' = the human (unless a speaker tag says
 * otherwise — e.g. none today), assistant with agentId/agentName = that
 * agent, any other assistant = the orchestrator (Annie). Absence of
 * attribution on legacy messages therefore reproduces today's behaviour
 * exactly.
 */
export function speakerOfMessage(msg) {
  if (msg.role === 'user') {
    return msg.speaker && msg.speaker.type ? msg.speaker : { type: 'human' };
  }
  if (msg.agentId || msg.agentName) {
    return { type: 'agent', id: msg.agentId || null, name: msg.agentName || null };
  }
  return { type: 'orchestrator', id: null, name: 'Annie' };
}

/**
 * Find @AgentName mentions in a finished assistant message. THE RULE IS
 * WYSIWYG: exactly the mentions MessageItem renders as pills are the ones
 * that pass the floor — same literal-name match, same boundary lookahead,
 * same case sensitivity. Returns agents in order of first appearance.
 * `exclude` drops self-mentions (a speaker never passes the floor to itself).
 */
export function findTextMentions(content, agents, exclude = null) {
  return findAgentMentions(content, agents, exclude);
}

/**
 * Is this assistant message the VIEWER's own turn?
 * viewer null = the orchestrator (Annie). Id match is authoritative; name
 * match is the fallback for conversations persisted before agentId existed.
 * assumeOwnAssistant covers dedicated agent conversations whose early
 * messages predate agent attribution entirely — in a dedicated conversation
 * every assistant turn IS the agent.
 */
function isOwnAssistantMessage(speaker, viewer, assumeOwnAssistant) {
  if (!viewer) return speaker.type === 'orchestrator';
  if (speaker.type === 'agent') {
    if (speaker.id && viewer.id) return speaker.id === viewer.id;
    if (speaker.name && viewer.name) return speaker.name === viewer.name;
    return assumeOwnAssistant === true;
  }
  return assumeOwnAssistant === true;
}

/**
 * Build chat history with proper tool call messages.
 * Sends OpenAI-compatible format: assistant messages with tool_calls,
 * followed by role:"tool" result messages. The backend adapters handle
 * converting to provider-specific formats (Anthropic, Gemini, etc.).
 */
/**
 * Split an assistant message into tool rounds by walking contentParts.
 *
 * A round is the text that preceded a group of tool calls, plus those calls.
 * A trailing text part with no calls after it is a closing prose-only round.
 * The reducer already separates rounds: text arriving after a tool_call part
 * starts a new text part, so the interleave in contentParts is the real one.
 *
 * Falls back to the legacy single-round shape when contentParts is absent
 * (messages persisted before the field existed) or does not reference every
 * tool call — never drop a call the model actually made.
 */
function splitIntoRounds(msg) {
  const parts = Array.isArray(msg.contentParts) ? msg.contentParts : null;
  const legacy = () => [{ text: msg.content || '', toolCalls: msg.toolCalls }];
  if (!parts || parts.length === 0) return legacy();

  const byId = new Map(msg.toolCalls.map((tc) => [tc.id, tc]));
  const referenced = new Set(parts.filter((p) => p.type === 'tool_call').map((p) => p.toolCallId));
  if (!msg.toolCalls.every((tc) => referenced.has(tc.id))) return legacy();

  const rounds = [];
  let text = '';
  let toolCalls = [];
  for (const part of parts) {
    if (part.type === 'text') {
      if (toolCalls.length > 0) {
        rounds.push({ text, toolCalls });
        text = '';
        toolCalls = [];
      }
      text += part.text || '';
    } else if (part.type === 'tool_call') {
      const tc = byId.get(part.toolCallId);
      if (tc) toolCalls.push(tc);
    }
  }
  if (text || toolCalls.length > 0) rounds.push({ text, toolCalls });
  return rounds.length > 0 ? rounds : legacy();
}

export function buildChatHistory(messages, provider = null, viewer = null, options = {}) {
  const result = [];
  const assumeOwnAssistant = options.assumeOwnAssistant === true;
  const normalizedProvider = String(provider || '').trim().toLowerCase();
  const preserveReasoningContent = new Set(['deepseek', 'kimi', 'kimi-code', 'zai']).has(normalizedProvider);
  // A compressed conversation sends its summary in place of everything above
  // the fold marker (conversationCompaction.js). The screen keeps every
  // message; the wire gets the summary plus the live tail.
  const validMessages = foldHistorySource(messages).filter(
    (msg) => msg && msg.role && (msg.role === 'user' || msg.role === 'assistant')
  );

  for (const msg of validMessages) {
    // ---- Group chat: render the transcript from the responding speaker's
    // point of view. A FOREIGN assistant turn (another agent, or Annie when
    // an agent is responding) becomes an attributed user turn — the model
    // must never read someone else's words as its own prior output. Foreign
    // tool_calls are flattened to prose: replaying another speaker's
    // tool_call ids would hard-fail provider validation (orphaned ids) and
    // break unit grouping inside context compression.
    if (msg.role === 'assistant') {
      const speaker = speakerOfMessage(msg);
      if (!isOwnAssistantMessage(speaker, viewer, assumeOwnAssistant)) {
        const label = speaker.type === 'agent' ? `@${speaker.name || 'agent'}` : 'Annie';
        const text = typeof msg.content === 'string' ? msg.content : '';
        const toolNames = (msg.toolCalls || []).map((tc) => tc && tc.name).filter(Boolean);
        if (!text && toolNames.length === 0) continue;
        const toolNote = toolNames.length ? `\n[used tools: ${toolNames.join(', ')}]` : '';
        result.push({
          role: 'user',
          content: `[${label}]: ${text}${toolNote}`,
          // Metadata for backend context management (Strategy-4 human
          // preference, summary labelling). Stripped before the provider wire.
          speaker: { type: speaker.type, name: speaker.name || 'Annie' },
        });
        continue;
      }
    }

    const reasoningContent = preserveReasoningContent
      ? (msg.reasoning_content || msg.reasoning || '').trim()
      : '';

    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      // ONE ASSISTANT TURN PER ROUND, IN THE ORDER IT HAPPENED.
      //
      // A two-round turn streamed as text₁ → call₁ → result₁ → text₂ → call₂
      // → result₂. Emitting it as ONE assistant message (all prose, then every
      // call) rewrites that into "narrate every outcome, then run the tools",
      // and the model — a few-shot imitator of its own transcript, see
      // turnContinuity.js — learns to do exactly that on the next turn.
      // contentParts is the only record of the real interleaving; walk it.
      const rounds = splitIntoRounds(msg);
      for (const round of rounds) {
        const assistantMessage = { role: 'assistant', content: round.text };
        if (round.toolCalls.length > 0) {
          assistantMessage.tool_calls = round.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: {
              name: tc.name,
              arguments: typeof tc.args === 'string' ? tc.args : JSON.stringify(tc.args || {}),
            },
          }));
        }
        if (reasoningContent && round === rounds[0]) {
          assistantMessage.reasoning_content = reasoningContent;
        }
        result.push(assistantMessage);

        // Tool result messages for THIS round only
        for (const tc of round.toolCalls) {
          if (tc.result !== undefined || tc.error) {
            let content;
            if (tc.error) {
              content = JSON.stringify({ error: tc.error });
            } else if (typeof tc.result === 'string') {
              content = tc.result;
            } else {
              content = JSON.stringify(tc.result ?? '');
            }
            if (content.length > MAX_TOOL_RESULT_CHARS) {
              content = content.substring(0, MAX_TOOL_RESULT_CHARS) + '\n[...truncated]';
            }
            result.push({ role: 'tool', tool_call_id: tc.id, content });
          }
        }
      }
    } else {
      const historyMessage = { role: msg.role, content: msg.content || '' };
      if (msg.role === 'assistant' && reasoningContent) {
        historyMessage.reasoning_content = reasoningContent;
      }
      result.push(historyMessage);
    }
  }

  return result;
}
export const MAX_IMAGE_CACHE = 50; // LRU limit for image cache
export const MAX_DATA_CACHE = 50; // LRU limit for data cache
export const MAX_AGENT_CONVERSATIONS = 20; // LRU limit for agent conversation cache
export const MAX_CONVERSATIONS = 20; // LRU limit for concurrent conversation slots

/**
 * Build the rich completion prompt that gets injected when a goal terminates.
 * Includes verdict, per-task outputs (truncated), and a strong instruction
 * telling Annie to SUMMARIZE the work, not redo it. The trailing instruction
 * is what prevents the LLM from re-executing the goal's task itself.
 */
export function buildGoalCompletionPrompt(goal, eventKind, eventData, truncate) {
  const title = goal.title || 'Goal';
  const status = goal.status || 'finished';
  const score = eventData.score != null ? Math.round(eventData.score)
    : goal.evaluation?.scores?.overall != null ? Math.round(goal.evaluation.scores.overall)
    : null;
  const passed = eventData.passed != null ? !!eventData.passed
    : goal.evaluation?.passed != null ? !!goal.evaluation.passed
    : null;
  const feedback = truncate(
    eventData.feedback || goal.evaluation?.feedback || goal.evaluation?.recommendations?.join('; ') || '',
    800,
  );
  const errorReason = eventKind === 'loop_error'
    ? truncate(eventData.error || eventData.reason || 'unknown error', 600)
    : null;

  const tasks = Array.isArray(goal.tasks) ? goal.tasks : [];
  const taskLines = tasks.map((t, i) => {
    const tStatus = t.status || 'unknown';
    const icon = tStatus === 'completed' ? '✓' : tStatus === 'failed' ? '✗' : tStatus === 'running' ? '…' : '○';
    const agent = t.agent_name || t.agentName || '';
    const agentPart = agent ? ` (agent: ${agent})` : '';
    const outputStr = t.output != null
      ? (typeof t.output === 'string' ? t.output : JSON.stringify(t.output))
      : '';
    const errStr = t.error || '';
    const tail = errStr
      ? ` — error: ${truncate(errStr, 300)}`
      : outputStr
      ? ` — output: ${truncate(outputStr, 400)}`
      : '';
    return `${i + 1}. ${icon} ${t.title || 'Task ' + (i + 1)}${agentPart} [${tStatus}]${tail}`;
  });

  // Roll up high-level tool usage if available on tasks
  const toolUseCounts = {};
  for (const t of tasks) {
    const tools = t.tools_used || t.toolsUsed || (Array.isArray(t.required_tools) ? t.required_tools : []);
    if (Array.isArray(tools)) {
      for (const tool of tools) {
        const name = typeof tool === 'string' ? tool : tool?.name;
        if (name) toolUseCounts[name] = (toolUseCounts[name] || 0) + 1;
      }
    }
  }
  const toolSummary = Object.keys(toolUseCounts).length > 0
    ? Object.entries(toolUseCounts).map(([n, c]) => `${n}×${c}`).join(', ')
    : null;

  const headerKind = eventKind === 'loop_error' ? 'GOAL ERRORED' : 'GOAL COMPLETED';
  const lines = [
    `[${headerKind}: ${title}]`,
    `Final status: ${status}${score != null ? ` · score: ${score}/100` : ''}${passed != null ? ` · ${passed ? 'PASSED' : 'NEEDS REVIEW'}` : ''}`,
    goal.description ? `Goal description: ${truncate(goal.description, 300)}` : null,
    errorReason ? `Error: ${errorReason}` : null,
    feedback ? `Verdict feedback: ${feedback}` : null,
    '',
    'Tasks executed:',
    taskLines.length > 0 ? taskLines.join('\n') : '(no task records returned by API)',
    toolSummary ? `\nTools used: ${toolSummary}` : null,
    '',
    'INSTRUCTIONS FOR ANNIE: The goal has finished executing. Read the task results above carefully and write a clear, well-structured summary for the user that explains:',
    '  • What the goal was meant to accomplish',
    '  • What each task produced (the actual outputs above)',
    '  • The final verdict and score, and why it passed or needs review',
    '  • Any concrete deliverables, artifacts, files, or links produced',
    'IMPORTANT: Do NOT re-execute or re-attempt the goal — the work is already done. Just synthesize and explain. If a task output was truncated, mention that the user can see the full output in the goal trace.',
  ].filter(Boolean);

  return lines.join('\n');
}

/**
 * Create an isolated state object for a single conversation.
 * Each conversation gets its own messages, streaming state, caches, etc.
 */
export function createConversationState(conversationId) {
  return {
    conversationId,
    messages: [],
    isStreaming: false,
    isRemoteStreaming: false,
    // A reattach has been decided on but its replay has not arrived yet.
    //
    // isStreaming cannot serve here: it is deliberately raised only once the
    // server sends something, so a page load where nothing is running does not
    // flash a spinner. That leaves a gap of one HTTP round trip during which
    // the socket delta mirror is still applying content — and the replay that
    // follows starts from the beginning of the turn, so whatever landed in that
    // gap is applied a second time (SCOPED_ADD_MESSAGE pushes without checking
    // ids, SCOPED_APPEND_MESSAGE_CONTENT appends unconditionally: a duplicated
    // bubble AND duplicated prose).
    //
    // This flag closes the gap from the instant the decision is made.
    isReattaching: false,
    streamAbortController: null,
    streamReader: null,
    activeAsyncTools: new Map(),
    imageCache: new Map(),
    dataCache: new Map(),
    savedOutputId: null,
    savedOutputTitle: null,
    // Hash of the stored content this slot last loaded or saved. Sent with
    // every save, so the server can refuse one that would erase turns it ran
    // while this client was away (RunService stale-client guard).
    savedContentHash: null,
    isSaving: false,
    saveStatus: null,
    lastSaveTimestamp: null,
    autosaveDebounceTimer: null,
    agentId: null,
    agentName: null,
    agentAvatar: null,
    streamEventCallbacks: [],
    pendingSteer: '', // Per-conversation so switching chats doesn't drag a steer
    // Quick-reply pills, for the same reason: `{ items, anchor }` or null,
    // saved with the transcript. See conversationSuggestions.js.
    suggestions: null,
    isLoadingSuggestions: false,
    // Group-chat floor state: agents queued to respond (via mention_agent),
    // how many agent-initiated turns this human message has consumed, and the
    // last agent dispatched (self-repeat cycle guard).
    floorQueue: [],
    floorTurnsUsed: 0,
    lastFloorAgentId: null,
    // Context & Cost → Compress. One distillation in flight per conversation;
    // the last failure is kept so the panel can show why, not just that.
    isCompacting: false,
    compactionError: null,
    // The agent runs THIS conversation started, as heard over its own stream
    // (`agent_execution_started` / `_completed`). Real-time, unlike the
    // execution-history snapshot, and scoped by construction — which is what
    // lets the inspector say "working now" about this thread and be right.
    // Bounded (LIVE_RUNS_KEPT); the history store is the record.
    liveRuns: [],
  };
}

/**
 * The key a conversation slot is stored under right now, found by identity.
 *
 * An async action must not re-resolve its slot by the id it started with:
 * MIGRATE_CONVERSATION_ID re-keys a slot from its temp- id to the server's
 * UUID while requests are in flight. The slot OBJECT is carried over intact,
 * so identity is the one address that survives the rename.
 */
export function slotKeyOf(state, conv) {
  if (!conv) return null;
  return Object.keys(state.conversations).find((key) => state.conversations[key] === conv) || null;
}

/** Live runs remembered per conversation. Only the running ones matter; the
 *  rest are kept briefly so a late `_completed` still finds its row. */
export const LIVE_RUNS_KEPT = 20;

/**
 * Sync a conversation's state to the flat "mirror" properties on root state.
 * Existing components read state.messages, state.isStreaming, etc. directly,
 * so we keep those in sync with the active conversation.
 */
export function syncMirror(state, conv) {
  state.messages = conv.messages;
  state.isStreaming = conv.isStreaming;
  state.isRemoteStreaming = conv.isRemoteStreaming;
  state.streamReader = conv.streamReader;
  state.streamAbortController = conv.streamAbortController;
  state.activeAsyncTools = conv.activeAsyncTools;
  state.imageCache = conv.imageCache;
  state.dataCache = conv.dataCache;
  state.savedOutputId = conv.savedOutputId;
  state.savedOutputTitle = conv.savedOutputTitle;
  state.isSaving = conv.isSaving;
  state.saveStatus = conv.saveStatus;
  state.lastSaveTimestamp = conv.lastSaveTimestamp;
  state.autosaveDebounceTimer = conv.autosaveDebounceTimer;
  state.currentAgentId = conv.agentId;
  state.currentAgentName = conv.agentName;
  state.currentAgentAvatar = conv.agentAvatar;
  state.currentConversationId = conv.conversationId;
  state.pendingSteer = conv.pendingSteer || '';
}

