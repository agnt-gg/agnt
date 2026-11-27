import { Message, ChatWindow } from '@/views/_components/base/ChatWindow';
import { API_CONFIG } from '@/tt.config.js';
import { reconcileCompactedTranscript } from '../../../../backend/src/utils/compactedTranscript.js';
import { resolveChannelEnabledTools } from '@/services/chatChannelConfig.js';
import { emitSteer, emitClearSteer } from '@/composables/useRealtimeSync.js';
import { safeTruncate } from '@/utils/safeTruncate.js';
import { reattachRun, cancelRun, fetchConversation, saveReplyEdit, truncateConversation, forkConversation } from '@/services/chatService.js';
import { deleteCut, forkCut } from '@/services/messageBranching.js';
import { editableReplyId, closingText, applyReplyEdit } from '@/services/assistantReplyEdit.js';
import { reduceConversationWork } from '@/services/conversationWorkState.js';
import { serverMessagesToUi, transcriptSubstance } from '@/services/chatStreamReducer.js';
import { serializeTranscript, parseTranscript, deriveTitle } from '@/services/conversationTranscript.js';
import { applySteerToTranscript, repairLegacySteerReplayBlocks, mergeSteeredTranscripts, captureReplaySteers, restoreReplaySteers } from '@/services/steeredTranscript.js';
import {
  anchorSuggestions,
  isAnchoredTo,
  normalizeStoredSuggestions,
  requestSuggestions,
  suggestionAnchor,
  suggestionsFor,
} from '@/services/conversationSuggestions.js';
import { markRunStarted, markRunEnded } from '@/services/inflightRuns.js';
import { pendingCatchUp } from '@/services/runResume.js';
import { catchUpTranscript } from '@/services/transcriptCatchUp.js';
import { consumeVoiceTurn } from '@/services/voiceTurn.js';
import { findAgentMentions } from '@/utils/agentMentions.js';
import { renameScrollPosition } from '@/services/chatScrollPositions.js';
import { healStaleToolCalls, settleOpenToolCalls } from '@/utils/toolCallSettlement.js';
import { dispatchGlobalFrontendEvent } from '@/services/globalFrontendEvents.js';
import { getClientId, isOwnAnnouncement } from '@/services/clientId.js';
import { ANNIE_ID, ANNIE_NAME } from '@/utils/agentAvatar.js';
import {
  foldHistorySource,
  chooseFoldIndex,
  activeCompactionIndex,
  createCompactionMessage,
  estimateTokens as estimateCompactionTokens,
  estimateMessagesTokens as estimateUiMessagesTokens,
  requestCompaction,
} from '@/services/conversationCompaction.js';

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
const ACTIVE_SLOT = Symbol('active conversation');

function requestResave(state, key) {
  let pending = resaveRequests.get(state);
  if (!pending) resaveRequests.set(state, (pending = new Set()));
  pending.add(key);
}

function takeResave(state, key) {
  return !!resaveRequests.get(state)?.delete(key);
}

// Catch-up after the page was away: how many saved conversations to refresh,
// and how long a send waits for a refresh already under way.
const CATCH_UP_MAX_CONVERSATIONS = 8;
const CATCH_UP_WAIT_BEFORE_SEND_MS = 4000;

async function waitForPendingCatchUp() {
  const pending = pendingCatchUp();
  if (!pending) return;
  await Promise.race([pending.catch(() => {}), new Promise((resolve) => setTimeout(resolve, CATCH_UP_WAIT_BEFORE_SEND_MS))]);
}

// The orchestrator chat surface owns this channelKey; every send from chat.js
// resolves provider/model from Vuex (already kept in sync by the popover) and
// the enabled tool list from chatChannelConfig — same convention chatUnified
// uses for sidebar chats.
const ORCHESTRATOR_CHANNEL_KEY = 'orchestrator:default';

const MAX_TOOL_RESULT_CHARS = 2000; // Cap tool results in history to avoid huge payloads

// Agent-initiated floor passes (mention_agent) allowed per human message.
// Guards against runaway agent↔agent loops — when the budget is spent the
// floor silently returns to the user.
const FLOOR_TURN_BUDGET = 6;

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
const MAX_IMAGE_CACHE = 50; // LRU limit for image cache
const MAX_DATA_CACHE = 50; // LRU limit for data cache
const MAX_AGENT_CONVERSATIONS = 20; // LRU limit for agent conversation cache
const MAX_CONVERSATIONS = 20; // LRU limit for concurrent conversation slots

/**
 * Build the rich completion prompt that gets injected when a goal terminates.
 * Includes verdict, per-task outputs (truncated), and a strong instruction
 * telling Annie to SUMMARIZE the work, not redo it. The trailing instruction
 * is what prevents the LLM from re-executing the goal's task itself.
 */
function buildGoalCompletionPrompt(goal, eventKind, eventData, truncate) {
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
function createConversationState(conversationId) {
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
function slotKeyOf(state, conv) {
  if (!conv) return null;
  return Object.keys(state.conversations).find((key) => state.conversations[key] === conv) || null;
}

/** Live runs remembered per conversation. Only the running ones matter; the
 *  rest are kept briefly so a late `_completed` still finds its row. */
const LIVE_RUNS_KEPT = 20;

/**
 * Sync a conversation's state to the flat "mirror" properties on root state.
 * Existing components read state.messages, state.isStreaming, etc. directly,
 * so we keep those in sync with the active conversation.
 */
function syncMirror(state, conv) {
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

export default {
  namespaced: true,
  state: {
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
  },
  mutations: {
    SET_PAGE(state, page) {
      state.page = page;
    },
    SET_STREAMING(state, value) {
      state.isStreaming = value;
    },
    SET_REMOTE_STREAMING(state, value) {
      state.isRemoteStreaming = value;
    },
    /**
     * Park a steer on the conversation whose turn it is aimed at.
     *
     * TAKES AN EXPLICIT conversationId ON PURPOSE. This used to write to
     * `state.activeConversationId` — the conversation on SCREEN — while the
     * drain side cleared the conversation that was STREAMING. Those are the
     * same id right up until the user clicks away, and the moment they differ
     * the buffer is orphaned: never drained, then replayed. Naming the owner
     * here means the write and every clear address the same slot.
     *
     * Appends rather than replaces, so several steers inside one round all
     * count — which is also why an orphaned buffer was so visible: the next
     * utterance arrived joined to the stale one by a newline.
     */
    SCOPED_SET_PENDING_STEER(state, { conversationId, content }) {
      const conv = state.conversations[conversationId];
      const prev = conv?.pendingSteer || '';
      const next = prev ? `${prev}\n${content}` : content;
      if (conv) conv.pendingSteer = next;
      // Mirror to flat state only while this conversation is the one on
      // screen; the chip belongs to the conversation that owns the steer.
      if (state.activeConversationId === conversationId) state.pendingSteer = next;
    },
    /** Replace one conversation's suggestions; null clears them. */
    SCOPED_SET_SUGGESTIONS(state, { conversationId, suggestions }) {
      const conv = state.conversations[conversationId];
      if (conv) conv.suggestions = normalizeStoredSuggestions(suggestions);
    },
    SCOPED_SET_SUGGESTIONS_LOADING(state, { conversationId, value }) {
      const conv = state.conversations[conversationId];
      if (conv) conv.isLoadingSuggestions = !!value;
    },
    CLEAR_PENDING_STEER(state) {
      const conv = state.conversations[state.activeConversationId];
      if (conv) conv.pendingSteer = '';
      state.pendingSteer = '';
    },
    SCOPED_CLEAR_PENDING_STEER(state, { conversationId }) {
      // Clear steer on a specific conversation slot — used when the SSE
      // event for a steer drain arrives and the user may have already
      // switched away to a different conversation in this tab.
      const conv = state.conversations[conversationId];
      if (conv) conv.pendingSteer = '';
      if (state.activeConversationId === conversationId) state.pendingSteer = '';
    },

    // ---- Group-chat floor mutations ----------------------------------
    SCOPED_QUEUE_FLOOR_PASS(state, { conversationId, agent }) {
      const conv = state.conversations[conversationId];
      if (!conv || !agent || !agent.id) return;
      if (!Array.isArray(conv.floorQueue)) conv.floorQueue = [];
      if (conv.floorQueue.some((a) => a.id === agent.id)) return;
      conv.floorQueue.push(agent);
    },
    SCOPED_RESET_FLOOR(state, { conversationId }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      conv.floorQueue = [];
      conv.floorTurnsUsed = 0;
      conv.lastFloorAgentId = null;
    },
    SCOPED_FLOOR_DISPATCHED(state, { conversationId, agentId }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      conv.floorQueue = (conv.floorQueue || []).filter((a) => a.id !== agentId);
      conv.floorTurnsUsed = (conv.floorTurnsUsed || 0) + 1;
      conv.lastFloorAgentId = agentId;
    },
    SET_ACTIVE_STREAM(state, value) {
      state.activeStreamId = value;
    },
    SET_STREAM_READER(state, reader) {
      state.streamReader = reader;
    },
    SET_STREAM_ABORT_CONTROLLER(state, controller) {
      state.streamAbortController = controller;
    },
    SET_CONVERSATION_ID(state, id) {
      state.currentConversationId = id;
    },
    ADD_STREAM_EVENT_CALLBACK(state, callback) {
      state.streamEventCallbacks.push(callback);
    },
    REMOVE_STREAM_EVENT_CALLBACK(state, callback) {
      const index = state.streamEventCallbacks.indexOf(callback);
      if (index > -1) {
        state.streamEventCallbacks.splice(index, 1);
      }
    },
    CLEAR_STREAM_EVENT_CALLBACKS(state) {
      state.streamEventCallbacks = [];
    },
    ADD_MESSAGE(state, message) {
      if (message && message.role && message.content !== undefined) {
        state.messages.push(message);
      } else {
        console.error('Invalid message format pushed to store:', message);
      }
    },
    SET_MESSAGES(state, messages) {
      // Batch-set all messages at once (single reactive update instead of N commits)
      state.messages = messages.filter(
        (msg) => msg && msg.role && msg.content !== undefined
      );
    },
    SET_SAVED_OUTPUT_TITLE(state, title) {
      state.savedOutputTitle = title;
    },
    /**
     * A saved row's title changed on the server (auto-title, a rename in
     * another tab). The header reads savedOutputTitle, a client cache that
     * otherwise only ever holds what THIS tab derived, so follow the row.
     */
    SYNC_SAVED_OUTPUT_TITLE(state, { outputId, title } = {}) {
      if (!outputId || typeof title !== 'string' || !title) return;
      if (state.savedOutputId === outputId) state.savedOutputTitle = title;
      for (const conv of Object.values(state.conversations || {})) {
        if (conv && conv.savedOutputId === outputId) conv.savedOutputTitle = title;
      }
    },
    REMOVE_MESSAGE(state, messageId) {
      const index = state.messages.findIndex(m => m.id === messageId);
      if (index !== -1) {
        state.messages.splice(index, 1);
      }
    },
    ADD_ACTIVE_ASYNC_TOOL(state, { executionId, toolName, messageId, toolCallId }) {
      state.activeAsyncTools.set(executionId, { toolName, messageId, toolCallId });
      state.activeAsyncTools = new Map(state.activeAsyncTools);
    },
    REMOVE_ACTIVE_ASYNC_TOOL(state, executionId) {
      state.activeAsyncTools.delete(executionId);
      state.activeAsyncTools = new Map(state.activeAsyncTools);
    },
    CLEAR_ACTIVE_ASYNC_TOOLS(state) {
      state.activeAsyncTools.clear();
    },
    UPDATE_MESSAGE_CONTENT(state, { messageId, content }) {
      const message = state.messages.find((m) => m.id === messageId);
      if (message) {
        message.content = content;
      }
    },
    APPEND_MESSAGE_CONTENT(state, { messageId, delta }) {
      const message = state.messages.find((m) => m.id === messageId);
      if (message) {
        message.content = (message.content || '') + delta;
        // Track content parts for interleaved rendering
        if (!message.contentParts) message.contentParts = [];
        const lastPart = message.contentParts[message.contentParts.length - 1];
        if (lastPart && lastPart.type === 'text') {
          lastPart.text += delta;
        } else {
          message.contentParts.push({ type: 'text', text: delta });
        }
      }
    },
    APPEND_MESSAGE_REASONING(state, { messageId, delta }) {
      const message = state.messages.find((m) => m.id === messageId);
      if (message) {
        message.reasoning = (message.reasoning || '') + delta;
        message.reasoning_content = (message.reasoning_content || '') + delta;
      }
    },
    ADD_TOOL_CALL(state, { messageId, toolCall }) {
      const message = state.messages.find((m) => m.id === messageId);
      if (message) {
        if (!message.toolCalls) {
          message.toolCalls = [];
        }
        // Avoid adding duplicates
        if (!message.toolCalls.some((tc) => tc.id === toolCall.id)) {
          message.toolCalls.push(toolCall);
          // Track content parts for interleaved rendering
          if (!message.contentParts) message.contentParts = [];
          message.contentParts.push({ type: 'tool_call', toolCallId: toolCall.id });
        }
      }
    },
    UPDATE_TOOL_CALL_RESULT(state, { messageId, toolCallId, result, error, status }) {
      // Search by messageId first, then fall back to scanning all messages
      let message = messageId ? state.messages.find((m) => m.id === messageId) : null;

      if (!message) {
        for (const msg of state.messages) {
          if (msg.toolCalls && msg.toolCalls.some(tc => tc.id === toolCallId)) {
            message = msg;
            break;
          }
        }
      }

      if (message && message.toolCalls) {
        const toolCallIndex = message.toolCalls.findIndex((tc) => tc.id === toolCallId);
        if (toolCallIndex !== -1) {
          // Use array splice to ensure Vue reactivity triggers
          const toolCall = message.toolCalls[toolCallIndex];
          const updatedToolCall = {
            ...toolCall,
            result: result,
            error: error,
            ...(status && { status: status }),
          };
          message.toolCalls.splice(toolCallIndex, 1, updatedToolCall);
        }
      }
    },
    RESET_CHAT(state) {
      // Abort any active stream before resetting
      if (state.streamAbortController) {
        try { state.streamAbortController.abort(); } catch (e) { /* already aborted */ }
        state.streamAbortController = null;
      }
      if (state.streamReader) {
        try { state.streamReader.cancel(); } catch (e) { /* already cancelled */ }
        state.streamReader = null;
      }

      state.activeStreamId = null;
      state.isStreaming = false;
      state.isRemoteStreaming = false;
      state.currentConversationId = null;
      state.activeAsyncTools = new Map();
      state.imageCache = new Map();

      // Clear current agent context to prevent stale agent names in outputs
      state.currentAgentId = null;
      state.currentAgentName = null;
      state.currentAgentAvatar = null;

      // Clear ChatWindow maps to prevent memory leaks
      if (state.mainChatWindow) {
        state.mainChatWindow.messages.clear();
        state.mainChatWindow.threads.clear();
      }

      // Clear autosave state
      if (state.autosaveDebounceTimer) {
        clearTimeout(state.autosaveDebounceTimer);
      }
      state.savedOutputId = null;
      state.savedOutputTitle = null;
      state.lastSaveTimestamp = null;
      state.isSaving = false;
      state.saveStatus = null;
      state.autosaveDebounceTimer = null;

      // If there's an active conversation slot, reset it and re-sync the mirror
      // so state.messages and conv.messages stay the same reference.
      if (state.activeConversationId && state.conversations[state.activeConversationId]) {
        const conv = state.conversations[state.activeConversationId];
        // Abort conversation-scoped stream resources
        if (conv.streamAbortController) {
          try { conv.streamAbortController.abort(); } catch (e) { /* already aborted */ }
          conv.streamAbortController = null;
        }
        if (conv.streamReader) {
          try { conv.streamReader.cancel(); } catch (e) { /* already cancelled */ }
          conv.streamReader = null;
        }
        conv.messages.splice(0);
        conv.isStreaming = false;
        conv.isRemoteStreaming = false;
        conv.activeAsyncTools = new Map();
        conv.imageCache = new Map();
        conv.dataCache = new Map();
        conv.savedOutputId = null;
        conv.savedOutputTitle = null;
        conv.isSaving = false;
        conv.saveStatus = null;
        conv.agentId = null;
        conv.agentName = null;
        conv.agentAvatar = null;
        if (conv.autosaveDebounceTimer) {
          clearTimeout(conv.autosaveDebounceTimer);
          conv.autosaveDebounceTimer = null;
        }
        // Re-sync: state.messages points to the conv's (now-empty) array
        state.messages = conv.messages;
      } else {
        state.messages = [];
      }
    },

    /**
     * Forget every conversation this signed-in account had open.
     *
     * RESET_CHAT only empties the conversation on screen. When the SESSION ends
     * (sign-out, or signing in as another account) everything in this module
     * belongs to the account that just left: every background conversation,
     * the agent caches, and the per-conversation skill/goal/AI bindings. They
     * used to survive, so the next account opened onto the previous account's
     * chat.
     *
     * Not the generic withUserScopedReset: this state holds live streams and
     * timers that must be stopped, not just dropped, and component-owned
     * subscriptions (`streamEventCallbacks`) that a kept-alive Chat screen
     * registered once and will not register again. store/chatSessionReset.spec.js
     * names exactly what survives and fails if a new state field is neither
     * reset here nor listed there.
     */
    RESET_FOR_SESSION_END(state) {
      const stopLiveWork = (holder) => {
        if (!holder) return;
        if (holder.streamAbortController) {
          try { holder.streamAbortController.abort(); } catch (e) { /* already aborted */ }
          holder.streamAbortController = null;
        }
        if (holder.streamReader) {
          try { holder.streamReader.cancel(); } catch (e) { /* already cancelled */ }
          holder.streamReader = null;
        }
        if (holder.autosaveDebounceTimer) {
          clearTimeout(holder.autosaveDebounceTimer);
          holder.autosaveDebounceTimer = null;
        }
      };
      stopLiveWork(state);
      for (const conv of Object.values(state.conversations || {})) stopLiveWork(conv);

      if (state.mainChatWindow) {
        state.mainChatWindow.messages.clear();
        state.mainChatWindow.threads.clear();
      }

      Object.assign(state, {
        activeStreamId: null,
        activeStream: null,
        streamReader: null,
        streamAbortController: null,
        isStreaming: false,
        isRemoteStreaming: false,
        pendingSteer: '',
        messageCount: 0,
        messages: [],
        currentConversationId: null,
        activeAsyncTools: new Map(),
        imageCache: new Map(),
        dataCache: new Map(),
        savedOutputId: null,
        savedOutputTitle: null,
        lastSaveTimestamp: null,
        isSaving: false,
        saveStatus: null,
        autosaveDebounceTimer: null,
        currentAgentId: null,
        currentAgentName: null,
        currentAgentAvatar: null,
        agentConversations: {},
        conversations: {},
        activeConversationId: null,
        savedMainConversationId: null,
        activeSkillByConv: {},
        activeGoalByConv: {},
        aiByConv: {},
        routingModeByConv: {},
        goalCreateMode: false,
      });
    },

    /**
     * Prepare state for a new chat without aborting background streams.
     * Used by "New Chat" so existing conversations keep streaming.
     */
    PREPARE_NEW_CHAT(state) {
      // Clear global mirror state (will be overwritten by syncMirror on SET_ACTIVE_CONVERSATION)
      state.activeStreamId = null;

      // Clear ChatWindow maps for the new chat UI
      if (state.mainChatWindow) {
        state.mainChatWindow.messages.clear();
        state.mainChatWindow.threads.clear();
      }
    },
    ADD_IMAGE_TO_CACHE(state, { imageId, imageData, toolCallId, messageId, index }) {
      // LRU eviction - remove oldest entries if cache is full
      if (state.imageCache.size >= MAX_IMAGE_CACHE) {
        const oldestKey = state.imageCache.keys().next().value;
        state.imageCache.delete(oldestKey);
      }
      state.imageCache.set(imageId, {
        data: imageData,
        toolCallId: toolCallId,
        messageId: messageId,
        index: index,
      });
    },
    ADD_DATA_TO_CACHE(state, { dataId, fullContent, toolCallId, messageId, size, path }) {
      // LRU eviction - remove oldest entries if cache is full
      if (state.dataCache.size >= MAX_DATA_CACHE) {
        const oldestKey = state.dataCache.keys().next().value;
        state.dataCache.delete(oldestKey);
      }
      state.dataCache.set(dataId, {
        content: fullContent,
        toolCallId: toolCallId,
        messageId: messageId,
        size: size,
        path: path,
      });
    },
    RECEIVE_MESSAGE(state, { id, sender, content, timestamp }) {
      const message = new Message(id, sender, content, timestamp);
      state.mainChatWindow.receiveMessage(message);
    },
    CREATE_THREAD(state, messageId) {
      state.mainChatWindow.createThread(messageId);
    },
    ADD_MESSAGE_TO_THREAD(state, { threadId, id, sender, content, timestamp }) {
      const message = new Message(id, sender, content, timestamp);
      state.mainChatWindow.threads.get(threadId)?.addMessage(message);
    },
    INCREMENT_MESSAGE_COUNT(state) {
      state.messageCount += 1;
    },
    SET_SAVED_OUTPUT_ID(state, id) {
      state.savedOutputId = id;
    },
    SET_LAST_SAVE_TIMESTAMP(state, timestamp) {
      state.lastSaveTimestamp = timestamp;
    },
    SET_IS_SAVING(state, value) {
      state.isSaving = value;
    },
    SET_SAVE_STATUS(state, status) {
      state.saveStatus = status;
    },
    SET_AUTOSAVE_ENABLED(state, value) {
      state.autosaveEnabled = value;
    },
    SET_AUTOSAVE_DEBOUNCE_TIMER(state, timer) {
      state.autosaveDebounceTimer = timer;
    },
    CLEAR_AUTOSAVE_STATE(state) {
      state.savedOutputId = null;
      state.savedOutputTitle = null;
      state.lastSaveTimestamp = null;
      state.isSaving = false;
      state.saveStatus = null;
      if (state.autosaveDebounceTimer) {
        clearTimeout(state.autosaveDebounceTimer);
        state.autosaveDebounceTimer = null;
      }
    },
    // Agent chat mutations
    SET_CURRENT_AGENT(state, { agentId, agentName, agentAvatar }) {
      state.currentAgentId = agentId;
      state.currentAgentName = agentName || null;
      state.currentAgentAvatar = agentAvatar || null;
    },
    CLEAR_CURRENT_AGENT(state) {
      state.currentAgentId = null;
      state.currentAgentName = null;
      state.currentAgentAvatar = null;
    },
    SAVE_AGENT_CONVERSATION(state, { agentId }) {
      if (!agentId) return;

      // Read the AGENT'S OWN slot, never the flat mirror. The mirror follows
      // activeConversationId, so whenever that had drifted this cached some
      // OTHER conversation's messages under this agent's key — and handed them
      // back on the next switch, as that agent's history.
      const convId = findAgentConversationId(state.conversations, agentId);
      const conv = convId ? state.conversations[convId] : null;
      if (!conv || conv.messages.length === 0) return;

      // LRU eviction - remove oldest agent conversation if cache is full
      const conversationKeys = Object.keys(state.agentConversations);
      if (conversationKeys.length >= MAX_AGENT_CONVERSATIONS) {
        // Remove the oldest (first) conversation
        delete state.agentConversations[conversationKeys[0]];
      }
      state.agentConversations[agentId] = {
        messages: [...conv.messages],
        conversationId: conv.conversationId,
        savedOutputId: conv.savedOutputId,
        imageCache: new Map(conv.imageCache),
        dataCache: new Map(conv.dataCache),
      };
    },
    LOAD_AGENT_CONVERSATION(state, { agentId }) {
      // Load conversation from agent cache
      const cached = state.agentConversations[agentId];
      if (cached) {
        state.messages = [...cached.messages];
        state.currentConversationId = cached.conversationId;
        state.savedOutputId = cached.savedOutputId;
        if (cached.imageCache) {
          state.imageCache = new Map(cached.imageCache);
        }
        if (cached.dataCache) {
          state.dataCache = new Map(cached.dataCache);
        }
      } else {
        // No cached conversation - start fresh
        state.messages = [];
        state.currentConversationId = null;
        state.savedOutputId = null;
        state.imageCache.clear();
        state.dataCache.clear();
      }
    },
    CLEAR_AGENT_CONVERSATION(state, { agentId }) {
      if (agentId && state.agentConversations[agentId]) {
        delete state.agentConversations[agentId];
      }
    },

    // ============================================
    // SCOPED MUTATIONS (per-conversation)
    // ============================================

    ENSURE_CONVERSATION(state, conversationId) {
      if (!state.conversations[conversationId]) {
        // Evict oldest non-active, non-streaming conversation if at capacity
        const keys = Object.keys(state.conversations);
        if (keys.length >= MAX_CONVERSATIONS) {
          const evictable = keys
            // A conversation awaiting a replay is as live as a streaming one:
            // evicting it aborts the reattach and drops the turn on the floor.
            .filter(id => id !== state.activeConversationId
              && !state.conversations[id].isStreaming
              && !state.conversations[id].isReattaching)
            .sort((a, b) => {
              const aLast = state.conversations[a].messages.at(-1)?.timestamp || 0;
              const bLast = state.conversations[b].messages.at(-1)?.timestamp || 0;
              return aLast - bLast;
            });
          if (evictable.length > 0) {
            const victim = state.conversations[evictable[0]];
            if (victim.autosaveDebounceTimer) clearTimeout(victim.autosaveDebounceTimer);
            if (victim.streamAbortController) victim.streamAbortController.abort();
            delete state.conversations[evictable[0]];
          }
        }
        // Use spread to ensure Vue reactivity tracks the new key
        state.conversations = { ...state.conversations, [conversationId]: createConversationState(conversationId) };
      }
    },

    SET_ACTIVE_CONVERSATION(state, conversationId) {
      state.activeConversationId = conversationId;
      const conv = state.conversations[conversationId];
      if (conv) {
        syncMirror(state, conv);
      }
    },

    MIGRATE_CONVERSATION_ID(state, { oldId, newId }) {
      const conv = state.conversations[oldId];
      if (!conv) return;
      conv.conversationId = newId;
      // Replace the whole object so Vue picks up the key change
      const updated = { ...state.conversations, [newId]: conv };
      delete updated[oldId];
      state.conversations = updated;
      if (state.activeConversationId === oldId) {
        state.activeConversationId = newId;
        state.currentConversationId = newId;
      }
    },

    /**
     * Claim a conversation for an in-flight reattach.
     *
     * Kept separate from SCOPED_SET_STREAMING because it means something
     * different to the UI: the spinner tracks "the server is sending", while
     * this tracks "we have committed to a replay, so nothing else may write
     * here". Conflating them would either flash a spinner on every idle boot or
     * reopen the double-apply window.
     */
    SCOPED_SET_REATTACHING(state, { conversationId, value }) {
      const conv = state.conversations[conversationId];
      if (conv) conv.isReattaching = value;
    },

    /** A run this conversation's stream just announced. Upserts by id. */
    SCOPED_RUN_STARTED(state, { conversationId, executionId, agentName, startedAt }) {
      const conv = state.conversations[conversationId];
      if (!conv || !executionId) return;
      const runs = Array.isArray(conv.liveRuns) ? conv.liveRuns : [];
      const idx = runs.findIndex((r) => r.executionId === executionId);
      const run = {
        executionId,
        agentName: agentName || (idx >= 0 ? runs[idx].agentName : null) || null,
        status: 'running',
        startedAt: idx >= 0 ? runs[idx].startedAt : (startedAt || Date.now()),
        endedAt: null,
      };
      const next = idx >= 0 ? runs.map((r, i) => (i === idx ? run : r)) : [...runs, run];
      conv.liveRuns = next.length > LIVE_RUNS_KEPT ? next.slice(next.length - LIVE_RUNS_KEPT) : next;
    },

    /** The stream reported the run's end, with the status the server wrote. */
    SCOPED_RUN_ENDED(state, { conversationId, executionId, status, endedAt }) {
      const conv = state.conversations[conversationId];
      if (!conv || !executionId || !Array.isArray(conv.liveRuns)) return;
      conv.liveRuns = conv.liveRuns.map((r) =>
        r.executionId === executionId ? { ...r, status: status || 'completed', endedAt: endedAt || Date.now() } : r,
      );
    },

    SCOPED_SET_WORK_STATE(state, { conversationId, event }) {
      const conversation = state.conversations[conversationId];
      if (conversation) conversation.workState = reduceConversationWork(conversation.workState || null, event);
    },

    SCOPED_SET_STREAMING(state, { conversationId, value }) {
      const conv = state.conversations[conversationId];
      if (conv) {
        conv.isStreaming = value;
        if (state.activeConversationId === conversationId) {
          state.isStreaming = value;
        }
        // Same reasoning as the tool-call settlement below: once the stream
        // is over no `agent_execution_completed` can arrive, so a run still
        // marked running here would be shown as "working" forever. The
        // server's own finally block has already closed the row.
        if (!value && Array.isArray(conv.liveRuns) && conv.liveRuns.some((r) => r.status === 'running')) {
          const now = Date.now();
          conv.liveRuns = conv.liveRuns.map((r) => (r.status === 'running' ? { ...r, status: 'completed', endedAt: now } : r));
        }
        // Stream ended (completion, Stop, or a dropped socket): no result can
        // arrive any more, so every open tool call is settled as interrupted
        // NOW, before the completion autosave writes the message. Without
        // this the absence of a result rendered as a spinner forever — on
        // one real conversation 709 of 1,087 calls. See toolCallSettlement.js.
        if (!value) {
          for (let i = conv.messages.length - 1; i >= 0; i--) {
            const m = conv.messages[i];
            if (m?.role !== 'assistant' || !Array.isArray(m.toolCalls) || !m.toolCalls.length) continue;
            const { toolCalls, changed } = settleOpenToolCalls(m.toolCalls);
            if (changed) conv.messages.splice(i, 1, { ...m, toolCalls });
            break; // only the most recent assistant message can be live
          }
        }
        // Unread is no longer marked here: the stream's completion autosave
        // bumps updated_at server-side, and the sidebar derives unread from
        // updated_at > last_read_at. No event bookkeeping needed.
      }
    },

    SCOPED_SET_REMOTE_STREAMING(state, { conversationId, value }) {
      const conv = state.conversations[conversationId];
      if (conv) {
        conv.isRemoteStreaming = value;
        if (state.activeConversationId === conversationId) {
          state.isRemoteStreaming = value;
        }
      }
    },

    SCOPED_APPLY_STEER(state, { conversationId, event }) {
      const conversation = state.conversations[conversationId];
      if (conversation) applySteerToTranscript(conversation.messages, event);
    },

    SCOPED_ADD_MESSAGE(state, { conversationId, message }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      if (message && message.role && message.content !== undefined) {
        /**
         * AN ID THIS SLOT ALREADY HOLDS IS A REPEAT, NOT A MESSAGE.
         *
         * Three deliverers can hand this mutation the same assistant message
         * — the live SSE stream, a reattach replay, and the socket mirror —
         * and all three carry the same assistantMessageId. Identity stamping
         * keeps them apart at the door, but any path that arrives unlabelled
         * used to mint a second, empty copy of a message that was already
         * streaming (observed live: same id twice in one saved transcript,
         * one garbled by both writers, one blank). A fresh message always
         * carries a fresh id, so refusing a repeat cannot lose real content.
         * Messages with no id at all are never treated as repeats.
         */
        if (message.id && conv.messages.some((m) => m.id === message.id)) return;
        conv.messages.push(message);
        if (message.role === 'assistant' && conv.replaySteers) {
          restoreReplaySteers(conv.messages, conv.replaySteers, message.id);
        }
        // Unread is no longer marked here — the autosave that follows an
        // assistant message bumps updated_at, and unread derives from that.
      }
      // Mirror is by reference, so no extra sync needed for messages array
    },

    /**
     * Drop everything from the first locally-held message that the server is
     * about to replay on reattach. Everything after that point belongs to the
     * same turn, so the replay rebuilds it exactly rather than duplicating it.
     */
    SCOPED_TRUNCATE_FROM_REPLAYED_IDS(state, { conversationId, ids, preserveSteers = false }) {
      const conv = state.conversations[conversationId];
      if (!conv || !Array.isArray(ids) || ids.length === 0) return;
      const replayed = new Set(ids);
      const firstIdx = conv.messages.findIndex((m) => replayed.has(m.id));
      if (firstIdx === -1) return;
      conv.replaySteers = preserveSteers ? captureReplaySteers(repairLegacySteerReplayBlocks(conv.messages), firstIdx) : null;
      conv.messages.splice(firstIdx, conv.messages.length - firstIdx);
    },

    SCOPED_SET_MESSAGES(state, { conversationId, messages }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      const filtered = repairLegacySteerReplayBlocks(messages.filter(msg => msg && msg.role && msg.content !== undefined));
      // Conversations saved before tool calls were settled on abort carry open
      // calls that will never resolve. Heal them on every load; the live
      // streaming message (if this load races one) is left alone.
      const liveMessageId = conv.isStreaming ? (filtered[filtered.length - 1]?.id ?? null) : null;
      conv.messages = healStaleToolCalls(filtered, { liveMessageId }).messages;
      if (state.activeConversationId === conversationId) {
        state.messages = conv.messages;
      }
    },

    /**
     * Remove all messages from a given message ID onward (inclusive).
     * Used for "edit and resend" — truncates conversation back to that point.
     */
    SCOPED_TRUNCATE_FROM(state, { conversationId, messageId }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      const idx = conv.messages.findIndex(m => m.id === messageId);
      if (idx !== -1) {
        conv.messages.splice(idx);
      }
      if (state.activeConversationId === conversationId) {
        state.messages = conv.messages;
      }
    },

    SCOPED_APPEND_MESSAGE_CONTENT(state, { conversationId, messageId, delta }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      const message = conv.messages.find(m => m.id === messageId);
      if (message) {
        message.content = (message.content || '') + delta;
        // Track content parts for interleaved rendering
        if (!message.contentParts) message.contentParts = [];
        const lastPart = message.contentParts[message.contentParts.length - 1];
        if (lastPart && lastPart.type === 'text') {
          lastPart.text += delta;
        } else {
          message.contentParts.push({ type: 'text', text: delta });
        }
      }
    },

    SCOPED_APPEND_MESSAGE_REASONING(state, { conversationId, messageId, delta }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      const message = conv.messages.find(m => m.id === messageId);
      if (message) {
        message.reasoning = (message.reasoning || '') + delta;
        message.reasoning_content = (message.reasoning_content || '') + delta;
      }
    },

    // Upsert by id. The same call arrives twice: `tool_pending` the moment the
    // model names the tool (no arguments yet), then `tool_start` once the
    // arguments have finished streaming. The first draws the card; the second
    // must fill that card in, never draw another. Only fields the update
    // actually carries are merged, so a later event with `args: undefined`
    // cannot erase arguments an earlier one delivered.
    SCOPED_ADD_TOOL_CALL(state, { conversationId, messageId, toolCall }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      const message = conv.messages.find(m => m.id === messageId);
      if (!message) return;
      if (!message.toolCalls) message.toolCalls = [];
      const idx = message.toolCalls.findIndex(tc => tc.id === toolCall.id);
      if (idx === -1) {
        message.toolCalls.push(toolCall);
        // Track content parts for interleaved rendering
        if (!message.contentParts) message.contentParts = [];
        message.contentParts.push({ type: 'tool_call', toolCallId: toolCall.id });
        return;
      }
      const merged = { ...message.toolCalls[idx] };
      for (const [key, value] of Object.entries(toolCall)) {
        if (value !== undefined) merged[key] = value;
      }
      // Replace rather than mutate: MessageItem recomputes its render
      // signature from these fields and memoises on object identity.
      message.toolCalls.splice(idx, 1, merged);
    },

    SCOPED_UPDATE_TOOL_CALL_RESULT(state, { conversationId, messageId, toolCallId, result, error, status }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      let message = messageId ? conv.messages.find(m => m.id === messageId) : null;
      if (!message) {
        for (const msg of conv.messages) {
          if (msg.toolCalls && msg.toolCalls.some(tc => tc.id === toolCallId)) {
            message = msg;
            break;
          }
        }
      }
      if (message && message.toolCalls) {
        const idx = message.toolCalls.findIndex(tc => tc.id === toolCallId);
        if (idx !== -1) {
          const updated = { ...message.toolCalls[idx], result, error, ...(status && { status }) };
          message.toolCalls.splice(idx, 1, updated);
        }
      }
    },

    SCOPED_REMOVE_MESSAGE(state, { conversationId, messageId }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      const idx = conv.messages.findIndex(m => m.id === messageId);
      if (idx !== -1) conv.messages.splice(idx, 1);
    },

    /** Insert a message at an index (the compaction fold marker). */
    SCOPED_INSERT_MESSAGE_AT(state, { conversationId, index, message }) {
      const conv = state.conversations[conversationId];
      if (!conv || !message) return;
      const at = Math.max(0, Math.min(conv.messages.length, Number(index) || 0));
      conv.messages.splice(at, 0, message);
      if (state.activeConversationId === conversationId) state.messages = conv.messages;
    },

    /** Replace a message's text in place (editing a compaction summary). */
    SCOPED_SET_MESSAGE_CONTENT(state, { conversationId, messageId, content }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      const message = conv.messages.find((m) => m.id === messageId);
      if (message) message.content = typeof content === 'string' ? content : '';
    },

    /**
     * Silently replace the closing text of the latest assistant reply
     * (assistantReplyEdit.js). Re-checks editability here so no caller can
     * edit a reply that has since stopped being the latest.
     */
    SCOPED_EDIT_LAST_REPLY(state, { conversationId, messageId, content }) {
      const conv = state.conversations[conversationId];
      if (!conv || editableReplyId(conv.messages) !== messageId) return;
      const message = conv.messages.find((m) => m.id === messageId);
      applyReplyEdit(message, content);
    },

    SCOPED_SET_COMPACTING(state, { conversationId, value, error = null }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      conv.isCompacting = !!value;
      conv.compactionError = error;
    },

    SCOPED_SET_ABORT_CONTROLLER(state, { conversationId, controller }) {
      const conv = state.conversations[conversationId];
      if (conv) {
        conv.streamAbortController = controller;
        if (state.activeConversationId === conversationId) {
          state.streamAbortController = controller;
        }
      }
    },

    SCOPED_SET_STREAM_READER(state, { conversationId, reader }) {
      const conv = state.conversations[conversationId];
      if (conv) {
        conv.streamReader = reader;
        if (state.activeConversationId === conversationId) {
          state.streamReader = reader;
        }
      }
    },

    SCOPED_ADD_IMAGE_TO_CACHE(state, { conversationId, imageId, imageData, toolCallId, messageId, index }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      if (conv.imageCache.size >= MAX_IMAGE_CACHE) {
        const oldestKey = conv.imageCache.keys().next().value;
        conv.imageCache.delete(oldestKey);
      }
      conv.imageCache.set(imageId, { data: imageData, toolCallId, messageId, index });
    },

    SCOPED_ADD_DATA_TO_CACHE(state, { conversationId, dataId, fullContent, toolCallId, messageId, size, path }) {
      const conv = state.conversations[conversationId];
      if (!conv) return;
      if (conv.dataCache.size >= MAX_DATA_CACHE) {
        const oldestKey = conv.dataCache.keys().next().value;
        conv.dataCache.delete(oldestKey);
      }
      conv.dataCache.set(dataId, { content: fullContent, toolCallId, messageId, size, path });
    },

    SCOPED_ADD_ACTIVE_ASYNC_TOOL(state, { conversationId, executionId, toolName, messageId, toolCallId }) {
      const conv = state.conversations[conversationId];
      if (conv) {
        conv.activeAsyncTools.set(executionId, { toolName, messageId, toolCallId });
        conv.activeAsyncTools = new Map(conv.activeAsyncTools);
        if (state.activeConversationId === conversationId) {
          state.activeAsyncTools = conv.activeAsyncTools;
        }
      }
    },

    SCOPED_REMOVE_ACTIVE_ASYNC_TOOL(state, { conversationId, executionId }) {
      const conv = state.conversations[conversationId];
      if (conv) {
        conv.activeAsyncTools.delete(executionId);
        conv.activeAsyncTools = new Map(conv.activeAsyncTools);
        if (state.activeConversationId === conversationId) {
          state.activeAsyncTools = conv.activeAsyncTools;
        }
      }
    },

    SCOPED_SET_SAVED_OUTPUT_ID(state, { conversationId, id }) {
      const conv = state.conversations[conversationId];
      if (conv) {
        conv.savedOutputId = id;
        if (state.activeConversationId === conversationId) state.savedOutputId = id;
      }
    },

    SCOPED_SET_SAVED_CONTENT_HASH(state, { conversationId, contentHash }) {
      const conv = state.conversations[conversationId];
      if (conv) conv.savedContentHash = contentHash || null;
    },

    SCOPED_SET_SAVED_OUTPUT_TITLE(state, { conversationId, title }) {
      const conv = state.conversations[conversationId];
      if (conv) {
        conv.savedOutputTitle = title;
        if (state.activeConversationId === conversationId) state.savedOutputTitle = title;
      }
    },

    SCOPED_SET_IS_SAVING(state, { conversationId, value }) {
      const conv = state.conversations[conversationId];
      if (conv) {
        conv.isSaving = value;
        if (state.activeConversationId === conversationId) state.isSaving = value;
      }
    },

    SCOPED_SET_SAVE_STATUS(state, { conversationId, status }) {
      const conv = state.conversations[conversationId];
      if (conv) {
        conv.saveStatus = status;
        if (state.activeConversationId === conversationId) state.saveStatus = status;
      }
    },

    SCOPED_SET_AUTOSAVE_TIMER(state, { conversationId, timer }) {
      const conv = state.conversations[conversationId];
      if (conv) {
        conv.autosaveDebounceTimer = timer;
        if (state.activeConversationId === conversationId) state.autosaveDebounceTimer = timer;
      }
    },

    SCOPED_SET_AGENT(state, { conversationId, agentId, agentName, agentAvatar }) {
      const conv = state.conversations[conversationId];
      if (conv) {
        conv.agentId = agentId;
        conv.agentName = agentName || null;
        conv.agentAvatar = agentAvatar || null;
        if (state.activeConversationId === conversationId) {
          state.currentAgentId = agentId;
          state.currentAgentName = agentName || null;
          state.currentAgentAvatar = agentAvatar || null;
        }
      }
    },

    // ============================================
    // SKILL/GOAL CONTEXT (per-conversation)
    // ============================================

    SET_ACTIVE_SKILL(state, { conversationId, skill }) {
      if (!conversationId) return;
      // Reassign object so Vue tracks the key change
      if (skill) {
        state.activeSkillByConv = { ...state.activeSkillByConv, [conversationId]: skill };
      } else {
        const next = { ...state.activeSkillByConv };
        delete next[conversationId];
        state.activeSkillByConv = next;
      }
    },

    SET_ACTIVE_GOAL(state, { conversationId, goal }) {
      if (!conversationId) return;
      if (goal) {
        state.activeGoalByConv = { ...state.activeGoalByConv, [conversationId]: goal };
      } else {
        const next = { ...state.activeGoalByConv };
        delete next[conversationId];
        state.activeGoalByConv = next;
      }
    },

    SET_GOAL_CREATE_MODE(state, value) {
      state.goalCreateMode = !!value;
    },

    /**
     * Set/clear a conversation's AI override. The override is atomic — a
     * provider without a model (or vice versa) is meaningless at send time,
     * so anything less than both fields clears the entry.
     */
    /**
     * Set/clear a conversation's routing mode.
     *
     * Clearing (null) is distinct from 'default': it removes the row so the
     * conversation goes back to having no opinion at all.
     */
    SET_CONV_ROUTING_MODE(state, { conversationId, mode }) {
      if (!conversationId) return;
      const next = { ...state.routingModeByConv };
      if (mode === 'pinned' || mode === 'default' || mode === 'dynamic') {
        next[conversationId] = mode;
      } else {
        delete next[conversationId];
      }
      state.routingModeByConv = next;
    },

    SET_CONV_AI(state, { conversationId, ai }) {
      if (!conversationId) return;
      if (ai && ai.provider && ai.model) {
        state.aiByConv = { ...state.aiByConv, [conversationId]: { provider: ai.provider, model: ai.model } };
      } else {
        const next = { ...state.aiByConv };
        delete next[conversationId];
        state.aiByConv = next;
      }
    },

    /**
     * On MIGRATE_CONVERSATION_ID we also need to move skill/goal bindings to
     * the new id so the chips don't disappear when the temp- id flips to a
     * server-assigned UUID at the start of streaming.
     */
    MIGRATE_CONTEXT_BINDINGS(state, { oldId, newId }) {
      if (!oldId || !newId || oldId === newId) return;
      if (state.activeSkillByConv[oldId]) {
        const skill = state.activeSkillByConv[oldId];
        const next = { ...state.activeSkillByConv };
        delete next[oldId];
        next[newId] = skill;
        state.activeSkillByConv = next;
      }
      if (state.activeGoalByConv[oldId]) {
        const goal = state.activeGoalByConv[oldId];
        const next = { ...state.activeGoalByConv };
        delete next[oldId];
        next[newId] = goal;
        state.activeGoalByConv = next;
      }
      if (state.aiByConv[oldId]) {
        const ai = state.aiByConv[oldId];
        const next = { ...state.aiByConv };
        delete next[oldId];
        next[newId] = ai;
        state.aiByConv = next;
      }
      // The routing mode is keyed by the same identity and has to make the
      // same journey, or a chat set to Dynamic silently reverts the moment the
      // temp id becomes a server UUID.
      if (state.routingModeByConv?.[oldId]) {
        const mode = state.routingModeByConv[oldId];
        const next = { ...state.routingModeByConv };
        delete next[oldId];
        next[newId] = mode;
        state.routingModeByConv = next;
      }
      // The reading position lives in localStorage rather than Vuex, but it is
      // keyed by the same conversation identity, so it has to follow the same
      // rename. Left behind under `temp-*` it is unreachable forever and just
      // occupies an LRU slot that a reachable position could have used.
      renameScrollPosition(oldId, newId);
    },
  },
  getters: {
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
  },
  actions: {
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
      { userInput, files = [], provider, model, reasoningValue = 'default', reasoningEnabled = false, mentionedAgent = null, isFloorDispatch = false, conversationId = null },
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
  },
};

/**
 * Handle stream events scoped to a specific conversation.
 * All mutations target the conversation slot, not global state.
 */
export function handleScopedStreamEvent({ commit, state, dispatch }, eventName, data, conversationId) {
  switch (eventName) {
    case 'work_state_changed':
      commit('SCOPED_SET_WORK_STATE', { conversationId, event: data });
      break;
    case 'conversation_started':
      // Migration already handled in processStream.
      // Save with debounce to avoid blocking the stream and delaying AI responses.
      // The conversation will appear in OutputList after the debounce period.
      if (dispatch) {
        dispatch('autosaveConversation', { debounce: true, conversationId });
      }
      break;
    case 'steering_applied':
      // Backend drained a queued steer at a tool-round seam — clear the
      // chip on the conversation that owns this stream (not necessarily
      // the active one — user may have switched mid-flight).
      commit('SCOPED_CLEAR_PENDING_STEER', { conversationId });
      // Surface the steer text as a real user message in the transcript
      // at the round it landed. Without this, the steer is buried inside
      // the tool-result content (Hermes pattern) and the user never sees
      // what they sent.
      if (data.content) {
        commit('SCOPED_APPLY_STEER', { conversationId, event: data });
      }
      break;
    case 'assistant_message':
      commit('SCOPED_ADD_MESSAGE', { conversationId, message: data });
      break;
    // The server minted this turn's execution row. Remembered on the
    // conversation that owns the stream so "working now" is scoped to the
    // thread by construction, and current without a history fetch.
    case 'agent_execution_started':
      if (data?.executionId) {
        commit('SCOPED_RUN_STARTED', {
          conversationId,
          executionId: data.executionId,
          agentName: data.agentName || null,
          startedAt: Date.now(),
        });
      }
      break;
    case 'agent_execution_completed':
      if (data?.executionId) {
        commit('SCOPED_RUN_ENDED', {
          conversationId,
          executionId: data.executionId,
          status: data.status || 'completed',
          endedAt: Date.now(),
        });
      }
      break;
    case 'content_delta':
      commit('SCOPED_APPEND_MESSAGE_CONTENT', {
        conversationId,
        messageId: data.assistantMessageId,
        delta: data.delta,
      });
      break;
    case 'reasoning_delta':
      commit('SCOPED_APPEND_MESSAGE_REASONING', {
        conversationId,
        messageId: data.assistantMessageId,
        delta: data.delta,
      });
      break;
    case 'tool_pending':
      // The model has named the tool; its arguments are still streaming. For
      // a long write this is the whole file — draw the card NOW so the turn
      // does not look hung until tool_start arrives with the parsed args.
      commit('SCOPED_ADD_TOOL_CALL', {
        conversationId,
        messageId: data.assistantMessageId,
        toolCall: { id: data.toolCall.id, name: data.toolCall.name, status: 'pending' },
      });
      break;
    case 'tool_start':
      commit('SCOPED_ADD_TOOL_CALL', {
        conversationId,
        messageId: data.assistantMessageId,
        toolCall: {
          id: data.toolCall.id,
          name: data.toolCall.name,
          args: data.toolCall.args,
        },
      });
      break;
    case 'tool_end':
      commit('SCOPED_UPDATE_TOOL_CALL_RESULT', {
        conversationId,
        messageId: data.assistantMessageId,
        toolCallId: data.toolCall.id,
        result: data.toolCall.result,
        error: data.toolCall.error,
        // The server's abort settlement carries status 'interrupted'.
        status: data.toolCall.status,
      });
      // Group chat: a successful mention_agent queues the mentioned agent's
      // turn. Dispatched when this stream's 'done' arrives — the floor holder
      // finishes speaking before the next participant starts.
      if (data.toolCall.name === 'mention_agent' && !data.toolCall.error) {
        try {
          const parsed = typeof data.toolCall.result === 'string'
            ? JSON.parse(data.toolCall.result)
            : data.toolCall.result;
          if (parsed && parsed.success && parsed.agentId) {
            commit('SCOPED_QUEUE_FLOOR_PASS', {
              conversationId,
              agent: { id: parsed.agentId, name: parsed.agentName || null, icon: parsed.agentIcon || null, note: parsed.note || null },
            });
          }
        } catch { /* malformed result — no floor pass */ }
      }
      break;
    // Window-scoped side effects a tool asked for (guided tour, app background).
    // The registry in globalFrontendEvents.js is the single definition of which
    // event types are global; every chat surface routes through it so a new one
    // works everywhere the moment it is added there.
    case 'frontend_event':
      dispatchGlobalFrontendEvent(data.eventType, data.eventData, 'chat');
      break;

    case 'image_generated':
      commit('SCOPED_ADD_IMAGE_TO_CACHE', {
        conversationId,
        imageId: data.imageId,
        imageData: data.imageData,
        toolCallId: data.toolCallId,
        messageId: data.assistantMessageId,
        index: data.index,
      });
      break;
    case 'data_content':
      commit('SCOPED_ADD_DATA_TO_CACHE', {
        conversationId,
        dataId: data.dataId,
        fullContent: data.fullContent,
        toolCallId: data.toolCallId,
        messageId: data.assistantMessageId,
        size: data.size,
        path: data.path,
      });
      break;
    case 'final_content':
      console.log('[Stream] final_content received (not replacing accumulated content)', {
        messageId: data.assistantMessageId,
        contentLength: data.content?.length || 0,
      });
      break;
    case 'tools_skipped':
      commit('SCOPED_ADD_MESSAGE', {
        conversationId,
        message: {
          id: `msg-${Date.now()}-tools-skipped`,
          role: 'system',
          content: data.message || `⚠️ ${data.reason}`,
          timestamp: Date.now(),
          metadata: ['Model Limitation'],
        },
      });
      break;
    case 'error':
      commit('SCOPED_ADD_MESSAGE', {
        conversationId,
        message: {
          id: `msg-${Date.now()}-error`,
          role: 'assistant',
          content: `An error occurred: ${data.error}`,
          timestamp: Date.now(),
          metadata: ['Error'],
        },
      });
      break;
    case 'done':
      commit('SCOPED_SET_STREAMING', { conversationId, value: false });
      markRunEnded(conversationId);
      // Managed work owns subsequent segments and steering, not frontend resubmission.
      if (state?.conversations?.[conversationId]?.workState?.active) {
        if (dispatch) dispatch('autosaveConversation', { debounce: true, conversationId });
        break;
      }
      if (dispatch) {
        dispatch('autosaveConversation', { debounce: true, conversationId });
        // A steer the backend never applied is a HUMAN turn that has been
        // waiting for exactly this moment, so it outranks queued floor passes
        // — the same precedence a freshly typed message gets (a new human
        // turn resets the floor queue; see startStreamingConversation).
        // Checked synchronously so the decision cannot depend on when an
        // async dispatch happens to set isStreaming.
        if (state?.conversations?.[conversationId]?.pendingSteer) {
          dispatch('drainPendingSteer', { conversationId });
          break;
        }
        // Group chat: text @Name mentions in the finished reply queue floor
        // passes (synchronous action — completes before the drain below).
        dispatch('queueTextMentionFloorPasses', { conversationId });
        // Drain any floor passes queued during this turn (group chat).
        dispatch('processFloorQueue', { conversationId });
      }
      break;

    // Head frame of a reattach — the restored snapshot may predate the user turn
    // that started this run, so put the question back before replaying the answer.
    case 'run_resumed': {
      // Clear this turn's partial output first so the replay rebuilds rather
      // than duplicates it.
      commit('SCOPED_TRUNCATE_FROM_REPLAYED_IDS', {
        conversationId,
        ids: data?.replayedMessageIds,
        preserveSteers: data?.truncated === true,
      });
      if (!data?.userMessage) break;
      const conv = state?.conversations?.[conversationId];
      const messages = conv?.messages || [];
      // The id the sending client gave the bubble. Rebuilding under it is what
      // stops the stored-transcript reconcile (reconcileTruncatedConversation)
      // from keeping this bubble as "unsaved" and appending it AFTER the
      // answer: the merge is keyed by id, and a minted id never matches.
      const userMessageId = typeof data.userMessageId === 'string' && data.userMessageId
        ? data.userMessageId
        : null;
      // When the server names the bubble, the id alone decides: the same text
      // under another id is an EARLIER turn ("yes" twice), not this one. Only a
      // server that predates the id falls back to comparing text.
      let alreadyPresent = !!userMessageId && messages.some((m) => m.id === userMessageId);
      for (let i = messages.length - 1; !userMessageId && i >= 0; i--) {
        if (messages[i].role === 'user') {
          alreadyPresent = messages[i].content === data.userMessage;
          break;
        }
      }
      if (!alreadyPresent) {
        commit('SCOPED_ADD_MESSAGE', {
          conversationId,
          message: {
            id: userMessageId || `msg-${data.startedAt || Date.now()}-resumed-user`,
            role: 'user',
            content: data.userMessage,
            timestamp: data.startedAt || Date.now(),
          },
        });
      }
      break;
    }

    // Terminator for a reattached stream that ended without a normal 'done'.
    case 'run_ended':
      commit('SCOPED_SET_STREAMING', { conversationId, value: false });
      markRunEnded(conversationId);
      if (dispatch) {
        dispatch('autosaveConversation', { debounce: false, conversationId });
        // A reattached run that ends without a normal 'done' is still the end
        // of the turn the steer was aimed at. Without this the buffer would
        // sit until the user next opened the conversation, which is precisely
        // the replay this fix removes.
        dispatch('drainPendingSteer', { conversationId });
      }
      break;
  }
}
