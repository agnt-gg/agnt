import { accountModelPair } from '../../ai/accountModel.js';
import { emitDomainEvent, registerPort } from '../../../utils/runtimePorts.js';
import { createChatTransport } from '../chatTransport.js';
import { fromAgntGatewayUsage } from '../agntGatewayUsage.js';
import { admitConversationWork } from '../conversationWorkRegistry.js';
import { capToolResult, toolResultCapFor } from '../toolResultCap.js';
import { ageToolResults } from '../toolResultAging.js';
import { userMessageText } from '../taskMemory.js';
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { executeTool } from '../tools.js';
import ConversationLogModel from '../../../models/ConversationLogModel.js';
import AgentExecutionModel from '../../../models/AgentExecutionModel.js';
import { createLlmClient } from '../../ai/LlmService.js';
import { createLlmAdapter, requiresResponsesApi } from '../llmAdapters.js';
import { buildProviderChain, runWithFallback, createCustomProviderIdResolver } from '../ProviderFallback.js';
import { resolveRoutingMode, parseRoutingPolicy } from '../routingMode.js';
import { buildRoutedChain } from '../DynamicRouter.js';
import { composeChain } from '../chainComposer.js';
import { scheduleAutoTitle } from '../conversationTitler.js';
import { generateSuggestions, fallbackSuggestions } from '../suggestions.js';
import { providerHealth } from '../../ai/providerHealth.js';
import { unansweredReason } from '../../ai/runOutcome.js';
import CustomOpenAIProviderService from '../../ai/CustomOpenAIProviderService.js';
import { computeCacheSavings } from '../../../utils/cacheSavings.js';
import { recordLlmCall } from '../../execution/LedgerRecorder.js';
import { updateEstimateCalibration, computeResidualDrift } from '../../../utils/contextManager.js';
import { isSubscriptionProvider, providerSupportsTools } from '../../ai/providerConfigs.js';
import { manageContext, getContextBudget, estimateToolTokens, estimateTokens } from '../../../utils/contextManager.js';
import { isLocalProvider, getLocalToolBudget, assertLocalInstructionsPreserved } from '../../localModels/inference.js';
import { capToolsToBudget, computeToolBudget, getToolCountLimit } from '../toolSelector.js';
import { buildContextManifest, TOKEN_UNIT_RAW } from '../contextManifest.js';
import { createCacheRoundTracker, buildCacheTelemetry } from '../cacheRoundTracker.js';
import {
  chooseToolLoadingMode, buildDeferredCatalog, prepareTierRequest, attachToolLoad, TOOL_LOAD_FIELD,
} from '../deferredTools.js';
import { buildEconomics } from '../../../utils/contextEconomics.js';
import { promptCacheTtlMs, promptCacheBestEffort } from '../../../utils/promptCacheTtl.js';
import { readOpenAiShapedCacheUsage } from '../../../utils/usageCacheFields.js';
import {
  getCalibration,
  recordCalibration,
  loadCalibrations,
} from '../calibrationStore.js';
import { detectChatType, getChatConfig } from '../chatConfigs.js';
import { stripProviderIncompatibleTools } from '../providerToolCompat.js';
import { pickPageContext } from '../pageContext.js';
import { markTurnContent } from '../turnRegister.js';
import { turnContextBlocks, carriedHistory, prependTurnContext, reassertTurnContext } from '../turnContext.js';
import { buildPageContextBlock } from '../system-prompts/buildUnifiedPrompt.js';
import { findBlockingMissingParams, formatMissingParamsError } from '../toolArgGuard.js';
import {
  foldBlocksIntoLastToolResult,
  USER_STEER_HEADER,
  isNonTerminalStatus,
  continuationGuardsApply,
  CONTINUATION_NUDGE_TEXT,
  MAX_CONTINUATION_NUDGES,
} from '../turnContinuity.js';
import log from '../../../utils/logger.js';
import OpenAI from 'openai';
import AuthManager from '../../auth/AuthManager.js';
import StreamEngine from '../../../stream/StreamEngine.js';
import db from '../../../models/database/index.js';
import { getRawTextFromPDFBuffer, getRawTextFromDocxBuffer } from '../../../stream/utils.js';
import { broadcastToUser, RealtimeEvents } from '../../../utils/realtimeSync.js';
import { startRun, publish as publishToRun, endRun, normalizeClientMessageId } from '../activeRuns.js';
import { resolveRuntimeOptions, createLineFramer, MINIMAL_STREAM_EVENTS } from '../runtimeOptions.js';
import { createOpenToolCallLedger, wrapSendEventWithLedger } from '../openToolCalls.js';
import { mapOrderedComputerCalls } from '../../computerUse/operationQueue.js';
import { captureComputerImages } from '../../computerUse/observationImages.js';
import { createEagerToolRuns } from '../eagerToolRuns.js';
import { persistTurnTranscript } from '../persistTurnTranscript.js';
import { isGlobalFrontendEvent } from '../globalFrontendEvents.js';
import * as ProviderRegistry from '../../ai/ProviderRegistry.js';
import asyncToolQueue from '../../AsyncToolQueue.js';
import conversationManager from '../../ConversationManager.js';
import { loadConversationState, saveConversationState, serializeConversationState, reviveConversationState, loadStoredTranscript } from '../conversationStateStore.js';
import { rehydrateHistory, canRehydrateFor } from '../historyRehydration.js';
import autonomousMessageService from '../../AutonomousMessageService.js';
import { shouldTriggerAutonomousFollowup } from '../autonomousFollowupConfig.js';
import UserModel from '../../../models/UserModel.js';
import AgentModel from '../../../models/AgentModel.js';
import ConversationSettingsModel from '../../../models/ConversationSettingsModel.js';
import { resolveTurnProvider } from '../resolveTurnProvider.js';
import SkillModel from '../../../models/SkillModel.js';
import { buildSkillsContext } from '../../SkillService.js';
import { createSession as createUnfirehoseSession, wrapSendEvent as wrapUnfirehoseSendEvent, isEnabled as isUnfirehoseEnabled, deriveProjectSlug as deriveUnfirehoseProjectSlug } from '../../unfirehose/UnfirehoseLogger.js';
import { saveBase64Image } from '../../ImageStorage.js';
import { rememberDataRef } from '../dataRefStore.js';
import pathManager from '../../../utils/PathManager.js';
import {
  sanitizeOrphanToolCalls,
  sanitizeUnexpectedToolResults,
  sanitizeEmptyAssistantMessages,
  safePushAssistantMessage,
  extractDisplayText,
  scrubEmptyPlaceholder,
} from '../messageSanitizers.js';
const __failoverMemory = new Map();
const pendingSteers = new Map();



// Mid-run user steering. While a turn is streaming, the chat input is
// otherwise dead — this lets a user nudge the agent's next round without
// aborting. Steers are stashed per conversation, drained between tool
// rounds, and appended to the last tool-result message's content (Hermes
// /steer pattern). Tool-result messages already invalidate the prefix
// cache per turn, so this append is cache-neutral.

export function stashSteer(conversationId, content) {
  if (!conversationId || !content || typeof content !== 'string') return false;
  const trimmed = content.trim();
  if (!trimmed) return false;
  const prev = pendingSteers.get(conversationId);
  pendingSteers.set(conversationId, prev ? `${prev}\n${trimmed}` : trimmed);
  return true;
}

function drainSteer(conversationId) {
  const text = pendingSteers.get(conversationId);
  pendingSteers.delete(conversationId);
  return text || null;
}

export function clearSteer(conversationId) {
  return pendingSteers.delete(conversationId);
}


/**
 * Deliver a mid-run steer as a first-class USER turn, shaped for whichever
 * provider produced the tool results currently at the tail of `messages`.
 *
 * WHY THIS IS NOT A `role:'tool'` APPEND ANY MORE
 * ------------------------------------------------
 * The previous implementation scanned backwards for a `role:'tool'` message
 * and appended the steer text to its content. Only OpenAI-style adapters ever
 * emit that role. `AnthropicAdapter.formatToolResults` returns
 * `{ role:'user', content:[tool_result...] }` and `GeminiAdapter` returns
 * `{ role:'user', parts:[functionResponse...] }` — so on those providers the
 * scan found no anchor and fell through to pushing a bare
 * `{ role:'user', content:<string> }`.
 *
 * On Anthropic that stray user message is then merged into the tool_result
 * message by `_normalizeHistoryMessages` (llmAdapters.js), producing
 * `[tool_result, ..., text]` — the exact shape Anthropic documents as
 * "never add text blocks immediately after tool results", and which
 * llmAdapters.js:1570-1584 already flags as a known cause of degenerate
 * end_turn responses. Net effect: the steer rendered correctly in the UI but
 * never actually steered the model.
 *
 * WHY THE ANTHROPIC SHAPE IS A FOLD, NOT A BRIDGED USER TURN
 * ----------------------------------------------------------
 * The first fix kept the steer a separate user turn by pushing a fabricated
 * assistant turn in front of it. The model imitated that turn - a short
 * parenthetical with no tool call - and started ending real tool rounds the
 * same way. Folding the steer into the tool_result it follows, behind a
 * user-input label, keeps every wire rule and puts nothing in the assistant
 * side of the transcript for the model to copy. See turnContinuity.js.
 *
 * Returns a short tag describing the shape used (for logs + tests).
 */
function applySteerAsUserTurn(messages, steerText) {
  const text = `${USER_STEER_HEADER}\n${steerText}`;
  const last = messages[messages.length - 1];

  // Anthropic: tool results are a user message of tool_result blocks. A second
  // user message would be merged into it as [tool_result..., text], so the
  // steer rides inside the last tool_result instead. The text already carries
  // its own provenance label.
  if (
    last && last.role === 'user' && Array.isArray(last.content) &&
    last.content.some((b) => b && b.type === 'tool_result')
  ) {
    messages[messages.length - 1] = foldBlocksIntoLastToolResult(
      last,
      [{ type: 'text', text }],
      { label: false },
    );
    return 'anthropic-tool-result';
  }

  // Gemini: parts-based history. A `content` field would be dropped on
  // conversion, and a second consecutive user turn risks a role-alternation
  // rejection, so append a text part to the same user turn.
  if (last && Array.isArray(last.parts)) {
    last.parts = [...last.parts, { text }];
    return 'gemini-parts';
  }

  // OpenAI-style (chat completions + Responses/Codex): a user turn may legally
  // follow `role:'tool'` results, and that is the semantically honest shape —
  // the steer is user input, not tool output.
  messages.push({ role: 'user', content: text });
  return 'user-turn';
}

// Open a fresh assistant bubble after a steer landed, and return its id.
//
// A turn streams into ONE assistant message for its whole life. The client
// renders an ordered transcript, so a steer appended at the tail sits BELOW an
// assistant bubble that is still receiving deltas -- meaning every word the
// agent says in response to the steer renders ABOVE the steer that caused it.
// Minting a new id splits the turn at the seam:
//
//   [assistant: pre-steer]  [user: steer]  [assistant: post-steer]
//
// Callers MUST assign the return value to the live assistantMessageId so that
// all later content_delta / tool_start / tool_end / final_content events
// address the continuation bubble instead of the sealed one.

export function openSteerContinuation(sendEvent, { round, agentMeta = {} } = {}) {
  const id = `msg-asst-${Date.now()}-s${round}`;
  sendEvent('assistant_message', {
    id,
    assistantMessageId: id,
    role: 'assistant',
    content: '',
    toolCalls: [],
    timestamp: Date.now(),
    steerContinuation: true,
    ...agentMeta,
  });
  return id;
}




/**
 * Extract images from tool results and replace with references
 * This prevents base64 image data from bloating the context window
 */
function extractAndReplaceImages(toolResult, toolCallId) {
  const images = [];

  try {
    const result = typeof toolResult === 'string' ? JSON.parse(toolResult) : toolResult;

    const preSavedIds = Array.isArray(result.savedImageIds) ? result.savedImageIds : [];
    const preSavedFirstId = typeof result.firstImageId === 'string' ? result.firstImageId : null;

    // Check for image generation results
    if (result.generatedImages && Array.isArray(result.generatedImages)) {
      result.generatedImages.forEach((img, index) => {
        if (img && typeof img === 'string' && img.startsWith('data:image/')) {
          const imageId = preSavedIds[index] || `img-${toolCallId}-${index}`;
          if (!preSavedIds[index]) saveBase64Image(imageId, img);
          images.push({
            id: imageId,
            data: img,
            index: index,
          });

          // Replace with reference
          result.generatedImages[index] = `{{IMAGE_REF:${imageId}}}`;
        }
      });
    }

    // Check for firstImage
    if (result.firstImage && typeof result.firstImage === 'string' && result.firstImage.startsWith('data:image/')) {
      const imageId = preSavedFirstId || `img-${toolCallId}-first`;
      if (!preSavedFirstId) saveBase64Image(imageId, result.firstImage);
      images.push({
        id: imageId,
        data: result.firstImage,
        index: 'first',
      });
      result.firstImage = `{{IMAGE_REF:${imageId}}}`;
    }

    return {
      modifiedResult: JSON.stringify(result),
      images: images,
    };
  } catch (e) {
    // If parsing fails, return original
    return {
      modifiedResult: toolResult,
      images: [],
    };
  }
}

/**
 * Sanitize message history by extracting embedded base64 images
 * This prevents images from previous conversations from bloating the context window
 */
function sanitizeMessageHistory(messages) {
  const extractedImages = [];

  const sanitizedMessages = messages.map((msg, msgIndex) => {
    if (!msg || !msg.content || typeof msg.content !== 'string') {
      return msg;
    }

    // Check for base64 images in message content
    const imageRegex = /data:image\/[^;]+;base64,[A-Za-z0-9+/=]+/g;
    let sanitizedContent = msg.content;
    const matches = [];
    let match;

    // Collect all matches first
    while ((match = imageRegex.exec(msg.content)) !== null) {
      matches.push(match[0]);
    }

    // Replace each match with a reference
    matches.forEach((imageData, imageIndex) => {
      const imageId = `img-history-${msgIndex}-${imageIndex}-${Date.now()}`;
      saveBase64Image(imageId, imageData);

      extractedImages.push({
        id: imageId,
        data: imageData,
        messageId: msg.id,
        index: imageIndex,
      });

      // Replace with reference
      sanitizedContent = sanitizedContent.replace(imageData, `{{IMAGE_REF:${imageId}}}`);
    });

    if (matches.length > 0) {
      console.log(`Sanitized ${matches.length} image(s) from message ${msg.id || msgIndex}`);
      return { ...msg, content: sanitizedContent };
    }

    return msg;
  });

  return { sanitizedMessages, extractedImages };
}

/**
 * Generate a compact summary of offloaded data so the LLM knows what it contains
 * @param {string} data - The raw data string
 * @param {string} dataId - The data reference ID
 * @returns {object} - Summary with type, structure, preview
 */
function generateDataSummary(data, dataId) {
  const summary = {
    dataId,
    size: data.length,
    lineCount: data.split('\n').length,
    type: 'text',
    preview: '',
    structure: null,
  };

  // Detect data type
  const trimmed = data.trim();

  // Try JSON first
  try {
    const parsed = JSON.parse(trimmed);

    if (Array.isArray(parsed)) {
      summary.type = 'json_array';
      summary.structure = {
        itemCount: parsed.length,
      };

      // Get keys from first item if it's an object
      if (parsed.length > 0 && typeof parsed[0] === 'object' && parsed[0] !== null) {
        summary.structure.keys = Object.keys(parsed[0]);
      }

      // Sample first 2-3 items as preview
      const sampleItems = parsed.slice(0, 3);
      const sampleStr = JSON.stringify(sampleItems, null, 2);
      summary.preview = sampleStr.length > 500 ? sampleStr.substring(0, 500) + '...' : sampleStr;
    } else if (typeof parsed === 'object' && parsed !== null) {
      summary.type = 'json_object';
      summary.structure = {
        topLevelKeys: Object.keys(parsed),
      };

      // Preview first 500 chars of stringified
      const objStr = JSON.stringify(parsed, null, 2);
      summary.preview = objStr.length > 500 ? objStr.substring(0, 500) + '...' : objStr;
    }
  } catch {
    // Not JSON — check for HTML
    if (trimmed.startsWith('<!') || trimmed.startsWith('<html') || /<\w+[\s>]/.test(trimmed.substring(0, 200))) {
      summary.type = 'html';
      const titleMatch = trimmed.match(/<title[^>]*>(.*?)<\/title>/i);
      if (titleMatch) {
        summary.structure = { title: titleMatch[1] };
      }
    }

    // Preview first 500 chars for text/html
    summary.preview = trimmed.length > 500 ? trimmed.substring(0, 500) + '...' : trimmed;
  }

  return summary;
}

/**
 * Offload large data from tool results and replace with references
 * This prevents large text content from bloating the context window
 * @param {string} toolResult - The tool result (JSON string)
 * @param {string} toolCallId - The tool call ID for generating unique references
 * @param {object} conversationContext - The conversation context to store preserved data
 * @param {number} threshold - Character threshold for offloading (default: 50000)
 * @returns {object} - Modified result for display, full result for LLM, and array of offloaded data references
 */
function offloadLargeData(toolResult, toolCallId, conversationContext, threshold = 50000) {
  const offloadedData = [];

  try {
    const result = typeof toolResult === 'string' ? JSON.parse(toolResult) : toolResult;

    // Ensure dataRefSummaries exists
    if (!conversationContext.dataRefSummaries) {
      conversationContext.dataRefSummaries = {};
    }

    // Recursively scan object for large string fields
    function scanAndReplace(obj, path = '') {
      if (typeof obj === 'string') {
        // Check if string exceeds threshold
        if (obj.length > threshold) {
          const dataId = `data-${toolCallId}-${Date.now()}-${offloadedData.length}`;

          // Store in preserved content
          if (!conversationContext.preservedContent) {
            conversationContext.preservedContent = {};
          }
          conversationContext.preservedContent[dataId] = obj;

          // Generate and store summary
          const summary = generateDataSummary(obj, dataId);
          conversationContext.dataRefSummaries[dataId] = summary;
          // Also kept on disk, so a restart does not lose it (dataRefStore.js).
          rememberDataRef(conversationContext, dataId, obj, summary);

          offloadedData.push({
            id: dataId,
            size: obj.length,
            path: path,
            summary: summary,
          });

          console.log(`[Data Offload] Offloaded ${obj.length} chars to ${dataId} (path: ${path}, type: ${summary.type})`);

          // Build rich replacement with summary info for LLM
          const structureInfo = summary.type === 'json_array' && summary.structure
            ? `${summary.structure.itemCount} items` + (summary.structure.keys ? `, keys: ${summary.structure.keys.join(', ')}` : '')
            : summary.type === 'json_object' && summary.structure
              ? `keys: ${summary.structure.topLevelKeys.join(', ')}`
              : summary.type === 'html' && summary.structure?.title
                ? `title: "${summary.structure.title}"`
                : '';

          const lines = [
            `[Offloaded data: ${dataId}] (${summary.type}, ${summary.size} chars, ${summary.lineCount} lines${structureInfo ? ', ' + structureInfo : ''})`,
          ];
          if (summary.preview) {
            lines.push(`Preview: ${summary.preview.substring(0, 300).replace(/\n/g, ' ')}`);
          }
          lines.push(`[Use query_data tool with dataId="${dataId}" to search/extract]`);
          lines.push(`Reference: {{DATA_REF:${dataId}}}`);

          return lines.join('\n');
        }
        return obj;
      } else if (Array.isArray(obj)) {
        return obj.map((item, index) => scanAndReplace(item, `${path}[${index}]`));
      } else if (obj !== null && typeof obj === 'object') {
        const newObj = {};
        for (const [key, value] of Object.entries(obj)) {
          newObj[key] = scanAndReplace(value, path ? `${path}.${key}` : key);
        }
        return newObj;
      }
      return obj;
    }

    const modifiedResult = scanAndReplace(result);

    return {
      modifiedResult: JSON.stringify(modifiedResult),
      offloadedData: offloadedData,
    };
  } catch (e) {
    // If parsing fails, return original
    console.warn('[Data Offload] Failed to parse tool result for offloading:', e.message);
    return {
      modifiedResult: toolResult,
      offloadedData: [],
    };
  }
}

/**
 * Retroactively compact the message history by offloading any tool message
 * whose content exceeds a size threshold. Catches bloat that bypassed the
 * per-tool offload pass — e.g. tool results from chat surfaces that skipped
 * offloading (artifact chat), tool results produced before the offload
 * system existed, or fields below the per-field threshold whose aggregate
 * is still large.
 *
 * Compaction reuses offloadLargeData when the tool message content is
 * JSON-shaped (it can recurse into fields and offload only the large
 * substrings, preserving structural keys). For non-JSON tool content that
 * is still huge, it falls back to a whole-message offload using the same
 * preservedContent/dataRefSummaries store query_data already understands.
 *
 * Messages that already contain a {{DATA_REF}} marker are skipped — they
 * have already been compacted in a prior pass.
 *
 * @param {Array} messages - Conversation messages array
 * @param {object} conversationContext - Conversation context (mutated)
 * @param {number} threshold - Character threshold for compaction
 * @returns {{ messages: Array, compactedCount: number, compactedBytes: number }}
 */
function compactMessageHistory(messages, conversationContext, threshold = 50000) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { messages, compactedCount: 0, compactedBytes: 0 };
  }

  let compactedCount = 0;
  let compactedBytes = 0;

  const compacted = messages.map((msg, idx) => {
    if (!msg || msg.role !== 'tool') return msg;
    const content = typeof msg.content === 'string' ? msg.content : '';
    if (content.length <= threshold) return msg;
    // Already-compacted messages carry the marker — leave them alone.
    if (content.includes('{{DATA_REF:')) return msg;

    const callId = msg.tool_call_id || `historical-${idx}-${Date.now()}`;

    // Path A: try structural offload on JSON-shaped content. This preserves
    // the surrounding tool-result envelope (success flags, paths, etc.) and
    // only offloads the large string fields nested inside.
    const { modifiedResult, offloadedData } = offloadLargeData(content, callId, conversationContext, threshold);
    if (offloadedData.length > 0 && typeof modifiedResult === 'string' && modifiedResult.length < content.length) {
      compactedCount++;
      compactedBytes += content.length - modifiedResult.length;
      console.log(
        `[History Compact] Offloaded tool message (${content.length} -> ${modifiedResult.length} chars, ` +
        `${offloadedData.length} field${offloadedData.length === 1 ? '' : 's'}, call_id=${callId})`
      );
      return { ...msg, content: modifiedResult };
    }

    // Path B: non-JSON or unstructured content. Offload the whole message
    // body as a single opaque blob into the same preserved store, then
    // replace the content with a placeholder + summary the LLM can route
    // through query_data.
    const dataId = `data-${callId}-historical-${idx}`;
    if (!conversationContext.preservedContent) conversationContext.preservedContent = {};
    if (!conversationContext.dataRefSummaries) conversationContext.dataRefSummaries = {};
    conversationContext.preservedContent[dataId] = content;
    const summary = generateDataSummary(content, dataId);
    conversationContext.dataRefSummaries[dataId] = summary;
    rememberDataRef(conversationContext, dataId, content, summary);

    const placeholderLines = [
      `[Offloaded historical data: ${dataId}] (${summary.type}, ${summary.size} chars, ${summary.lineCount} lines)`,
    ];
    if (summary.preview) {
      placeholderLines.push(`Preview: ${summary.preview.substring(0, 300).replace(/\n/g, ' ')}`);
    }
    placeholderLines.push(`[Use query_data tool with dataId="${dataId}" to search/extract]`);
    placeholderLines.push(`Reference: {{DATA_REF:${dataId}}}`);
    const placeholder = placeholderLines.join('\n');

    compactedCount++;
    compactedBytes += content.length - placeholder.length;
    console.log(
      `[History Compact] Offloaded tool message as opaque blob ` +
      `(${content.length} -> ${placeholder.length} chars, dataId=${dataId})`
    );
    return { ...msg, content: placeholder };
  });

  return { messages: compacted, compactedCount, compactedBytes };
}

/**
 * REMOVED: isAsyncTool() function
 * Async execution is now determined by the _executeAsync parameter in tool arguments
 * ANY tool can be run async by the LLM adding: _executeAsync: true, _estimatedMinutes: N
 */

// Uploads land beside the DB and images at the canonical AGNT data root.
// See PRD-060 for resolver semantics.
const resolveUploadsDir = () => path.join(pathManager.getDataDir(), 'uploads');

const sanitizeFilename = (name) => {
  const base = path.basename(String(name || 'file'));
  return base.replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 200) || 'file';
};

// Anthropic (and most vision APIs) sniff the actual bytes and reject when the
// declared media_type doesn't match. Browsers derive File.type from the OS
// extension association, not from the bytes — so a JPEG saved with a .png
// extension propagates as image/png all the way to the API and 400s.
// This sniffer reads the leading bytes and returns the true media_type, or
// null when the format isn't one Anthropic/OpenAI/Gemini accept inline.
function detectImageMediaType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
  ) return 'image/png';
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  // GIF: "GIF8"
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) return 'image/gif';
  // WebP: "RIFF"...."WEBP"
  if (
    buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
    buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50
  ) return 'image/webp';
  return null;
}

/**
 * Process uploaded files: persist to disk so tools that take a filesystem
 * path can use them, AND extract text / base64 for inline LLM context.
 */
async function processUploadedFiles(files, conversationId) {
  let fileContext = '';
  const imageData = [];
  const savedFiles = [];

  if (!files || files.length === 0) {
    return { fileContext, imageData, savedFiles };
  }

  // Per-conversation upload dir so paths are stable and easy to clean up later.
  const safeConvId = String(conversationId || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_');
  const convDir = path.join(resolveUploadsDir(), safeConvId);
  try {
    fs.mkdirSync(convDir, { recursive: true });
  } catch (err) {
    console.error('[Upload] Failed to create upload dir:', convDir, err.message);
  }

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const fileBuffer = file.buffer;
    const declaredType = file.mimetype;
    // For images, trust magic bytes over the browser-declared mimetype.
    // Falls back to declaredType for non-image saves.
    const sniffedImageType = declaredType.startsWith('image/') ? detectImageMediaType(fileBuffer) : null;
    const isImage = declaredType.startsWith('image/') || !!sniffedImageType;
    const fileType = sniffedImageType || declaredType;
    if (sniffedImageType && sniffedImageType !== declaredType) {
      console.warn(`[Upload] Image media type mismatch for ${file.originalname}: declared=${declaredType}, actual=${sniffedImageType} (using sniffed)`);
    }
    let textContent = '';

    // Save the buffer to disk under a sanitized name; collisions get an index prefix.
    try {
      const safeName = sanitizeFilename(file.originalname);
      const finalName = savedFiles.some((f) => path.basename(f.path) === safeName)
        ? `${i}_${safeName}`
        : safeName;
      const savedPath = path.join(convDir, finalName);
      fs.writeFileSync(savedPath, fileBuffer);
      savedFiles.push({
        filename: file.originalname,
        path: savedPath,
        mimetype: fileType,
        size: fileBuffer.length,
      });
    } catch (err) {
      console.error(`[Upload] Failed to save file ${file.originalname}:`, err.message);
    }

    if (isImage) {
      // Handle images - store for vision models.
      // unsupported=true marks formats no inline-vision API accepts (BMP, SVG, HEIC, AVIF, …)
      // so adapters can skip injection cleanly instead of 400-ing.
      const supported = sniffedImageType !== null;
      imageData.push({
        type: fileType,
        data: fileBuffer.toString('base64'),
        filename: file.originalname,
        unsupported: !supported,
      });
      if (supported) {
        console.log(`[Vision] Prepared image for vision model: ${file.originalname} (${fileType})`);
      } else {
        console.warn(`[Vision] Image ${file.originalname} (declared ${declaredType}) is not a format supported inline by vision APIs; will be skipped at injection.`);
      }
      continue; // Skip adding to fileContext
    } else {
      // Process text-based files
      try {
        switch (fileType) {
          case 'application/pdf':
            textContent = await getRawTextFromPDFBuffer(fileBuffer);
            break;
          case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
            textContent = await getRawTextFromDocxBuffer(fileBuffer);
            break;
          case 'text/plain':
          case 'text/csv':
          case 'text/markdown':
          case 'application/json':
          case 'text/javascript':
          case 'text/html':
          case 'text/css':
          case 'application/octet-stream':
            textContent = fileBuffer.toString('utf-8');
            break;
          default:
            textContent = `[Unsupported file type: ${fileType}]`;
        }
      } catch (fileError) {
        console.error(`Error processing file ${file.originalname}:`, fileError);
        textContent = `[Error processing file: ${file.originalname}]`;
      }
    }

    fileContext += `\n\n[FILE ${i + 1}/${files.length}: ${file.originalname}]\n${textContent}\n`;
  }

  return { fileContext, imageData, savedFiles };
}

/**
 * Universal chat handler that replaces all the duplicate chat handlers
 * Supports: orchestrator, agent, workflow, tool, goal, and suggestions
 */
/**
 * The provider transcript the previous turn of this conversation ended with,
 * or null. The in-memory copy is free and authoritative; the persisted log
 * covers a backend restart. A context held for another user is never used,
 * and in that case the log is not consulted either.
 */

export { __failoverMemory, pendingSteers, drainSteer, applySteerAsUserTurn, extractAndReplaceImages, sanitizeMessageHistory, generateDataSummary, offloadLargeData, compactMessageHistory, resolveUploadsDir, sanitizeFilename, detectImageMediaType, processUploadedFiles };
