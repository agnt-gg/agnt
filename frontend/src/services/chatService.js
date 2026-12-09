// chatService.js — single fetch + SSE source for every Annie chat surface.
//
// All six chat surfaces (orchestrator / agent / workflow / tool / widget / artifact)
// hit /orchestrator/<route> with the same SSE event shape. This module centralizes
// endpoint selection, request body construction, token handling, SSE parsing, and
// AbortController wiring so containers can stay focused on UI concerns.

import { API_CONFIG } from '@/tt.config.js';
import { getClientId } from './clientId.js';
import { foldHistorySource } from './conversationCompaction.js';

const ENDPOINTS = {
  orchestrator: '/orchestrator/chat',
  agent: '/orchestrator/agent-chat',
  workflow: '/orchestrator/workflow-chat',
  tool: '/orchestrator/tool-chat',
  widget: '/orchestrator/widget-chat',
  plugin: '/orchestrator/plugin-chat',
  artifact: '/orchestrator/artifact-chat',
};

/**
 * Stream a chat completion against the unified backend.
 *
 * @param {object} opts
 * @param {keyof typeof ENDPOINTS} opts.chatType
 * @param {Array<{role: string, content: string}>} opts.messages
 * @param {string} opts.provider
 * @param {string} opts.model
 * @param {string|null} [opts.conversationId]
 * @param {object} [opts.pageContext]   Page-context IDs (workflowId, agentId, toolId, widgetId, codeId, goalId)
 * @param {object} [opts.pageState]     Per-page state objects (workflowState, agentState, etc.)
 * @param {Set<string>|Array<string>} [opts.enabledTools]
 * @param {string} [opts.reasoningValue]
 * @param {boolean} [opts.reasoningEnabled]
 * @param {File[]} [opts.files]           OS-file attachments. When present, the
 *                                        request switches to multipart/form-data
 *                                        and the backend receives them via
 *                                        `upload.array('files')`.
 * @param {AbortSignal} [opts.signal]
 * @param {(eventName: string, data: any) => void} opts.onEvent
 *
 * @returns {Promise<void>} Resolves when stream ends or rejects on error/abort.
 */
export async function streamChat({
  chatType,
  messages,
  // Id of this turn's user bubble. Never part of the prompt — it lets a client
  // that reattaches after a refresh rebuild that bubble instead of a copy.
  userMessageId,
  // Ask a model even when a remembered reply exists for this message.
  skipLocalAnswer,
  provider,
  model,
  // 'pinned' | 'default' | 'dynamic'. Absent means the caller is expressing no
  // opinion, which the server reads as a pin when a provider/model pair is
  // present — the backward-compatible path for every pre-routing caller.
  routingMode,
  // Turn-only provider: do not write it back as the account default. This was
  // accepted by callers and then dropped on the floor here, so a workspace
  // with its own provider silently rewrote the account-wide default on every
  // send — the exact failure the flag exists to prevent. The legacy chat
  // module has always transmitted it; only this transport lost it.
  persistDefault,
  conversationId = null,
  pageContext = {},
  pageState = {},
  enabledTools,
  reasoningValue,
  reasoningEnabled,
  files,
  signal,
  onEvent,
}) {
  if (typeof onEvent !== 'function') {
    throw new Error('chatService.streamChat: onEvent callback is required');
  }

  const endpoint = ENDPOINTS[chatType];
  if (!endpoint) {
    throw new Error(`chatService.streamChat: unknown chatType "${chatType}"`);
  }

  const token = localStorage.getItem('token');
  const headers = {};
  if (token) headers['Authorization'] = `Bearer ${token}`;
  // Lets the server stamp the run:started announcement with who started it, so
  // this client can ignore its own. See clientId.js for why the conversation id
  // cannot serve that purpose.
  headers['X-AGNT-Client-Id'] = getClientId();

  const bodyFields = {
    messages,
    provider,
    model,
    conversationId,
    ...pageContext,
    ...pageState,
  };
  if (enabledTools !== undefined) {
    bodyFields.enabledTools = Array.isArray(enabledTools) ? enabledTools : [...enabledTools];
  }
  if (reasoningValue !== undefined) bodyFields.reasoningValue = reasoningValue;
  if (reasoningEnabled !== undefined) bodyFields.reasoningEnabled = reasoningEnabled;
  if (routingMode !== undefined) bodyFields.routingMode = routingMode;
  if (persistDefault !== undefined) bodyFields.persistDefault = persistDefault;
  if (userMessageId) bodyFields.userMessageId = userMessageId;
  if (skipLocalAnswer) bodyFields.skipLocalAnswer = true;

  let requestBody;
  const hasFiles = Array.isArray(files) && files.length > 0;
  if (hasFiles) {
    // Multipart: strings pass through raw, everything else is JSON-encoded.
    // The backend's universalChatHandler auto-parses JSON-shaped strings back
    // into objects/arrays before the destructure runs.
    const form = new FormData();
    for (const [k, v] of Object.entries(bodyFields)) {
      if (v === undefined || v === null) continue;
      form.append(k, typeof v === 'string' ? v : JSON.stringify(v));
    }
    for (const file of files) form.append('files', file, file.name);
    requestBody = form;
    // Do NOT set Content-Type — the browser sets the multipart boundary.
  } else {
    headers['Content-Type'] = 'application/json';
    requestBody = JSON.stringify(bodyFields);
  }

  const response = await fetch(`${API_CONFIG.BASE_URL}${endpoint}`, {
    method: 'POST',
    headers,
    signal,
    body: requestBody,
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`chatService.streamChat: ${response.status} ${response.statusText} ${text}`);
  }
  if (!response.body) {
    throw new Error('chatService.streamChat: no response body');
  }

  await consumeSse(response, onEvent, 'streamChat');
}

/**
 * Drain an SSE response body, dispatching each parsed block to `onEvent`.
 *
 * Shared by streamChat (a new turn) and reattachRun (rejoining a turn already in
 * progress). Both consume an identical event shape, so they must share one
 * parser — a second copy would be a place for the two paths to silently diverge.
 */
async function consumeSse(response, onEvent, label) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const dispatch = (parsed, where) => {
    if (!parsed) return;
    try {
      onEvent(parsed.eventName, parsed.data);
    } catch (e) {
      console.error(`chatService.${label}: onEvent threw for ${where}"${parsed.eventName}":`, e);
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });

    let separatorIndex;
    while ((separatorIndex = buffer.indexOf('\n\n')) !== -1) {
      const block = buffer.slice(0, separatorIndex);
      buffer = buffer.slice(separatorIndex + 2);
      dispatch(parseSseBlock(block), '');
    }
  }

  if (buffer.trim()) {
    dispatch(parseSseBlock(buffer), 'trailing ');
  }
}

function authHeaders() {
  const token = localStorage.getItem('token');
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/**
 * Rejoin a turn that is still generating on the server.
 *
 * The server replays everything already emitted for this conversation and then
 * continues streaming live, so the caller can feed the events straight into the
 * same handler it uses for a fresh turn and end up in the correct state — no
 * separate "catch-up" code path, no partial-state reconciliation.
 *
 * @returns {Promise<boolean>} true if a run was found and consumed to its end,
 *                             false if nothing was in flight (HTTP 204).
 */
export async function reattachRun({ conversationId, signal, onEvent }) {
  if (!conversationId) return false;
  if (typeof onEvent !== 'function') {
    throw new Error('chatService.reattachRun: onEvent callback is required');
  }

  const response = await fetch(
    `${API_CONFIG.BASE_URL}/orchestrator/runs/${encodeURIComponent(conversationId)}/stream`,
    { method: 'GET', headers: authHeaders(), signal },
  );

  if (response.status === 204) return false;
  if (!response.ok || !response.body) return false;

  await consumeSse(response, onEvent, 'reattachRun');
  return true;
}

/**
 * Ask the server to stop generating.
 *
 * Aborting the local fetch only hangs up the phone; it no longer stops the work
 * (that is the point of the reattach design). Stopping is now an explicit
 * request, so a deliberate Stop and an accidental refresh can mean different
 * things.
 */
export async function cancelRun(conversationId) {
  if (!conversationId) return false;
  try {
    const response = await fetch(
      `${API_CONFIG.BASE_URL}/orchestrator/runs/${encodeURIComponent(conversationId)}/cancel`,
      { method: 'POST', headers: authHeaders() },
    );
    if (!response.ok) return false;
    const json = await response.json().catch(() => null);
    return !!json?.success;
  } catch (e) {
    // Best-effort: the local stream is torn down regardless, so a failure here
    // must never block the user's Stop click.
    console.warn('chatService.cancelRun: failed to reach server:', e?.message || e);
    return false;
  }
}

/** Cheap probe: is a turn still generating for this conversation? */
export async function fetchRunStatus(conversationId) {
  if (!conversationId) return { active: false, known: false };
  try {
    const response = await fetch(
      `${API_CONFIG.BASE_URL}/orchestrator/runs/${encodeURIComponent(conversationId)}`,
      { headers: authHeaders() },
    );
    if (!response.ok) return { active: false, known: false };
    return await response.json();
  } catch {
    return { active: false, known: false };
  }
}

/**
 * Every run the server currently holds for this user.
 *
 * The counterpart to fetchRunStatus: that one confirms a conversation you can
 * already name, this one tells you which conversations exist to ask about. It
 * is the only way a client can learn about a turn it did not start itself —
 * the localStorage marker that used to be the sole record is per-browser, so
 * a run begun in one browser was invisible to every other client.
 *
 * Returns [] on any failure: resume is an enhancement layered on top of a
 * working chat, and it must never be the reason boot fails.
 *
 * @returns {Promise<Array<{conversationId:string, chatType:string, active:boolean,
 *   ended:boolean, status:string|null, startedAt:number, channelKey:string|null,
 *   title:string|null, outputId:string|null}>>}
 */
export async function fetchActiveRuns() {
  try {
    const response = await fetch(`${API_CONFIG.BASE_URL}/orchestrator/runs`, { headers: authHeaders() });
    if (!response.ok) return [];
    const json = await response.json().catch(() => null);
    return Array.isArray(json?.runs) ? json.runs : [];
  } catch (e) {
    console.warn('chatService.fetchActiveRuns failed:', e?.message || e);
    return [];
  }
}

/**
 * Authoritative server transcript for a conversation (conversation_logs).
 * Used to hydrate workspace chat history across devices.
 * @returns {Promise<{conversationId:string, messages:Array, updatedAt?:string}|null>}
 */
export async function fetchConversation(conversationId) {
  if (!conversationId) return null;
  try {
    const response = await fetch(
      `${API_CONFIG.BASE_URL}/orchestrator/conversations/${encodeURIComponent(conversationId)}`,
      { headers: authHeaders() },
    );
    if (response.status === 404) return null;
    if (!response.ok) {
      console.warn('chatService.fetchConversation:', response.status, response.statusText);
      return null;
    }
    const json = await response.json().catch(() => null);
    if (!json?.success || !json.conversation) return null;
    return json.conversation;
  } catch (e) {
    console.warn('chatService.fetchConversation failed:', e?.message || e);
    return null;
  }
}

/**
 * Mirror an edit of the latest assistant reply into the server transcript
 * (conversation_logs). Without this, cross-device hydration and stream-death
 * recovery would restore the pre-edit words.
 *
 * The server matches on `previousText` rather than a message id — its rows
 * are provider-shaped and carry no UI ids — and refuses (409) when its last
 * row is not that text or a run is active. A refusal never undoes the local
 * edit: the local transcript is what the next turn sends to the model.
 *
 * @returns {Promise<{ ok: boolean, status: number, error?: string }>}
 */
export async function saveReplyEdit(conversationId, { previousText, content }) {
  if (!conversationId) return { ok: false, status: 0, error: 'no-conversation-id' };
  try {
    const response = await fetch(
      `${API_CONFIG.BASE_URL}/orchestrator/conversations/${encodeURIComponent(conversationId)}/last-reply`,
      {
        method: 'PATCH',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ previousText, content }),
      },
    );
    if (response.ok) return { ok: true, status: response.status };
    const json = await response.json().catch(() => null);
    return { ok: false, status: response.status, error: json?.error || response.statusText };
  } catch (e) {
    return { ok: false, status: 0, error: e?.message || String(e) };
  }
}

async function postConversationAction(conversationId, action, body) {
  if (!conversationId) return { ok: false, status: 0, error: 'no-conversation-id' };
  try {
    const response = await fetch(
      `${API_CONFIG.BASE_URL}/orchestrator/conversations/${encodeURIComponent(conversationId)}/${action}`,
      {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    );
    const json = await response.json().catch(() => null);
    if (response.ok) return { ok: true, status: response.status, ...(json || {}) };
    return { ok: false, status: response.status, error: json?.error || response.statusText };
  } catch (e) {
    return { ok: false, status: 0, error: e?.message || String(e) };
  }
}

/**
 * Mirror "delete from this message" into the server transcript
 * (conversation_logs), so a server-run turn cannot re-project what the user
 * deleted. `cut` comes from messageBranching.deleteCut. A refusal never undoes
 * the local delete.
 *
 * @returns {Promise<{ ok: boolean, status: number, error?: string }>}
 */
export function truncateConversation(conversationId, cut) {
  return postConversationAction(conversationId, 'truncate', cut);
}

/**
 * Fork the server's state for a conversation at `cut`
 * (messageBranching.forkCut): provider transcript, prompt state, settings and
 * data refs, under a new conversation id.
 *
 * @returns {Promise<{ ok: boolean, status: number, conversationId?: string, error?: string }>}
 */
export function forkConversation(conversationId, cut) {
  return postConversationAction(conversationId, 'fork', cut);
}

/**
 * Parse a single `event: <name>\ndata: <json>` SSE block.
 * Returns null when the block is empty / malformed.
 */
function parseSseBlock(block) {
  if (!block) return null;
  const lines = block.split('\n');
  let eventName = '';
  const dataLines = [];
  for (const line of lines) {
    if (line.startsWith('event: ')) {
      eventName = line.slice(7).trim();
    } else if (line.startsWith('data: ')) {
      dataLines.push(line.slice(6));
    }
  }
  if (!eventName || dataLines.length === 0) return null;
  const dataRaw = dataLines.join('\n');
  try {
    return { eventName, data: JSON.parse(dataRaw) };
  } catch (e) {
    console.error(`chatService.parseSseBlock: malformed JSON for event "${eventName}":`, e, dataRaw.slice(0, 200));
    return null;
  }
}

/**
 * Convenience helper: assemble the standard chat-history shape (user + assistant only)
 * that every backend chat handler expects.
 */
export function toChatHistory(messages) {
  // A compressed conversation sends its summary in place of the folded
  // history. Same fold as the main chat's buildChatHistory.
  return foldHistorySource(messages || [])
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    .map((m) => ({ role: m.role, content: m.content }));
}

export const CHAT_TYPES = Object.keys(ENDPOINTS);
