import { randomUUID } from 'node:crypto';
import { getReflexService } from '../../localModels/reflex/ReflexService.js';

function extractToolNames(toolSchemas = []) {
  const names = [];
  for (const t of toolSchemas || []) {
    const name = t?.function?.name || t?.name;
    if (name) names.push(name);
  }
  return names;
}

/**
 * Attempts to serve a learned quick turn locally via the reflex pre-model
 * before invoking the frontier streaming tier. Falls through cleanly on any
 * miss or tool execution error.
 */
export async function tryReflexFastPath(turn, reflex = getReflexService()) {
  if (!reflex || turn?.chatType !== 'orchestrator') return false;
  if (!turn.userId || !turn.latestUserMessage || typeof turn.runToolCall !== 'function') return false;
  if ((turn.files && turn.files.length > 0) || turn.imageData?.length > 0) return false;
  if (turn.requestHasPin) return false;

  const availableToolNames = extractToolNames(turn.toolSchemas);
  const match = await reflex.tryChatFastPath({
    userId: turn.userId,
    prompt: turn.latestUserMessage,
    availableToolNames,
    hasAttachments: false,
  }).catch(() => null);

  if (!match || !match.matched) return false;

  const executedCalls = [];
  const toolOutputs = [];

  for (const tc of match.toolCalls || []) {
    const callObj = {
      id: `reflex_${randomUUID().slice(0, 8)}`,
      type: 'function',
      function: { name: tc.name, arguments: JSON.stringify(tc.args || {}) },
    };
    const toolMsg = await turn.runToolCall(callObj);
    let parsed = null;
    try { parsed = JSON.parse(toolMsg?.content || '{}'); } catch { parsed = null; }
    if (parsed && parsed.success === false) {
      return false;
    }
    executedCalls.push(callObj);
    toolOutputs.push({ name: tc.name, content: String(toolMsg?.content || '').slice(0, 4000) });
  }

  let finalText = match.answer || '';
  if (toolOutputs.length > 0 && !finalText) {
    finalText = toolOutputs.map((o) => o.content).join('\n\n');
  }
  if (!finalText) return false;

  const assistantMessageId = turn.assistantMessageId || `msg-asst-${Date.now()}`;
  turn.assistantMessageId = assistantMessageId;
  turn.normalizedProvider = 'local-reflex';
  turn.model = 'agnt-reflex-3m';
  turn.handledByReflex = true;
  turn.finalContentForLogging = finalText;

  if (Array.isArray(turn.messages)) {
    turn.messages.push({ role: 'assistant', content: finalText });
  }
  if (typeof turn.sendEvent === 'function') {
    turn.sendEvent('reflex_hit', {
      assistantMessageId,
      confidence: match.confidence,
      engramHit: match.engramHit,
      latencyMs: match.modelLatencyMs,
      toolsRun: executedCalls.length,
    });
    turn.sendEvent('content_delta', {
      assistantMessageId,
      delta: finalText,
      accumulated: finalText,
    });
    turn.sendEvent('final_content', {
      assistantMessageId,
      content: finalText,
      reflex: { confidence: match.confidence, local: true },
    });
  }
  return true;
}

/**
 * Enqueues a verified completed frontier turn into the local reflex shadow learner.
 * Fire-and-forget; never throws or delays turn finalization.
 */
export function enqueueTurnShadowReceipt(turn, reflex = getReflexService()) {
  try {
    if (!reflex || !turn?.userId || turn.handledByReflex) return false;
    if (turn.streamErrorForLogging || turn.streamAbortController?.signal?.aborted) return false;
    const prompt = turn.latestUserMessage || turn.message;
    const answer = typeof turn.finalContentForLogging === 'string' ? turn.finalContentForLogging : '';
    const calls = Array.isArray(turn.allToolCallsForLogging) ? turn.allToolCallsForLogging : [];
    if (calls.length > 2) return false;

    const cleanCalls = calls.map((c) => {
      let args = c?.args || {};
      if (typeof c?.arguments === 'string') {
        try { args = JSON.parse(c.arguments); } catch { args = {}; }
      }
      return { name: c?.name || c?.function?.name || '', args };
    }).filter((c) => c.name);

    return reflex.enqueueShadowReceipt({
      userId: turn.userId,
      origin: 'chat',
      prompt,
      toolCalls: cleanCalls,
      answer,
      source: turn.normalizedProvider || 'frontier',
      verified: true,
    });
  } catch {
    return false;
  }
}
