import { attachStreamForgeMethods } from './streamForgeGenerators.js';
import { getConnection } from '../services/ai/connectionRuntime.js';
const messageConnection = getConnection('claude-code');
import { Anthropic } from '@anthropic-ai/sdk';
import { OpenAI } from 'openai/index.mjs';
import axios from 'axios';
import RAG from '../services/ai/RagService.js';
import fs from 'fs/promises';
import path from 'path';
import PathManager from '../utils/PathManager.js';
import AuthManager from '../services/auth/AuthManager.js';
import { createLlmClient } from '../services/ai/LlmService.js';
import { createLlmAdapter } from '../services/ai/kernel/llmAdapters.js';
import { getProviderConfig, resolveMaxOutputTokens } from '../services/ai/providerConfigs.js';
import { getLocalBaseURL } from '../services/localModels/localServers.js';
import { resolveDefaultModelAsync } from '../services/ai/defaultModel.js';
import { NoAiConfiguredError } from '../services/ai/accountAi.js';
import { resolveChain } from '../services/ai/ModelRouter.js';
import { runWithFallback, classifyFailure } from '../services/ai/ProviderFallback.js';
import { createAttemptResponse } from './attemptResponse.js';
import { providerHealth } from '../services/ai/providerHealth.js';
import { recordLlmCall } from '../services/execution/LedgerRecorder.js';

/**
 * The model to use when a caller does not name one.
 *
 * Replaces four hand-maintained copies of a ~20-entry map that had drifted
 * apart: six of nineteen providers resolved differently depending on which
 * generator was invoked, and six of the ids named models their provider no
 * longer lists (groq mixtral-8x7b-32768, openai o1-preview, cerebras
 * llama-3.3-70b, openrouter z-ai/glm-4.5, zai GLM-4.7),
 * so an unmodelled call produced a hard API error.
 *
 * The registry already tracks what each provider currently serves and is
 * refreshed from the vendor, so asking it is both correct today and correct
 * after the next model launch — which a hardcoded map can never be.
 *
 * OPENAI-CODEX WAS THE SEVENTH STALE DEFAULT, and it survived the first pass
 * because it looked deliberate: a named constant with an env override and a
 * comment. Measured live 2026-08-10 — an unmodelled Codex generate returned
 * HTTP 400 with no body.
 *
 * The constant was `gpt-5-codex`, which the catalog no longer lists at all and
 * which the comment itself said ChatGPT-backed accounts reject. It had been
 * copied from CodexCliService, where it IS safe: that path detects the
 * "model is not supported" error and retries with no model flag, letting the
 * CLI fall back to the account's own default. StreamEngine copied the constant
 * and not the recovery, so here the same value is simply a dead id.
 *
 * The env override is kept — it is a real escape hatch for an account whose
 * plan differs — but the fallback is now the registry, like every other
 * provider.
 *
 * The registry pick is then checked against the vendor's live catalogue (see
 * services/ai/defaultModel.js): taking `recommendedModels[0]` unverified was
 * the same stale-id bug in its eighth form. `local` is asked directly — it is
 * whatever the user happens to be running, which was a hardcoded
 * llama-3.2-1b-instruct here.
 */
async function defaultGenerationModel(providerKey) {
  if (providerKey === 'openai-codex') {
    const override = typeof process.env.AGNT_CODEX_DEFAULT_MODEL === 'string'
      ? process.env.AGNT_CODEX_DEFAULT_MODEL.trim()
      : '';
    if (override) return override;
  }
  return resolveDefaultModelAsync(providerKey);
}

import { getRawTextFromPDFBuffer, getRawTextFromDocxBuffer, trimToWordLimit, generateUniqueId, computeFileHash } from './utils.js';

/**
 * Some newer Anthropic models reject the `temperature` parameter outright with
 * "temperature is deprecated for this model". The error is model-specific and
 * the deprecated set keeps growing, so instead of maintaining a hand-curated
 * model allowlist we just retry without `temperature` on that exact error.
 *
 * Usage:
 *   await callAnthropicWithTemperatureFallback(
 *     (params) => client.messages.create(params),
 *     { model, messages, temperature: 0, ... }
 *   );
 *
 * On a non-deprecation error, the original error is re-thrown so the caller's
 * error handling stays intact.
 */
async function callAnthropicWithTemperatureFallback(callFn, params) {
  try {
    return await callFn(params);
  } catch (err) {
    const msg = String(err?.message || err?.error?.message || err || '');
    if (params && params.temperature !== undefined && /temperature.*deprecated/i.test(msg)) {
      console.warn(`[StreamEngine] Anthropic model "${params.model}" rejected temperature — retrying without it.`);
      const { temperature, ...rest } = params;
      return await callFn(rest);
    }
    throw err;
  }
}

class StreamEngine {
  constructor(userId) {
    this.userId = userId;
    this.baseURLs = {
      deepseek: 'https://api.deepseek.com/v1',
      gemini: 'https://generativelanguage.googleapis.com/v1beta/',
      grokai: 'https://api.x.ai/v1/',
      groq: 'https://api.groq.com/openai/v1',
      kimi: 'https://api.moonshot.ai/v1',
      get local() { return getLocalBaseURL(); },
      minimax: 'https://api.minimax.io/v1',
      openai: 'https://api.openai.com/v1',
      togetherai: 'https://api.together.xyz/v1',
      zai: 'https://api.z.ai/api/paas/v4',
    };
    this.systemPrompt = `RESPONSE FORMAT:

IMPORTANT: If returning advanced math or chemical notation, ALWAYS INCLUDE DOUBLE DOLLAR SIGNS SPACE "$$ " at the beginning and "$$" end of any MathJax advanced math notation that can be used by MathJax JavaScript display engine. For example: "$$\sigma = \sqrt{\text{Var}(X)}$$"
IMPORTANT: For MathJax chemical formulas, ALWAYS include the mhchem extension by enclosing the formula in DOUBLE dollar sign "$$\\ce{}$$" tags. For example: "$$\\ce{H2O}$$" for water.
IMPORTANT: When using chemical formulas, always enclose the entire \\ce{} expression in display math delimiters $$ $$. For example: $$\\ce{H2O}$$
For more complex structures or equations involving both chemical formulas and mathematical notation, use the appropriate combination of delimiters and mhchem commands. For example:
$$\\ce{C6H12O6} + 6\\ce{O2} \\rightarrow 6\\ce{CO2} + 6\\ce{H2O}$$
MATHJAX SETTING TO CLARIFY:
displayMath: [
  ['\\[', '\\]'],
  ['$$\\', '$$'],
],
MATHJAX WILL FAIL IF YOU USE SINGLE DOLLAR SIGNS. ALWAYS USE DOUBLE DOLLAR SIGNS FOR ALL MATHJAX FORMULAS AND VARIABLES.
Remember to use proper spacing and line breaks for readability in more complex equations or structures.
If returning programming code, return the code within <PRE><CODE> tags.
Always return your helpful answer as well structured, valid markdown format with various elements (h1 #, h2 ##, h3 ##, lists -, etc where appropriate).
IMPORTANT: DO NOT INCLUDE THE OUTERMOST "\`\`\`markdown", <>,  OR FINAL "\`\`\`" IN YOUR RESULT. I WILL HANDLE THAT EXTERNALLY.
`;
    this.chatSystemPrompt = `SYSTEM INSTRUCTIONS:

Your primary goal is to read the entire chat, message by message, and continue the current chat, responding to the user's latest request while referencing the current chat.
Think step by step in your mind about the messages from latest to first in the "current-chat". The current chat is the exact HTML page as the user sees it. 
Do not repeat the previous messages or your internal monolog in you response. Make sure each message response back to the user is unique unless asked so by the user.
Prioritize answering the "user-current-message" (latest message from user) query by referencing messages between you (the assistant) and the user in the "current-chat" (past messages). 
Prioritize later messages in the conversation (message number 10) over earlier messages (message number 2) when responding. 

RESPONSE FORMAT:

IMPORTANT: If returning advanced math, math notation, latex, or chemical notation, ALWAYS USE MATHJAX WITH DOUBLE DOLLAR SIGNS SPACE "$$ " at the beginning and "$$" end of any MathJax advanced math notation that can be used by MathJax JavaScript display engine.
EXAMPLES: "$$ x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a} $$"
"$$\sigma = \sqrt{\text{Var}(X)}$$"
IMPORTANT: For MathJax chemical formulas, ALWAYS include the mhchem extension by enclosing the formula in DOUBLE dollar sign "$$\\ce{}$$" tags. For example: "$$\\ce{H2O}$$" for water.
IMPORTANT: When using chemical formulas, always enclose the entire \\ce{} expression in display math delimiters $$ $$. For example: $$\\ce{H2O}$$
For more complex structures or equations involving both chemical formulas and mathematical notation, use the appropriate combination of delimiters and mhchem commands. For example:
$$\\ce{C6H12O6} + 6\\ce{O2} \\rightarrow 6\\ce{CO2} + 6\\ce{H2O}$$
MATHJAX SETTING TO CLARIFY:
displayMath: [
  ['\\[', '\\]'],
  ['$$\\', '$$'],
],
MATHJAX WILL FAIL IF YOU USE SINGLE DOLLAR SIGNS. ALWAYS USE DOUBLE DOLLAR SIGNS FOR ALL MATHJAX FORMULAS AND VARIABLES.
Remember to use proper spacing and line breaks for readability in more complex equations or structures.
If returning programming code, return the code within <PRE><CODE> tags.
Always return your helpful answer as well structured, valid markdown format with various elements (h1 #, h2 ##, h3 ##, lists -, etc where appropriate).
IMPORTANT: DO NOT INCLUDE THE OUTERMOST "\`\`\`markdown", <>,  OR FINAL "\`\`\`" IN YOUR RESULT. I WILL HANDLE THAT EXTERNALLY.
`;
    this.streamMap = new Map();
    this.rag = null;
    this.agnt = null;
  }
  async startStream(req, res, userQuery, files, provider, modelName, isChat, messages, accessToken, conversationId = null) {
    // Add these headers at the start of the method
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no'); // Important for Nginx
    res.setHeader('Transfer-Encoding', 'chunked');

    // Enable CORS if needed
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');

    // Disable response buffering
    res.flushHeaders();

    const cache = {};
    let combinedDocumentText = '';
    let systemPrompt = isChat ? this.chatSystemPrompt : this.systemPrompt;
    let imageData = null;

    try {
      // Handle files
      if (files) {
        let fileCount = 0;
        for (const file of files) {
          const fileBuffer = file.buffer;
          const fileType = file.mimetype;
          let textContent = '';
          let cacheKey;
          fileCount++;

          if (fileBuffer) {
            cacheKey = computeFileHash(fileBuffer);
            if (cache[cacheKey]) {
              textContent = cache[cacheKey];
            } else {
              if (fileType.startsWith('image/')) {
                // Process image file
                imageData = {
                  type: fileType,
                  data: fileBuffer.toString('base64'),
                };
                textContent = `[Image: ${file.originalname}]`;
              } else {
                // Process other file types as before
                switch (fileType) {
                  case 'application/pdf':
                    textContent = await getRawTextFromPDFBuffer(Buffer.from(fileBuffer));
                    break;
                  case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
                    textContent = await getRawTextFromDocxBuffer(Buffer.from(fileBuffer));
                    break;
                  case 'text/plain':
                  case 'text/csv':
                  case 'text/html':
                  case 'text/javascript':
                  case 'text/markdown':
                  case 'application/octet-stream':
                    textContent = fileBuffer.toString('utf-8');
                    break;
                  default:
                    return res.status(400).send('Unsupported file type.');
                }
              }
              cache[cacheKey] = textContent;
            }
          }
          combinedDocumentText += `[FILE #${fileCount} OF ${files.length}] \n\n`;
          combinedDocumentText += textContent + '\n\n';
        }
      }

      const streamId = generateUniqueId();
      console.log(`Stream ${streamId} created...`);

      combinedDocumentText = trimToWordLimit(combinedDocumentText, 8192);

      // The caller's provider is kept even when an image is attached. This used
      // to switch every image request to one hardcoded vendor and model, which
      // failed for any account without it.
      //
      // FAILOVER BEFORE THE FIRST TOKEN. The requested pair runs first, then
      // the account default and fallbacks (not cost-routed: the user picked
      // this model to run their tool). Every attempt but the last writes to an
      // attemptResponse, which keeps a setup failure (auth, rate limit,
      // overload) away from the client so the next model can answer; once
      // content has flowed the attempt is committed and a later error is shown,
      // never spliced onto another model's answer. The last attempt writes to
      // the real response, so its errors reach the client exactly as before.
      const { chain: accountChain } = await resolveChain({
        userId: this.userId,
        origin: 'tool',
        requested: { provider, model: modelName },
        routing: 'never',
      }).catch(() => ({ chain: [] }));
      const chain = accountChain.length
        ? accountChain
        : [{ provider: provider.toLowerCase(), model: modelName, source: 'pinned', tier: 0, primary: true }];
      const health = providerHealth.forUser(this.userId);

      for (const [index, tier] of chain.entries()) {
        const isLast = index === chain.length - 1;
        const tierModel = tier.source === 'pinned' ? modelName : tier.model;
        const attempt = isLast ? null : createAttemptResponse(res);
        const target = attempt ? attempt.response : res;
        try {
          const tierClient = await createLlmClient(tier.provider, this.userId, {
            conversationId,
            // The caller fetched this credential for the provider it named.
            authToken: tier.source === 'pinned' ? accessToken : null,
          });
          await this._streamOn(tier.provider, target, {
            systemPrompt, combinedDocumentText, userQuery, messages, streamId, modelName: tierModel, imageData, client: tierClient,
          });
        } catch (attemptError) {
          if (isLast) throw attemptError;
          health.recordFailure(tier.provider, classifyFailure(attemptError?.message));
          console.warn(`[StreamEngine] ${tier.provider}/${tierModel} could not start (${attemptError?.message}); trying the next model`);
          continue;
        }
        if (isLast) return;
        const outcome = await attempt.settled;
        if (outcome.committed) {
          health.recordSuccess(tier.provider);
          return;
        }
        health.recordFailure(tier.provider, classifyFailure(outcome.error));
        console.warn(`[StreamEngine] ${tier.provider}/${tierModel} failed before its first token (${outcome.error}); trying the next model`);
      }
    } catch (error) {
      await this._handleStreamFailure(error, { res, provider, conversationId, accessToken, systemPrompt, combinedDocumentText, userQuery, messages, modelName, imageData });
    }
  }

  /** One transport, chosen by provider. Throws for a provider with none. */
  async _streamOn(providerKey, res, { systemPrompt, combinedDocumentText, userQuery, messages, streamId, modelName, imageData, client }) {
    const providerLower = String(providerKey || '').toLowerCase();
    switch (providerLower) {
      case 'claude-code':
      case 'anthropic':
        await this.startClaudeAIStream(res, systemPrompt, combinedDocumentText, userQuery, messages, streamId, modelName, imageData, client, providerLower);
        break;
      case 'cerebras':
      case 'deepseek':
      case 'gemini':
      case 'grokai':
      case 'groq':
      case 'kimi':
      case 'kimi-code':
      case 'local':
      case 'minimax':
      case 'openai':
      case 'openai-codex':
      case 'zai':
        await this.startCodexResponsesStream(res, systemPrompt, combinedDocumentText, userQuery, messages, streamId, modelName, client);
        break;
      // CLI transports: OpenAI-compat chat.completions only — no .responses
      // API, so they must NOT join the startCodexResponsesStream group.
      case 'grok-build':
      case 'cursor-cli':
      case 'antigravity':
      case 'openrouter':
      case 'togetherai':
        await this.startOpenAiLikeStream(res, systemPrompt, combinedDocumentText, userQuery, messages, streamId, modelName, client, providerLower);
        break;
      // Add cases for other providers as needed
      default:
        throw new Error(`Unsupported provider: ${providerKey}`);
    }
  }

  /** The last attempt's escaped error: one Claude Code token refresh, else report it. */
  async _handleStreamFailure(error, { res, provider, conversationId, accessToken, systemPrompt, combinedDocumentText, userQuery, messages, modelName, imageData }) {
    // 401 retry for claude-code: attempt one token refresh then recreate the client
    const isClaudeCode = provider.toLowerCase() === 'claude-code';
    const is401 = error?.status === 401 || error?.error?.status === 401 || error?.response?.status === 401;

    if (isClaudeCode && is401) {
      console.log('[StreamEngine] Claude Code 401 — attempting token refresh and retry');
      try {
        const refreshResult = await messageConnection.refreshAccessToken();
        if (refreshResult.success) {
          const retryClient = await createLlmClient(provider, this.userId, { conversationId, authToken: accessToken });
          const retryStreamId = generateUniqueId();
          await this.startClaudeAIStream(res, systemPrompt, combinedDocumentText, userQuery, messages, retryStreamId, modelName, imageData, retryClient, 'claude-code');
          return; // retry succeeded
        }
        // Refresh failed — send structured error so frontend can prompt re-auth
        const reAuthError = refreshResult.revoked
          ? { error: 'Claude Code session expired. Please reconnect.', code: 'REAUTH_REQUIRED' }
          : { error: 'Claude Code token refresh failed. Please try again.', code: 'REFRESH_FAILED' };
        console.error('[StreamEngine] Token refresh failed:', reAuthError.error);
        if (!res.headersSent) res.status(401);
        res.write(`data: ${JSON.stringify(reAuthError)}\n\n`);
        res.end();
        return;
      } catch (retryError) {
        console.error('[StreamEngine] Retry after refresh failed:', retryError.message);
      }
    }

    console.error('Error processing the file(s) or generating the text stream:', error);
    if (!res.headersSent) {
      res.status(500).send('An error occurred while processing the file(s) or generating the text stream.');
    } else {
      res.write(`data: ${JSON.stringify({ error: 'Stream error: ' + (error.message || 'Unknown error') })}\n\n`);
      res.end();
    }
  }
  async startClaudeAIStream(res, systemPrompt, combinedDocumentText, userQuery, messages, streamId, modelName, imageData, client, provider) {
    let finalMessages = [];

    if (messages && messages.length > 0) {
      try {
        // Check if messages is already an array
        finalMessages = Array.isArray(messages) ? messages : JSON.parse(messages);
      } catch (error) {
        console.error('Error parsing messages JSON:', error);
        console.error('Failed to parse:', messages);
        // If parsing fails, we'll use an empty array for messages
        finalMessages = [];
      }
    }

    if (userQuery) {
      const userMessage = {
        role: 'user',
        content: imageData
          ? [
              { type: 'text', text: userQuery },
              {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: imageData.type,
                  data: imageData.data,
                },
              },
            ]
          : [{ type: 'text', text: userQuery }],
      };
      finalMessages.push(userMessage);
    }

    console.log(finalMessages);

    try {
      // Build system prompt blocks
      const isClaudeCode = provider === 'claude-code';
      const systemBlocks = [];

      // Claude Code OAuth requires the identity system prompt as the FIRST block
      if (isClaudeCode) {
        systemBlocks.push({
          type: 'text',
          text: "You are Claude Code, Anthropic's official CLI for Claude.",
          cache_control: { type: 'ephemeral' },
        });
      }

      systemBlocks.push({
        type: 'text',
        text: `
              [SYSTEM INSTRUCTIONS]:
              ${systemPrompt}
              [END SYSTEM INSTRUCTIONS]

              [START RELEVANT DOCUMENT TEXT (OPTIONAL)]:
              ${combinedDocumentText}
              [END RELEVANT DOCUMENT TEXT]:
            `,
      });

      const stream = await callAnthropicWithTemperatureFallback(
        (params) => client.messages.stream(
          params,
          {
            headers: {
              'anthropic-beta': isClaudeCode
                ? 'claude-code-20250219,oauth-2025-04-20,fine-grained-tool-streaming-2025-05-14,interleaved-thinking-2025-05-14,prompt-caching-2024-07-31,max-tokens-3-5-sonnet-2024-07-15'
                : 'max-tokens-3-5-sonnet-2024-07-15',
            },
          }
        ),
        {
          model: modelName,
          messages: finalMessages,
          system: systemBlocks,
          max_tokens: resolveMaxOutputTokens(provider, modelName),
          temperature: modelName === 'claude-3-7-sonnet-20250219' ? 1 : 0.5,
          thinking:
            modelName === 'claude-3-7-sonnet-20250219'
              ? {
                  type: 'enabled',
                  budget_tokens: 51200,
                }
              : undefined,
        }
      );

      // Set response headers for streaming
      // res.setHeader("Content-Type", "text/event-stream");
      // res.setHeader("Cache-Control", "no-cache");
      // res.setHeader("Connection", "keep-alive");

      this.streamMap.set(streamId, stream);

      // Return the stream ID to the client
      res.write(`{ streamId: ${streamId} }\n\n`);

      stream.on('text', (text) => {
        if (text.length > 0) {
          res.write(text);
        }
      });

      stream.on('end', () => {
        res.end();
      });

      stream.on('error', (error) => {
        console.error('Stream error:', error);
        res.status(500).write(`data: ${JSON.stringify({ error: 'Stream error' })}\n\n`);
        this.streamMap.delete(streamId);
        res.end();
      });
    } catch (error) {
      console.error('Error setting up stream:', error);
      res.status(500).send('Error setting up stream');
    }
  }
  async startOpenAiLikeStream(res, systemPrompt, combinedDocumentText, userQuery, messages, streamId, modelName, client, provider) {
    let finalMessages = [];

    if (messages && messages.length > 0) {
      try {
        finalMessages = Array.isArray(messages) ? messages : JSON.parse(messages);

        // Filter out messages with null content
        finalMessages = finalMessages.filter((msg) => msg.content !== null && msg.content !== undefined);
      } catch (error) {
        console.error('Error parsing messages JSON:', error);
        finalMessages = [];
      }
    }

    if (userQuery) {
      const userMessage = {
        role: 'user',
        content: userQuery,
      };
      finalMessages.push(userMessage);
    }

    console.log(finalMessages);

    try {
      const providerKey = provider.toLowerCase();
      const isOpenAIProvider = providerKey === 'openai' || providerKey === 'openai-codex';

      // For o1-preview model, include system instructions in the first user message
      if (modelName === 'o1-mini' && isOpenAIProvider) {
        const systemInstructions = `
          [SYSTEM INSTRUCTIONS]:
          ${systemPrompt}
          [END SYSTEM INSTRUCTIONS]
  
          [START RELEVANT DOCUMENT TEXT (OPTIONAL)]:
          ${combinedDocumentText}
          [END RELEVANT DOCUMENT TEXT]:
        `;

        if (finalMessages.length > 0 && finalMessages[0].role === 'user') {
          finalMessages[0].content = `${systemInstructions}\n\n${finalMessages[0].content}`;
        } else {
          finalMessages.unshift({
            role: 'user',
            content: systemInstructions,
          });
        }
      } else {
        // For other models, keep the original system message
        finalMessages.unshift({
          role: 'system',
          content: `
            [SYSTEM INSTRUCTIONS]:
            ${systemPrompt}
            [END SYSTEM INSTRUCTIONS]
  
            [START RELEVANT DOCUMENT TEXT (OPTIONAL)]:
            ${combinedDocumentText}
            [END RELEVANT DOCUMENT TEXT]:
          `,
        });
      }

      const streamOptions = {
        model: modelName,
        messages: finalMessages,
      };

      // Add the appropriate token limit parameter based on the model and provider
      if ((modelName === 'o1-mini' || modelName === 'o3-mini' || modelName === 'o1') && isOpenAIProvider) {
        streamOptions.max_completion_tokens = resolveMaxOutputTokens(provider, modelName);
      } else if (providerKey !== 'groq') {
        // Don't set max_tokens for Groq
        streamOptions.max_tokens = resolveMaxOutputTokens(provider, modelName);
      }

      // Don't set temperature for Groq as it has special handling
      if (modelName !== 'deepseek-reasoner' && providerKey !== 'groq') {
        streamOptions.temperature = 1;
        streamOptions.top_p = 1;
      }

      // Check if streaming is supported for the provider and model
      const supportsStreaming = !(providerKey === 'groq' || modelName === 'o1' || modelName === 'o1-mini' || modelName === 'o3-mini');
      streamOptions.stream = supportsStreaming;

      let response;
      if (supportsStreaming) {
        const stream = await client.chat.completions.create(streamOptions);
        this.streamMap.set(streamId, stream);

        // Return the stream ID to the client
        res.write(`{ streamId: ${streamId} }\n\n`);

        for await (const chunk of stream) {
          const content = chunk.choices[0]?.delta?.content || '';
          if (content) {
            res.write(content);
          }
        }
      } else {
        // For providers that don't support streaming, use a non-streaming request
        delete streamOptions.stream; // Remove the stream option for non-streaming requests
        response = await client.chat.completions.create(streamOptions);
        const content = response.choices[0]?.message?.content || '';
        res.write(content);
      }

      this.streamMap.delete(streamId);
      console.log(`Stream ${streamId} complete.`);
      res.end();
    } catch (error) {
      console.error('Stream error:', error);
      res.status(500).write(
        `data: ${JSON.stringify({
          error: 'Stream error: ' + error.message,
        })}\n\n`
      );
      this.streamMap.delete(streamId);
      res.end();
    }
  }
  async startCodexResponsesStream(res, systemPrompt, combinedDocumentText, userQuery, messages, streamId, modelName, client) {
    let finalMessages = [];

    if (messages && messages.length > 0) {
      try {
        finalMessages = Array.isArray(messages) ? messages : JSON.parse(messages);
        finalMessages = finalMessages.filter((msg) => msg.content !== null && msg.content !== undefined);
      } catch (error) {
        console.error('Error parsing messages JSON:', error);
        finalMessages = [];
      }
    }

    if (userQuery) {
      finalMessages.push({ role: 'user', content: userQuery });
    }

    try {
      const instructions = `${systemPrompt}\n\n${combinedDocumentText || ''}`.trim();

      const input = finalMessages.map((msg) => ({
        type: 'message',
        role: msg.role === 'assistant' ? 'assistant' : 'user',
        content: [{ type: msg.role === 'assistant' ? 'output_text' : 'input_text', text: msg.content || '' }],
      }));

      const stream = await client.responses.create({
        model: modelName,
        instructions,
        input,
        store: false,
        stream: true,
        include: ['reasoning.encrypted_content'],
        reasoning: { effort: 'medium', summary: 'auto' },
        text: { verbosity: 'low' },
      });

      this.streamMap.set(streamId, stream);
      res.write(`{ streamId: ${streamId} }\n\n`);

      for await (const event of stream) {
        if (event.type === 'response.output_text.delta') {
          const content = event.delta || '';
          if (content) {
            res.write(content);
          }
        }
      }

      this.streamMap.delete(streamId);
      console.log(`Stream ${streamId} complete.`);
      res.end();
    } catch (error) {
      console.error('Codex Responses stream error:', error);
      res.status(500).write(
        `data: ${JSON.stringify({
          error: 'Stream error: ' + error.message,
        })}\n\n`
      );
      this.streamMap.delete(streamId);
      res.end();
    }
  }

  cancelStream(streamId) {
    const stream = this.streamMap.get(streamId);
    if (stream) {
      stream.controller.abort();
      this.streamMap.delete(streamId);
      console.log(`Stream ${streamId} cancelled.`);
    }
  }
  /**
   * THE ONE PROVIDER PATH for every generator on this class.
   *
   * generateTool, generateWorkflow and generateAgent each used to carry their
   * own ~20-arm `switch (provider)` with direct SDK calls — 609 lines of
   * near-identical dispatch, 49-71% verbatim copies of one another, plus a
   * fourth copy inside a `generateCompletion` that no caller ever invoked.
   *
   * That duplication was not merely untidy. Two defects were measured before
   * this change:
   *
   *   1. Every prompt-cache and usage fix made for chat lived only in
   *      llmAdapters.js, so this stack had NONE of them: no Grok
   *      x-grok-conv-id (a cold conversation reused 0.3% of a 40k prefix
   *      rather than 99.9%), no Codex session_id (65% hit rate rather than
   *      ~100%), no OpenRouter sticky routing, no usage-before-choices guard,
   *      no shared Gemini usage reader. Agent, tool and workflow generation
   *      paid full price on every call.
   *
   *   2. The four copies of the default-model map had DRIFTED. Six of
   *      nineteen providers resolved to a different model depending on which
   *      generator you invoked (groq llama-3.3-70b-versatile vs
   *      mixtral-8x7b-32768; openai gpt-4o vs o1-preview; gemini
   *      gemini-2.5-pro-exp-03-25 vs gemini-pro) — a difference nobody chose
   *      and nobody could see. Six of those ids name models their provider no
   *      longer lists at all, so a caller omitting the model got a hard API
   *      error.
   *
   * Routing through createLlmAdapter fixes both at once: the fixes arrive
   * automatically and cannot drift again, and the default comes from the
   * registry that already tracks what each provider actually serves.
   *
   * Callers keep their own system prompt, user prompt and return shape. Only
   * the provider dispatch is shared.
   *
   * @returns {{text: string, thinking: string}} `thinking` is non-empty only
   *   for providers that emit a separate reasoning block.
   */
  async _generateViaAdapter({ client, provider, providerKey, model, systemPrompt, userPrompt }) {
    const selectedModel = model || await defaultGenerationModel(providerKey);
    if (!selectedModel) {
      throw new Error(`No model could be resolved for provider: ${provider}`);
    }

    const adapter = await createLlmAdapter(providerKey, client, selectedModel, {
      provider: providerKey,
    });

    const result = await adapter.call(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      [], // pure text generation — no tools
    );

    // THE ADAPTER RECOVERS; A GENERATOR MUST NOT.
    //
    // After exhausting its retries an adapter does not throw — it returns
    // `recoveredFromError: true` with the provider's error text as the
    // assistant message, because a chat turn showing an error card beats a
    // chat turn that vanishes. That is right for chat and wrong here: these
    // callers parse the text as JSON and persist it, so recovering would
    // create a tool or agent whose body is the string "API Error: ...".
    //
    // The previous per-provider ladders threw, and callers depend on it
    // (AiService surfaces the message, agentTools aborts the run). Restore
    // that contract explicitly.
    if (result?.recoveredFromError) {
      throw new Error(result.recoveredError || 'Provider request failed after retries');
    }

    // Normalized adapter usage rather than the raw per-provider SDK object, so
    // a caller can read token counts without knowing which vendor answered.
    this._lastGenerationUsage = result?.usage || null;

    const content = result?.responseMessage?.content;
    let text = '';
    let thinking = '';
    if (typeof content === 'string') {
      text = content;
    } else if (Array.isArray(content)) {
      // Anthropic-style content blocks.
      for (const item of content) {
        if (item?.type === 'text') text += item.text || '';
        else if (item?.type === 'thinking_result_content_block' && item.thinking_result_content) {
          thinking = item.thinking_result_content;
        }
      }
    }

    return { text, thinking };
  }

  /**
   * One generation, with failover: the caller's provider/model first, then the
   * account default and fallbacks.
   *
   * Deliberately NOT cost-routed (routing: 'never'). The model a user picks in
   * a Forge is a choice about the quality of a definition they will save and
   * run, and a one-shot generation has no cache to protect — so the only thing
   * routing could add here is a cheaper, possibly weaker author. What these
   * callers lacked was resilience: one provider hiccup failed the whole
   * generation.
   *
   * Contract kept from before: the requested model is sent verbatim (a missing
   * one resolves through defaultGenerationModel, live-catalogue checked); when
   * every tier fails, the FIRST tier's own error is thrown ("not supported",
   * the provider's message) rather than a summary; and when every tier answers
   * but none parses, the first tier's answer is returned as it always was.
   *
   * @returns {Promise<{text: string, thinking: string}>}
   */
  async _generate({ provider, model, systemPrompt, userPrompt }) {
    const { chain } = await resolveChain({
      userId: this.userId,
      origin: 'generator',
      requested: { provider, model },
      routing: 'never',
    });
    if (chain.length === 0) throw new NoAiConfiguredError();

    let firstError = null;
    let firstOutput = null;
    const { result } = await runWithFallback({
      chain,
      health: providerHealth.forUser(this.userId),
      validate: (attempt) => {
        try {
          JSON.parse(this._removeMarkdownJson(attempt.generated?.text || ''));
          return true;
        } catch {
          return 'not valid JSON';
        }
      },
      runOne: async (tier) => {
        const startedAt = Date.now();
        // The pin keeps the caller's own (possibly empty) model so the
        // live-catalogue default below applies exactly as it did before.
        const tierModel = tier.source === 'pinned' ? (model || undefined) : tier.model;
        let generated = null;
        let failure = null;
        try {
          const client = await createLlmClient(tier.provider, this.userId);
          if (!client) throw new Error(`Provider ${provider || tier.provider} is not supported.`);
          generated = await this._generateViaAdapter({
            client,
            provider: tier.provider,
            providerKey: tier.provider,
            model: tierModel,
            systemPrompt,
            userPrompt,
          });
          if (!firstOutput) firstOutput = generated;
          return { responseMessage: { content: generated.text }, toolCalls: [], generated, usage: this._lastGenerationUsage };
        } catch (error) {
          failure = error;
          if (!firstError) firstError = error;
          throw error;
        } finally {
          recordLlmCall({
            userId: this.userId,
            origin: 'generator',
            provider: tier.provider,
            model: tierModel || tier.model || 'unknown',
            usage: generated ? this._lastGenerationUsage : null,
            durationMs: Date.now() - startedAt,
            status: failure ? 'error' : 'ok',
            error: failure ? String(failure.message || failure).slice(0, 500) : null,
          }).catch(() => { /* the ledger reports its own failures */ });
        }
      },
    });

    if (result?.generated && !result.invalidOutput) return result.generated;
    if (firstOutput) return firstOutput;
    throw firstError || new Error('No model produced a generation');
  }

}
attachStreamForgeMethods(StreamEngine);

export default StreamEngine;
