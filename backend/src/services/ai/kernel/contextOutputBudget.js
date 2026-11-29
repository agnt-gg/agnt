import { estimateTokens, CHARS_PER_TOKEN, truncateContent } from './tokenBudget.js';

/**
 * Replace any unpaired UTF-16 surrogate with the Unicode replacement
 * character (U+FFFD). JavaScript strings are arrays of UTF-16 code units
 * and tolerate lone surrogates internally, but JSON parsers downstream
 * (notably Anthropic's API and OpenAI's Responses API) reject them with
 * either a verbose "no low surrogate in string" error or a silent 400.
 *
 * Sources of lone surrogates in this codebase tend to be tool outputs
 * sliced by character count without checking codepoint boundaries, PDF /
 * web-scrape parsers returning broken UTF-8 that gets decoded as a single
 * surrogate, and streaming SSE buffers chopped mid-pair. Once a lone
 * surrogate lands in conversation_logs.full_history every subsequent turn
 * replays it and the conversation becomes unusable on strict providers.
 */
function scrubLoneSurrogates(text) {
  if (typeof text !== 'string') return text;
  return text
    // high surrogate not followed by a low surrogate → orphan
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, '�')
    // low surrogate not preceded by a high surrogate → orphan
    .replace(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '�');
}

/**
 * Walk a messages array (or any nested structure) and scrub every string
 * field in place. In-place mutation keeps allocation cost to zero in the
 * common case where there's nothing to scrub — String.prototype.replace
 * is a no-op on a clean string and re-assignment to the same field is
 * free. We mutate `managedMessages` only (which is constructed inside
 * manageContext and not shared with callers), so this is safe.
 */
function deepScrubLoneSurrogatesInPlace(obj) {
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      const v = obj[i];
      if (typeof v === 'string') obj[i] = scrubLoneSurrogates(v);
      else if (v && typeof v === 'object') deepScrubLoneSurrogatesInPlace(v);
    }
  } else if (obj && typeof obj === 'object') {
    for (const k of Object.keys(obj)) {
      const v = obj[k];
      if (typeof v === 'string') obj[k] = scrubLoneSurrogates(v);
      else if (v && typeof v === 'object') deepScrubLoneSurrogatesInPlace(v);
    }
  }
}

/**
 * Remove control characters from text, replacing common ones with spaces
 */
function sanitizeControlCharacters(text) {
  if (!text || typeof text !== 'string') return text;

  return text.replace(/[\x00-\x1F\x7F]/g, (match) => {
    const charCode = match.charCodeAt(0);
    switch (charCode) {
      case 9: // tab
      case 10: // newline
      case 13: // carriage return
        return ' '; // Replace with space
      default:
        return ''; // Remove other control characters
    }
  });
}

/**
 * Recursively sanitize all string values in an object/array
 */
function deepSanitizeObject(obj) {
  if (typeof obj === 'string') {
    return sanitizeControlCharacters(obj);
  } else if (Array.isArray(obj)) {
    return obj.map((item) => deepSanitizeObject(item));
  } else if (obj && typeof obj === 'object') {
    const sanitized = {};
    for (const [key, value] of Object.entries(obj)) {
      sanitized[key] = deepSanitizeObject(value);
    }
    return sanitized;
  }
  return obj;
}

/**
 * Sanitize JSON content by parsing, cleaning all strings, and re-stringifying
 */
function sanitizeJsonContent(jsonString) {
  try {
    const parsed = JSON.parse(jsonString);
    const sanitized = deepSanitizeObject(parsed);
    return JSON.stringify(sanitized);
  } catch (e) {
    // If not valid JSON, wrap it safely instead of just sanitizing as text
    console.log('Content is not valid JSON, wrapping safely');
    const sanitizedText = sanitizeControlCharacters(jsonString);
    return JSON.stringify({
      success: false,
      error: 'Content contained malformed JSON',
      raw_content: sanitizedText.length > 1000 ? sanitizedText.substring(0, 1000) + '...[truncated]' : sanitizedText,
      note: 'Original content was wrapped due to JSON parsing issues',
    });
  }
}

/**
 * Intelligently truncate JSON while preserving structure
 */
function truncateJsonSafely(jsonString, maxTokens) {
  try {
    const parsed = JSON.parse(jsonString);

    // If it's a tool response with common structure, truncate intelligently
    if (parsed.success !== undefined) {
      // For successful responses with data, truncate the data field
      if (parsed.success && parsed.data) {
        const dataTokens = estimateTokens(JSON.stringify(parsed.data));
        const wrapperTokens = estimateTokens(JSON.stringify({ ...parsed, data: '' }));
        const availableForData = maxTokens - wrapperTokens - 50; // Reserve some buffer

        if (dataTokens > availableForData) {
          const truncatedData = truncateContent(JSON.stringify(parsed.data), availableForData);
          return JSON.stringify({
            ...parsed,
            data: `${truncatedData}\n\n[Content truncated to fit context limits]`,
            _truncated: true,
            _original_size: jsonString.length,
            _truncated_field: 'data',
          });
        }
      }

      // For other successful responses, truncate less critical fields
      if (parsed.textContent && estimateTokens(parsed.textContent) > maxTokens * 0.7) {
        const availableForText = Math.floor(maxTokens * 0.7);
        return JSON.stringify({
          ...parsed,
          textContent: truncateContent(parsed.textContent, availableForText) + '\n\n[Content truncated]',
          _truncated: true,
          _original_size: jsonString.length,
          _truncated_field: 'textContent',
        });
      }
    }

    // If no intelligent truncation worked, truncate the whole JSON string
    // but ensure it remains valid JSON
    const targetChars = maxTokens * CHARS_PER_TOKEN;
    if (jsonString.length <= targetChars) {
      return jsonString;
    }

    // Truncate and wrap in a safe structure
    const truncatedContent = jsonString.substring(0, targetChars - 200);
    return JSON.stringify({
      success: true,
      data: truncatedContent + '\n\n[JSON truncated to prevent context overflow]',
      _truncated: true,
      _original_size: jsonString.length,
      note: 'Original JSON was too large and has been truncated safely',
    });
  } catch (e) {
    // If JSON parsing fails, treat as plain text
    return truncateContent(jsonString, maxTokens);
  }
}

/**
 * Safely sanitize tool output to prevent JSON parsing errors
 * NO TRUNCATION - FULL CONTENT ALWAYS
 */
function manageToolOutput(toolOutput, maxTokens = 999999999) {
  if (!toolOutput) return toolOutput;

  // ONLY sanitize, NEVER truncate
  let sanitizedOutput = toolOutput;

  if (typeof toolOutput === 'string') {
    const trimmed = toolOutput.trim();

    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      // Looks like JSON - sanitize as JSON
      sanitizedOutput = sanitizeJsonContent(toolOutput);
      console.log('JSON content sanitized for control characters');
    } else {
      // Plain text - sanitize control characters
      sanitizedOutput = sanitizeControlCharacters(toolOutput);
      if (sanitizedOutput !== toolOutput) {
        console.log('Text content sanitized for control characters');
      }
    }
  }

  // NEVER TRUNCATE - RETURN FULL SANITIZED CONTENT
  console.log(`Tool output NOT truncated - full content preserved (${estimateTokens(sanitizedOutput)} tokens)`);
  return sanitizedOutput;
}

/**
 * The REAL prompt size the provider just billed, from any usage shape:
 *   Anthropic:        input_tokens (uncached only) + cache_read + cache_creation
 *   OpenAI Chat:      prompt_tokens (already the total)
 *   OpenAI Responses: input_tokens (already the total; no creation field)
 */
function extractRealPromptTokens(usage) {
  if (!usage) return 0;
  if (typeof usage.prompt_tokens === 'number' && usage.prompt_tokens > 0) {
    return usage.prompt_tokens;
  }
  return (
    (usage.input_tokens || 0) +
    (usage.cache_read_input_tokens || 0) +
    (usage.cache_creation_input_tokens || 0)
  );
}

/**
 * Fold one round's ground truth into the per-conversation calibration ratio.
 *
 * ratio = real prompt tokens / our estimate of the same request. EMA (0.5/0.5)
 * so one anomalous round can't whipsaw the budget; clamped to [0.5, 3] so a
 * degenerate report can't collapse or explode it. Small rounds (<5k tokens on
 * either side) are ignored — fixed per-message overhead dominates there and
 * the ratio is noise.
 *
 * @returns {number|undefined} the updated calibration, or the prior unchanged
 * when this round carries no usable signal.
 */
function updateEstimateCalibration(prior, usage, estimatedTotal) {
  const real = extractRealPromptTokens(usage);
  if (!(real >= 5000) || !(estimatedTotal >= 5000)) return prior;
  const ratio = Math.min(3, Math.max(0.5, real / estimatedTotal));
  if (typeof prior !== 'number' || !Number.isFinite(prior)) return ratio;
  return prior * 0.5 + ratio * 0.5;
}

/**
 * How far off the estimate STILL is once the correction has been applied.
 *
 * updateEstimateCalibration learns the SIZE of the correction (real / raw
 * estimate). Reporting that number as "drift" told the user their figures
 * were wrong by 30% when the displayed figures had already been corrected by
 * exactly that amount — the panel was showing its own fix as if it were the
 * defect.
 *
 * What actually matters is the leftover: real / (raw estimate x calibration
 * we applied at request time). When calibration is working this sits at ~1.0,
 * and any move away from 1.0 is genuine, actionable error.
 *
 * @returns {number|null} null when the round is too small to carry signal.
 */
function computeResidualDrift(prior, usage, estimatedTotal) {
  const real = extractRealPromptTokens(usage);
  if (!(real >= 5000) || !(estimatedTotal >= 5000)) return null;
  const applied = Number.isFinite(prior) && prior > 0 ? prior : 1;
  return Math.min(3, Math.max(0.33, real / (estimatedTotal * applied)));
}


export {
  scrubLoneSurrogates,
  deepScrubLoneSurrogatesInPlace,
  truncateJsonSafely,
  manageToolOutput,
  extractRealPromptTokens,
  updateEstimateCalibration,
  computeResidualDrift,
};
