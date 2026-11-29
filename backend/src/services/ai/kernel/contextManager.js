import { withOmittedRoundsNote } from '../../../utils/omittedRoundsNote.js';
import {
  CHARS_PER_TOKEN,
  TOKEN_ESTIMATE_SAFETY_FACTOR,
  MESSAGE_OVERHEAD_TOKENS,
  estimateTokens,
  estimateContentTokens,
  estimateToolTokens,
  estimateSerializedTokens,
  getTokenLimit,
  getContextBudget,
  estimateMessagesTokens,
  truncateContent,
} from './tokenBudget.js';
import {
  scrubLoneSurrogates,
  deepScrubLoneSurrogatesInPlace,
  truncateJsonSafely,
  manageToolOutput,
  extractRealPromptTokens,
  updateEstimateCalibration,
  computeResidualDrift,
} from './contextOutputBudget.js';

function truncateMessagePayload(message, maxTokens) {
  const truncateStructuredContent = (content) => {
    if (!content) return content;

    if (typeof content === 'string') {
      return truncateContent(content, maxTokens);
    }

    if (Array.isArray(content)) {
      const blockBudget = Math.max(100, Math.floor(maxTokens / Math.max(1, content.length)));
      return content.map((block) => {
        if (!block || typeof block !== 'object') return block;
        const next = { ...block };

        if (typeof next.text === 'string' && estimateTokens(next.text) > blockBudget) {
          next.text = truncateContent(next.text, blockBudget);
        }
        if (typeof next.content === 'string' && estimateTokens(next.content) > blockBudget) {
          next.content = truncateContent(next.content, blockBudget);
        } else if (next.content && typeof next.content === 'object' && estimateSerializedTokens(next.content) > blockBudget) {
          next.content = truncateContent(JSON.stringify(next.content), blockBudget);
        }
        if (next.functionResponse?.response && estimateSerializedTokens(next.functionResponse.response) > blockBudget) {
          next.functionResponse = {
            ...next.functionResponse,
            response: {
              success: false,
              _truncated: true,
              message: truncateContent(JSON.stringify(next.functionResponse.response), blockBudget),
            },
          };
        }

        return next;
      });
    }

    return truncateContent(JSON.stringify(content), maxTokens);
  };

  const next = { ...message };
  if (next.content && estimateContentTokens(next.content) > maxTokens) {
    next.content = truncateStructuredContent(next.content);
  }
  if (next.parts && estimateContentTokens(next.parts) > maxTokens) {
    next.parts = truncateStructuredContent(next.parts);
  }
  return next;
}

/**
 * Group messages into atomic units that must stay together.
 *
 * An assistant turn that issued tool calls MUST stay paired with the
 * messages carrying its tool results — otherwise summarization can drop one
 * side and the next provider request fails with "tool_use ids were found
 * without tool_result blocks" (Anthropic) or the OpenAI equivalent.
 *
 * Three ledger shapes to recognize:
 *   OpenAI:    `{ role: 'assistant', tool_calls: [...] }` followed by one or
 *     more `{ role: 'tool', ... }` messages.
 *   Gemini:    the same assistant message, followed by
 *     `{ role: 'user', parts: [{ functionResponse: ... }] }`.
 *   Anthropic: `{ role: 'assistant', content: [{ type: 'tool_use', ... }] }`
 *     followed by `{ role: 'user', content: [{ type: 'tool_result', ... }] }`.
 */
function assistantHasToolUseBlock(msg) {
  if (!msg || msg.role !== 'assistant' || !Array.isArray(msg.content)) return false;
  return msg.content.some((b) => b && b.type === 'tool_use');
}

function userHasToolResultBlock(msg) {
  if (!msg || msg.role !== 'user' || !Array.isArray(msg.content)) return false;
  return msg.content.some((b) => b && b.type === 'tool_result');
}

function userHasFunctionResponsePart(msg) {
  if (!msg || msg.role !== 'user' || !Array.isArray(msg.parts)) return false;
  return msg.parts.some((p) => p && p.functionResponse);
}

function groupMessageUnits(messages) {
  const units = [];
  let i = 0;
  while (i < messages.length) {
    const msg = messages[i];
    // OpenAI/Gemini shape: assistant.tool_calls + the messages carrying its
    // results (role:'tool', or a user message of functionResponse parts)
    if (msg.role === 'assistant' && msg.tool_calls && msg.tool_calls.length > 0) {
      const group = [msg];
      let j = i + 1;
      while (j < messages.length && (messages[j].role === 'tool' || userHasFunctionResponsePart(messages[j]))) {
        group.push(messages[j]);
        j++;
      }
      units.push(group);
      i = j;
    // Anthropic shape: assistant with tool_use block(s) + following user message
    // carrying tool_result block(s). All results for one assistant turn are
    // packed into a single user message, but stay defensive and absorb extras.
    } else if (assistantHasToolUseBlock(msg)) {
      const group = [msg];
      let j = i + 1;
      while (j < messages.length && userHasToolResultBlock(messages[j])) {
        group.push(messages[j]);
        j++;
      }
      units.push(group);
      i = j;
    } else {
      units.push([msg]);
      i++;
    }
  }
  return units;
}

/**
 * The message the user typed for this turn: the last plain user message from
 * a human (no tool results; group-chat messages from other speakers excluded).
 * Context management never drops it: without it the model is answering tool
 * output with no request in view.
 */
function findTurnRequest(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== 'user' || userHasToolResultBlock(m) || userHasFunctionResponsePart(m)) continue;
    if (m.speaker && m.speaker.type !== 'human') continue;
    return m;
  }
  return null;
}

/**
 * The units kept by a watermark: every unit from `evicted` on, plus the turn
 * request wherever it falls. The request carries the omitted-rounds note when
 * units after it were dropped.
 */
function unitsKeptBy(units, evicted, requestUnit) {
  if (requestUnit < 0 || requestUnit >= evicted) return units.slice(evicted);
  const request = units[requestUnit];
  const keptRequest = evicted > requestUnit + 1 ? request.map(withOmittedRoundsNote) : request;
  return [keptRequest, ...units.slice(evicted)];
}

/**
 * Last-resort fit around the turn request, for a history still over budget
 * after the watermark cut and per-message truncation: drop the oldest units
 * before the request, then the oldest after it, always keeping the request
 * and the newest unit.
 */
function fitAroundTurnRequest(messages, request, budget) {
  const system = messages.find((m) => m.role === 'system') || null;
  const units = groupMessageUnits(messages.filter((m) => m.role !== 'system'));
  const at = units.findIndex((unit) => unit.includes(request));
  if (at === -1) return messages;
  const before = units.slice(0, at);
  const after = units.slice(at + 1);
  const sizes = new Map(units.map((unit) => [unit, estimateMessagesTokens(unit)]));
  let total = estimateMessagesTokens(messages);
  let droppedBefore = 0;
  let droppedAfter = 0;
  while (total > budget && droppedBefore < before.length) total -= sizes.get(before[droppedBefore++]);
  while (total > budget && droppedAfter < after.length - 1) total -= sizes.get(after[droppedAfter++]);
  if (droppedBefore === 0 && droppedAfter === 0) return messages;
  const keptRequest = droppedAfter > 0 ? withOmittedRoundsNote(request) : request;
  return [system, ...before.slice(droppedBefore).flat(), keptRequest, ...after.slice(droppedAfter).flat()].filter(Boolean);
}

/**
 * Summarize old messages to save tokens.
 * Keeps system message + recent message units (respecting tool call/result pairs).
 * Builds a meaningful summary of discarded messages.
 */
function summarizeMessages(messages, maxSummaryTokens = 500) {
  if (messages.length <= 2) return messages;

  const totalTokens = estimateMessagesTokens(messages);
  if (totalTokens <= maxSummaryTokens) return messages;

  const systemMessage = messages[0]?.role === 'system' ? messages[0] : null;
  const nonSystemMessages = systemMessage ? messages.slice(1) : [...messages];
  const units = groupMessageUnits(nonSystemMessages);

  if (units.length <= 1) return messages;

  // Keep as many recent units as fit, working backwards
  const systemTokens = systemMessage ? estimateMessagesTokens([systemMessage]) : 0;
  const summaryReserve = 200; // tokens for the summary message
  let budget = maxSummaryTokens - systemTokens - summaryReserve;
  const keptUnits = [];
  for (let i = units.length - 1; i >= 0; i--) {
    const unitTokens = estimateMessagesTokens(units[i]);
    if (budget - unitTokens < 0 && keptUnits.length > 0) break;
    keptUnits.unshift(units[i]);
    budget -= unitTokens;
  }

  const discardedUnits = units.slice(0, units.length - keptUnits.length);
  if (discardedUnits.length === 0) return messages;

  // Build meaningful summary from discarded messages
  const toolNames = new Set();
  let userTopics = [];
  for (const unit of discardedUnits) {
    for (const msg of unit) {
      if (msg.role === 'assistant' && msg.tool_calls) {
        msg.tool_calls.forEach((tc) => {
          const name = tc.function?.name || tc.name;
          if (name) toolNames.add(name);
        });
      }
      // Only HUMAN turns feed "User topics" — in group chat, foreign speakers
      // (agents/orchestrator) render as role:'user' with a speaker tag, and
      // labelling their chatter as the user's topics misstates the record.
      if (msg.role === 'user' && msg.content && (!msg.speaker || msg.speaker.type === 'human')) {
        // user content may be a string (OpenAI/Gemini) or an array of blocks
        // (Anthropic tool_result / multimodal). Calling .substring on an array
        // throws — extract a text-ish preview safely instead.
        let preview = '';
        if (typeof msg.content === 'string') {
          preview = msg.content;
        } else if (Array.isArray(msg.content)) {
          for (const block of msg.content) {
            if (!block) continue;
            if (typeof block === 'string') { preview = block; break; }
            if (typeof block.text === 'string') { preview = block.text; break; }
            if (typeof block.content === 'string') { preview = block.content; break; }
          }
          if (!preview) preview = `[${msg.content[0]?.type || 'structured'} content]`;
        }
        if (preview) userTopics.push(preview.substring(0, 80));
      }
    }
  }
  const toolList = toolNames.size > 0 ? ` Tools used: ${[...toolNames].join(', ')}.` : '';
  const topicList = userTopics.length > 0
    ? ` User topics: ${userTopics.map((t) => `"${t}"`).join('; ')}.`
    : '';
  const summaryContent = `[Previous conversation: ${discardedUnits.length} message groups were summarized to fit context.${toolList}${topicList} The conversation continues below with recent context.]`;

  // Use a user-role summary so provider adapters that extract a single system
  // prompt do not silently drop the compressed conversation context.
  const summaryMessage = { role: 'user', content: summaryContent };
  const recentMessages = keptUnits.flat();

  return [systemMessage, summaryMessage, ...recentMessages].filter(Boolean);
}

/**
 * Manage context size to fit within token limits
 */
function manageContext(messages, model, tools = [], provider = null, options = {}) {
  const { contextWindow, outputBuffer, availableTokens: tokenLimit } = getContextBudget(model, provider, options);

  // Ground-truth calibration. The chars-ratio estimator structurally
  // undercounts dense content (unicode-heavy transcripts, escaped code,
  // in-flight tool rounds) and the provider's tokenizer counts harsher than
  // o200k — measured 1.6x on a live conversation that sailed past the 94%
  // margin into a provider 400. The orchestrator derives this ratio from the
  // REAL prompt sizes the provider reports every round (see
  // updateEstimateCalibration); dividing the budget by it moves the
  // compression trigger to where the PROVIDER's count hits the wall.
  // Clamped >= 1: a generous estimator is safe, only tighten when it lies low.
  const measuredCalibration = Math.max(1, Number.isFinite(options.calibration) ? options.calibration : 1);
  const calibration = options.contextWindow ? measuredCalibration : Math.min(3, measuredCalibration);
  const calibratedLimit = Math.floor(tokenLimit / calibration);

  // Estimate tokens for tools using the dense-JSON ratio (see
  // CHARS_PER_TOKEN_JSON_SCHEMA) rather than the prose ratio.
  const toolTokens = estimateToolTokens(tools);

  // Calculate available tokens with safety check to prevent negative values.
  //
  // The floor is PROPORTIONAL, not a flat 1,000. A flat floor meant that any
  // caller whose tool surface exceeded the window (e.g. 295 schemas against a
  // 128k model) collapsed the conversation budget to ~1k tokens, which forces
  // Strategy 4 and destroys the chat. Reserving a fraction of the model's own
  // input budget instead keeps a usable conversation even when the caller has
  // not pre-capped its tools — this is the defence-in-depth backstop for paths
  // that call manageContext() directly (LlmExecutionService et al).
  const MIN_AVAILABLE_TOKENS = 1000;
  const CONVERSATION_FLOOR_FRACTION = 0.2;
  const conversationFloor = Math.max(
    MIN_AVAILABLE_TOKENS,
    Math.floor(calibratedLimit * CONVERSATION_FLOOR_FRACTION),
  );
  let availableTokens = calibratedLimit - toolTokens;
  if (availableTokens < conversationFloor) {
    console.warn(
      `[Context Manager] Tool surface (${toolTokens} tokens) leaves only ${availableTokens} ` +
      `of ${tokenLimit} for conversation; raising to the ${conversationFloor}-token floor. ` +
      `Cap the tool surface for this model to avoid provider-side overflow.`
    );
    availableTokens = conversationFloor;
  }

  let managedMessages = [...messages];
  let currentTokens = estimateMessagesTokens(managedMessages);

  console.log(`Context management: ${currentTokens} tokens, limit: ${availableTokens}, model: ${model}`);

  // ---- Chunked eviction with a persistent watermark (cache-stable) --------
  //
  // The old behaviour evicted the MINIMUM number of message units needed to
  // fit, recomputed fresh every turn against the caller's full history. Once
  // a conversation crossed the limit, the window slid forward one turn's
  // worth of messages on EVERY request — so the prompt prefix changed every
  // turn and the provider's prompt cache never hit again (measured: prefix
  // rewrites == compressed turns, exactly; 27 rewrites over 40 group-chat
  // turns). Anthropic bills cache writes at 1.25x, so that was a standing
  // money leak, not just latency.
  //
  // Fix: when we must evict, cut down to a LOW-WATER mark (~70% of budget)
  // and PERSIST the cut as a unit-count watermark the caller replays on
  // every subsequent turn (options.evictedUnits, stored per conversation by
  // OrchestratorService). Between cuts the prefix is byte-stable — the same
  // 40-turn sim drops to 6 rewrites (78% fewer full-price cache writes).
  //
  // The watermark counts UNITS (groupMessageUnits keeps assistant+tool pairs
  // atomic) from the FRONT of the non-system history. Unit grouping is
  // structural (roles + tool_calls, never content), and the conversation is
  // append-only, so the first N units are the same N units on every turn.
  //
  // Release rule. The budget is an estimate: it is divided by a calibration
  // re-measured from every reply, so near the limit "the full history fits"
  // can be true on one request and false on the next. Releasing on that alone
  // lets the cut come and go, and each round trip re-writes the provider's
  // cached prefix. So the watermark is released in two cases only:
  //   - the full history fits under the LOW-WATER mark, the size a cut itself
  //     leaves. The budget must grow by 1 / LOW_WATER_FRACTION (a model
  //     switch) or the history shrink that far, so this cannot alternate
  //     with a cut;
  //   - the watermark leaves less than STALE_VIEW_FRACTION of what a cut
  //     keeps. The count no longer describes this history: it was recorded
  //     against one that has since been cut back (edit, regenerate, fork), or
  //     against one that grouped into more units (the history a client sends
  //     after a provider or model change folds tool rounds differently). A
  //     history that fits is then sent whole; one that does not is cut afresh.
  // Otherwise the watermark holds, and a held view is at least
  // STALE_VIEW_FRACTION of a cut's worth of history.
  const LOW_WATER_FRACTION = 0.7;
  const STALE_VIEW_FRACTION = 0.5;
  const lowWaterTokens = Math.floor(availableTokens * LOW_WATER_FRACTION);
  let evictedUnits = Math.max(0, Math.floor(Number(options.evictedUnits) || 0));
  if (evictedUnits > 0 && currentTokens <= lowWaterTokens) {
    evictedUnits = 0;
  }
  if (evictedUnits > 0 || currentTokens > availableTokens) {
    const evictionSystemMessage = managedMessages.find((m) => m.role === 'system') || null;
    const evictionSystemTokens = evictionSystemMessage ? estimateMessagesTokens([evictionSystemMessage]) : 0;
    const units = groupMessageUnits(managedMessages.filter((m) => m.role !== 'system'));
    // This turn's request is pinned: a cut past it drops the turn's older
    // tool rounds and keeps the request in front of the rest.
    const request = findTurnRequest(managedMessages);
    const requestUnit = request ? units.findIndex((unit) => unit.includes(request)) : -1;
    const requestTokens = requestUnit >= 0 ? estimateMessagesTokens(units[requestUnit]) : 0;
    const viewAt = (evicted) => [evictionSystemMessage, ...unitsKeptBy(units, evicted, requestUnit).flat()].filter(Boolean);
    // Clamp: the conversation may have been edited/truncated since the
    // watermark was recorded. Always keep at least the last unit.
    evictedUnits = Math.min(evictedUnits, Math.max(0, units.length - 1));
    if (evictedUnits > 0) {
      const view = viewAt(evictedUnits);
      const viewTokens = estimateMessagesTokens(view);
      const viewIsStale = viewTokens - evictionSystemTokens
        < (lowWaterTokens - evictionSystemTokens) * STALE_VIEW_FRACTION;
      if (viewIsStale) {
        evictedUnits = 0;
      } else {
        managedMessages = view;
        currentTokens = viewTokens;
      }
    }
    if (currentTokens > availableTokens && units.length > 1) {
      // Over budget even after replaying the watermark — cut to low-water.
      let keptTokens = evictionSystemTokens + requestTokens;
      let keepFrom = units.length;
      for (let i = units.length - 1; i >= 0; i--) {
        if (i === requestUnit) { keepFrom = i; continue; }
        const unitTokens = estimateMessagesTokens(units[i]);
        if (keptTokens + unitTokens > lowWaterTokens && keepFrom < units.length) break;
        keepFrom = i;
        keptTokens += unitTokens;
      }
      // A cut never moves a held watermark back — retreating would rewrite
      // the prefix for no correctness gain.
      const nextEvicted = Math.min(Math.max(evictedUnits, keepFrom), units.length - 1);
      if (nextEvicted > evictedUnits) {
        evictedUnits = nextEvicted;
        managedMessages = viewAt(evictedUnits);
        currentTokens = estimateMessagesTokens(managedMessages);
        console.log(`[Context Manager] Chunked eviction: dropped ${evictedUnits} oldest unit(s) to the ${Math.round(LOW_WATER_FRACTION * 100)}% low-water mark (${currentTokens} tokens); watermark persisted for prefix stability`);
      }
    }
  }

  // If we're over the limit, apply management strategies
  if (currentTokens > availableTokens) {
    console.log('Context over limit, applying management strategies...');
    const turnRequest = findTurnRequest(managedMessages);

    // Strategy 1: Truncate large individual messages (but NEVER truncate system messages)
    managedMessages = managedMessages.map((message) => {
      // CRITICAL: Never truncate system messages as they contain essential workflow state
      if (message.role === 'system') {
        console.log('Preserving full system message (contains workflow state)');
        return message;
      }
      if (message === turnRequest) return message;

      if (message.content || message.parts) {
        const messageTokens = estimateContentTokens(message.content) + estimateContentTokens(message.parts);
        // Tool messages get aggressive truncation (they're often huge JSON blobs)
        const maxTokensForRole = (message.role === 'tool' || (message.role === 'user' && Array.isArray(message.content))) ? 1000 : 2000;
        if (messageTokens > maxTokensForRole) {
          return truncateMessagePayload(message, maxTokensForRole);
        }
      }
      return message;
    });

    currentTokens = estimateMessagesTokens(managedMessages);

    // Strategy 1b: with a turn request in view, make room around it. Strategies
    // 2 and 3 keep only the newest units and would drop it; Strategy 4 still
    // backstops a request that cannot fit even with one unit after it. The
    // watermark is not advanced here, so this runs only when a cut to the
    // low-water mark could not make room.
    if (currentTokens > availableTokens && turnRequest) {
      managedMessages = fitAroundTurnRequest(managedMessages, turnRequest, availableTokens);
      currentTokens = estimateMessagesTokens(managedMessages);
    }

    // Strategy 2: Summarize old messages if still over limit
    if (currentTokens > availableTokens && !turnRequest) {
      managedMessages = summarizeMessages(managedMessages, availableTokens);
      currentTokens = estimateMessagesTokens(managedMessages);
    }

    // Strategy 3: Keep system message + most recent message units (preserving tool call pairs)
    if (currentTokens > availableTokens && !turnRequest) {
      const systemMessage = managedMessages.find((m) => m.role === 'system');
      const nonSystemMessages = managedMessages.filter((m) => m.role !== 'system');
      // Group messages into atomic units (assistant+tool pairs stay together)
      const units = groupMessageUnits(nonSystemMessages);
      let kept = [];
      let keptTokens = estimateMessagesTokens(systemMessage ? [systemMessage] : []);
      for (let i = units.length - 1; i >= 0; i--) {
        const unitTokens = estimateMessagesTokens(units[i]);
        if (keptTokens + unitTokens > availableTokens && kept.length > 0) break;
        kept.unshift(...units[i]);
        keptTokens += unitTokens;
      }

      managedMessages = [systemMessage, ...kept].filter(Boolean);
      currentTokens = estimateMessagesTokens(managedMessages);
    }

    // Strategy 4: Emergency shrink if still over limit.
    //
    // CRITICAL invariant: if the last user message carries Anthropic
    // tool_result blocks, the immediately preceding assistant message
    // (which owns the matching tool_use blocks) MUST travel with it.
    // Dropping the assistant partner produces an orphaned tool_use_id and
    // Anthropic rejects the request with:
    //   "unexpected tool_use_id found in tool_result blocks: toolu_..."
    // The OpenAI/Gemini equivalent (assistant.tool_calls + role:'tool') is
    // handled the same way for completeness.
    if (currentTokens > availableTokens) {
      console.warn('Emergency context recovery required');
      let systemMessage = managedMessages.find((m) => m.role === 'system');

      // NOTE: the system prompt is deliberately NOT touched here. It carries
      // the assistant's operating instructions, injected skills, and tool
      // guidance; truncating it produces an assistant that is both amnesiac
      // AND lobotomised. It is shrunk only as an absolute last resort, after
      // the message tail has already been reduced to its minimum (below).

      // Walk the non-system tail from the end to find the smallest safe
      // suffix that preserves tool-call pairing.
      const nonSystem = managedMessages.filter((m) => m.role !== 'system');
      let tail = [];

      // Prefer the last user message that is NOT a tool_result carrier -
      // it's the cleanest recovery point (a plain user turn).
      //
      // Group chat: foreign speakers (other agents, the orchestrator) are
      // rendered as role:'user' with a `speaker` tag. Emergency recovery must
      // keep the HUMAN's question, not the last piece of agent chatter — so
      // pass 1 prefers messages that are human (speaker absent = legacy =
      // human), and pass 2 falls back to today's any-plain-user behaviour.
      let plainUserIdx = -1;
      for (let i = nonSystem.length - 1; i >= 0; i--) {
        const m = nonSystem[i];
        if (m.role === 'user' && !userHasToolResultBlock(m) && (!m.speaker || m.speaker.type === 'human')) {
          plainUserIdx = i;
          break;
        }
      }
      if (plainUserIdx === -1) {
        for (let i = nonSystem.length - 1; i >= 0; i--) {
          const m = nonSystem[i];
          if (m.role === 'user' && !userHasToolResultBlock(m)) {
            plainUserIdx = i;
            break;
          }
        }
      }

      if (plainUserIdx !== -1) {
        tail = [nonSystem[plainUserIdx]];
      } else {
        // No plain user turn survived. The only user message is a
        // tool_result carrier - ship it WITH its paired assistant
        // tool_use message so Anthropic's invariant holds.
        for (let i = nonSystem.length - 1; i >= 0; i--) {
          const m = nonSystem[i];
          if (userHasToolResultBlock(m)) {
            const prev = i > 0 ? nonSystem[i - 1] : null;
            if (prev && assistantHasToolUseBlock(prev)) {
              tail = [prev, m];
            } else {
              // Orphaned tool_result with no companion - replace with a
              // plain-text stub so we don't ship a structurally invalid
              // request to the provider.
              tail = [{ role: 'user', content: '[Previous tool results dropped during emergency context recovery. Please continue.]' }];
            }
            break;
          }
          // OpenAI/Gemini shape: assistant.tool_calls followed by role:'tool'
          if (m.role === 'tool') {
            const prev = i > 0 ? nonSystem[i - 1] : null;
            if (prev && prev.role === 'assistant' && Array.isArray(prev.tool_calls) && prev.tool_calls.length > 0) {
              tail = [prev, m];
            } else {
              tail = [{ role: 'user', content: '[Previous tool results dropped during emergency context recovery. Please continue.]' }];
            }
            break;
          }
        }
      }

      // Fallback: nothing usable in the tail at all.
      if (tail.length === 0) {
        tail = [{ role: 'user', content: 'Please continue.' }];
      }

      managedMessages = [systemMessage, ...tail].filter(Boolean);
      currentTokens = estimateMessagesTokens(managedMessages);

      // LAST RESORT: the tail is already at its irreducible minimum and we are
      // still over budget, so the system prompt itself must be the thing that
      // does not fit. Give it everything the tail is not using.
      //
      // CRITICAL: clone before mutating. `managedMessages` is a shallow copy of
      // the caller's array, so writing to systemMessage.content in place would
      // corrupt the caller's `messages` — which OrchestratorService persists
      // verbatim to conversation_logs.full_history.
      if (currentTokens > availableTokens && systemMessage && typeof systemMessage.content === 'string') {
        const tailTokens = estimateMessagesTokens(tail);
        const sysAllowance = Math.max(MIN_AVAILABLE_TOKENS, availableTokens - tailTokens);
        if (estimateMessagesTokens([systemMessage]) > sysAllowance) {
          console.warn(
            `[Context Manager] LAST RESORT: message tail is minimal and still over budget; ` +
            `truncating the system prompt to ${sysAllowance} tokens.`
          );
          const shrunkSystem = { ...systemMessage, content: truncateContent(systemMessage.content, sysAllowance) };
          managedMessages = managedMessages.map((m) => (m === systemMessage ? shrunkSystem : m));
          systemMessage = shrunkSystem;
          currentTokens = estimateMessagesTokens(managedMessages);
        }
      }
    }

    // Final safety: ensure at least one non-system message exists
    const hasNonSystemMessage = managedMessages.some((m) => m.role !== 'system');
    if (!hasNonSystemMessage) {
      console.warn('No non-system messages after context management, adding fallback');
      managedMessages.push({ role: 'user', content: 'Please continue.' });
      currentTokens = estimateMessagesTokens(managedMessages);
    }

    console.log(`Context managed: reduced from ${estimateMessagesTokens(messages)} to ${currentTokens} tokens`);
  }

  // Per-component breakdown for UI reporting. Each request to the LLM
  // actually contains system + tools + non-system messages (not just
  // `managedTokens`, which is the full messages array estimate).
  const systemMessages = managedMessages.filter((m) => m.role === 'system');
  const systemTokens = estimateMessagesTokens(systemMessages);
  const nonSystemMessages = managedMessages.filter((m) => m.role !== 'system');
  const messagesTokens = estimateMessagesTokens(nonSystemMessages);
  const totalRequestTokens = systemTokens + toolTokens + messagesTokens;

  // Strip the `speaker` attribution field before the messages head to the
  // LLM adapters. It is metadata for context management (Strategy 4 human
  // preference, summary labelling) — the Anthropic/OpenAI adapters pass
  // unknown message fields through to the wire (verified: _normalizeHistory
  // pushes/spreads message objects verbatim), and providers reject or
  // mis-handle unrecognized fields. This is the single choke point every
  // outbound request passes through, so stripping here covers all providers.
  managedMessages = managedMessages.map((m) => {
    if (m && typeof m === 'object' && 'speaker' in m) {
      const { speaker: _speaker, ...rest } = m;
      return rest;
    }
    return m;
  });

  // Last-line-of-defence: scrub any unpaired UTF-16 surrogates from the
  // messages array before it heads to the LLM adapter. Without this, a
  // single broken character in conversation history (most commonly from
  // a tool result sliced mid-surrogate-pair) makes every subsequent turn
  // fail at the provider's JSON validation — Anthropic returns a verbose
  // "no low surrogate in string" 400, OpenAI's Responses API returns a
  // silent 400 with no body. Mutates managedMessages in place; no-op on
  // strings without lone surrogates.
  deepScrubLoneSurrogatesInPlace(managedMessages);

  return {
    messages: managedMessages,
    originalTokens: estimateMessagesTokens(messages),
    managedTokens: currentTokens,
    tokenLimit: availableTokens,
    contextWindow,
    wasManaged: currentTokens < estimateMessagesTokens(messages),
    // Persistent eviction watermark (unit count). The caller stores this per
    // conversation and replays it via options.evictedUnits on later turns so
    // the prompt prefix stays byte-stable between cuts.
    evictedUnits,
    // Effective estimate->real correction applied to the budget this turn.
    calibration,
    // Per-component breakdown for accurate "what Anthropic sees" reporting
    systemTokens,
    toolTokens,
    messagesTokens,
    outputBufferTokens: outputBuffer,
    totalRequestTokens,
  };
}

export {
  estimateTokens,
  estimateToolTokens,
  getTokenLimit,
  getContextBudget,
  estimateMessagesTokens,
  truncateContent,
  manageContext,
  manageToolOutput,
  groupMessageUnits,
  extractRealPromptTokens,
  updateEstimateCalibration,
  computeResidualDrift,
};
