import {currentTeamExecution} from '../authorization/TeamExecutionContext.js';
import { createExecutionTelemetry, retainFailureTelemetry } from './executionTelemetry.js';
import { retainFailureReceipts } from '../security/runReceipts.js';
import { createLlmClient } from './LlmService.js';
import { createLlmAdapter } from './kernel/llmAdapters.js';
import { stripProviderIncompatibleTools } from './kernel/providerToolCompat.js';
import { captureComputerImages } from '../computerUse/observationImages.js';
import { mapOrderedComputerCalls } from '../computerUse/operationQueue.js';
import { requirePort } from '../../utils/runtimePorts.js';

import { manageContext } from './kernel/contextManager.js';
import { recordLlmCall } from '../execution/LedgerRecorder.js';
import { raceWithAbort, isCancellationError } from '../../utils/abortUtils.js';
import { runWithFallback } from './ProviderFallback.js';
import { providerHealth } from './providerHealth.js';
import {
  sanitizeOrphanToolCalls,
  sanitizeUnexpectedToolResults,
  sanitizeEmptyAssistantMessages,
} from '../../utils/shared/messageSanitizers.js';
import { appendTextAfterToolResults } from '../../utils/shared/turnContinuity.js';
import { messageText } from '../../utils/shared/messageText.js';
import crypto from 'crypto';

/** Discovery bookkeeping belongs to one invocation, not a reused agent context. */
// Additive result fields when an adapter answered with a formatted error
// notice (recoveredFromError) instead of a model reply; {} otherwise.
function recoveredFailure(response) {
  return response?.recoveredFromError === true
    ? { recoveredFromError: true, recoveredError: response.recoveredError || 'Provider error' }
    : {};
}

/**
 * The tiers to try, in order: the caller's chain when it names any usable
 * tier, else the one provider/model the caller named (no failover).
 */
function providerChainFor(chain, provider, model) {
  const tiers = (Array.isArray(chain) ? chain : [])
    .filter((tier) => tier && typeof tier.provider === 'string' && tier.provider.trim() && tier.model);
  if (tiers.length === 0) return [{ provider, model, tier: 0, primary: true }];
  return tiers.map((tier, index) => ({ provider: tier.provider, model: tier.model, tier: index, primary: index === 0 }));
}

/** Remove the tools any of these providers refuses, so every tier can take the list. */
function toolsAcceptedBy(providers, schemas) {
  return [].concat(providers).reduce((list, provider) => stripProviderIncompatibleTools(list, provider), schemas);
}

function isolateToolContext(context, toolSchemas) {
  const isolated = { ...context, toolSchemas };
  for (const key of ['_requestedToolCategories', '_loadedToolNames', '_loadedToolGroups']) {
    isolated[key] = new Set(context[key] || []);
  }
  for (const key of ['_toolCeiling', 'enabledTools']) {
    if (context[key] instanceof Set) isolated[key] = new Set(context[key]);
  }
  for (const key of ['_pinnedToolNames', '_toolOrder']) {
    if (Array.isArray(context[key])) isolated[key] = [...context[key]];
  }
  return isolated;
}

/**
 * discover_tools queues categories on the execution context. Consume them before
 * budgeting/sending the next request, including on the goal and run_agent paths.
 * Keep the existing prefix stable; reuse the registry's category selection and
 * provider filter rather than maintaining another tool catalog here.
 */
async function loadRequestedTools(context, toolSchemas, providers, userId) {
  const pending = context._requestedToolCategories;
  if (currentTeamExecution()) return;
  if (!(pending instanceof Set) || pending.size === 0) return;

  const categories = new Set(pending);
  // A failed registry lookup must not turn 'available next response' into a
  // silent no-op. Let the caller report the failure; do not call the model again
  // with a stale tool list or mark the failed categories as loaded.
  const schemas = await requirePort('orchestrator.tools').getAvailableToolSchemas({ userId, asyncEnabled: context.asyncEnabled !== false });
  const ceiling = context._toolCeiling instanceof Set
    ? context._toolCeiling
    : (context.enabledTools instanceof Set ? context.enabledTools : null);
  const candidates = requirePort('orchestrator.getToolsForCategories')(schemas, categories)
    .filter((schema) => !ceiling || ceiling.has(schema.function?.name));
  const admitted = toolsAcceptedBy(providers, candidates);
  const names = new Set(toolSchemas.map((schema) => schema.function.name));
  for (const schema of admitted) {
    const name = schema.function?.name;
    if (!name) continue;
    context._loadedToolNames.add(name);
    if (names.has(name)) continue;
    names.add(name);
    toolSchemas.push(schema);
    for (const key of ['_pinnedToolNames', '_toolOrder']) {
      if (Array.isArray(context[key]) && !context[key].includes(name)) context[key].push(name);
    }
  }
  for (const category of categories) {
    context._loadedToolGroups.add(category);
    pending.delete(category);
  }
}

// Callers that import the executor for this helper keep working; it lives in utils/shared.
export { messageText };

/**
 * Core LLM execution service that handles tool calling and streaming
 * Used by both OrchestratorService and TaskOrchestrator to avoid duplication
 *
 * Features:
 * - Token usage tracking
 * - Performance metrics
 * - Response caching
 * - Automatic context management
 */
class LlmExecutionService {
  constructor() {
    // Performance metrics storage
    this.metrics = {
      totalCalls: 0,
      totalTokens: 0,
      totalToolCalls: 0,
      averageResponseTime: 0,
      callsByProvider: {},
      callsByModel: {},
    };

    // Simple in-memory cache (can be replaced with Redis in production)
    this.cache = new Map();
    this.cacheEnabled = true;
    this.cacheTTL = 3600000; // 1 hour in milliseconds
    this.maxCacheSize = 1000; // Maximum number of cached responses
  }
  _generateCacheKey(config) {
    const { provider, model, messages, toolSchemas } = config;
    const cacheData = {
      provider,
      model,
      messages: messages.map((m) => ({ role: m.role, content: m.content })),
      tools: toolSchemas.map((t) => t.function.name).sort(),
    };
    const scope=currentTeamExecution()?.scopeId||config.userId;
    return crypto.createHash('sha256').update(JSON.stringify({scope,...cacheData})).digest('hex');
  }
  _getCachedResponse(cacheKey) {
    if (!this.cacheEnabled) return null;

    const cached = this.cache.get(cacheKey);
    if (!cached) return null;

    const now = Date.now();
    if (now - cached.timestamp > this.cacheTTL) {
      this.cache.delete(cacheKey);
      return null;
    }

    console.log(`[LlmExecutionService] Cache hit for key: ${cacheKey.substring(0, 16)}...`);
    return cached.response;
  }
  _setCachedResponse(cacheKey, response) {
    if (!this.cacheEnabled) return;

    // Implement simple LRU by removing oldest entries if cache is full
    if (this.cache.size >= this.maxCacheSize) {
      const firstKey = this.cache.keys().next().value;
      this.cache.delete(firstKey);
    }

    this.cache.set(cacheKey, {
      response: JSON.parse(JSON.stringify(response)), // Deep clone
      timestamp: Date.now(),
    });
  }
  _updateMetrics(provider, model, executionTime, tokenCount, toolCallCount) {
    this.metrics.totalCalls++;
    this.metrics.totalTokens += tokenCount || 0;
    this.metrics.totalToolCalls += toolCallCount || 0;

    // Update average response time
    const prevAvg = this.metrics.averageResponseTime;
    const totalCalls = this.metrics.totalCalls;
    this.metrics.averageResponseTime = (prevAvg * (totalCalls - 1) + executionTime) / totalCalls;

    // Track by provider
    if (!this.metrics.callsByProvider[provider]) {
      this.metrics.callsByProvider[provider] = { count: 0, tokens: 0 };
    }
    this.metrics.callsByProvider[provider].count++;
    this.metrics.callsByProvider[provider].tokens += tokenCount || 0;

    // Track by model
    if (!this.metrics.callsByModel[model]) {
      this.metrics.callsByModel[model] = { count: 0, tokens: 0 };
    }
    this.metrics.callsByModel[model].count++;
    this.metrics.callsByModel[model].tokens += tokenCount || 0;
  }
  getMetrics() {
    return {
      ...this.metrics,
      cacheSize: this.cache.size,
      cacheHitRate:
        this.metrics.totalCalls > 0 ? (((this.metrics.totalCalls - this.cache.size) / this.metrics.totalCalls) * 100).toFixed(2) + '%' : '0%',
    };
  }
  clearCache() {
    this.cache.clear();
    console.log('[LlmExecutionService] Cache cleared');
  }
  resetMetrics() {
    this.metrics = {
      totalCalls: 0,
      totalTokens: 0,
      totalToolCalls: 0,
      averageResponseTime: 0,
      callsByProvider: {},
      callsByModel: {},
    };
    console.log('[LlmExecutionService] Metrics reset');
  }
  /**
   * Execute LLM with tools (non-streaming)
   * @param {Object} config - Execution configuration
   * @param {string} config.provider - LLM provider (e.g., 'Anthropic', 'openai')
   * @param {string} config.model - Model name
   * @param {string} config.userId - User ID for authentication
   * @param {Array} config.messages - Message history
   * @param {Array} config.toolSchemas - Available tool schemas
   * @param {string} config.systemPrompt - System prompt (optional, will be prepended)
   * @param {Object} config.context - Additional context for tool execution
   * @param {number} config.maxToolRounds - Maximum tool execution rounds (default: 10)
   * @param {AbortSignal} config.signal - Optional abort signal for cooperative cancellation (goal pause/stop)
   * @param {(round: {round:number, toolCalls:Array}) => (string|null|Promise<string|null>)} [config.betweenRounds] -
   *   Called after each tool round's results are in, before the next model call. A non-empty
   *   string it returns is added to the end of the conversation for the model to read, and must
   *   carry its own provenance label.
   * @param {Array<{provider:string, model:string}>} [config.providerChain] - Tiers to try in order
   *   when a call fails (ProviderFallback.runWithFallback). Once a tier answers, later calls in
   *   this execution start from it. Omitted: provider/model only, no failover.
   * @returns {Promise<Object>} { responseMessage, toolExecutions, messages }
   */
  async executeWithTools(config) {
    const telemetry = createExecutionTelemetry();
    const observedReceipts = [];
    try {
      const result = await this._executeWithToolsMeasured({...config, _executionTelemetry:telemetry, _observedReceipts:observedReceipts});
      return {...result,executionTelemetry:telemetry.snapshot('completed'),requestMetrics:telemetry.snapshot('completed').requestMetrics};
    } catch (caught) {
      const error = caught instanceof Error ? caught : new Error('Execution failed');
      const measured = telemetry.snapshot(['AbortError','GoalCancelledError'].includes(error.name) ? 'cancelled' : error.code === 'TASK_CONTEXT_BUDGET' ? 'blocked' : 'failed');
      retainFailureTelemetry(error,measured);
      retainFailureReceipts(error, observedReceipts, measured);
      // Compatibility projection only: it is never read back as host evidence.
      try { error.executionTelemetry = measured; } catch { /* frozen/accessor error */ }
      throw error;
    }
  }

  async _executeWithToolsMeasured(config) {
    const startTime = Date.now();
    const {
      provider, model, userId, messages: inputMessages, toolSchemas = [],
      systemPrompt = null, context = {}, maxToolRounds = 10, signal = null,
      betweenRounds = null,
      // PRD-122 ledger attribution. Optional: a caller that supplies no origin
      // still runs identically, it simply records under 'system'. Making these
      // required would have meant touching every call site in one change.
      ledger = null,
    } = config;

    // Check cache first (only for non-tool calls to avoid stale data)
    const cacheKey = this._generateCacheKey(config);
    const cachedResponse = this._getCachedResponse(cacheKey);
    if (cachedResponse && toolSchemas.length === 0) {
      console.log('[LlmExecutionService] Returning cached response');
      return cachedResponse;
    }

    const chain = providerChainFor(config.providerChain, provider, model);
    const telemetry = config._executionTelemetry;
    // One client+adapter per tier, built when the tier is first tried. The
    // proxy instruments actual adapter requests without changing the shared
    // adapter.
    const conversationId = context?.conversationId || null;
    const adapterOpts = {
      ...(conversationId ? { conversationId } : {}),
      ...(!conversationId && toolSchemas.length === 0 ? { cacheMode: 'none' } : {}),
    };
    const tierRuntimes = new Map();
    const runtimeFor = (tier) => {
      if (!tierRuntimes.has(tier.tier)) {
        tierRuntimes.set(tier.tier, (async () => {
          const client = conversationId
            ? await createLlmClient(tier.provider, userId, { conversationId })
            : await createLlmClient(tier.provider, userId);
          const originalAdapter = Object.keys(adapterOpts).length
            ? await createLlmAdapter(tier.provider, client, tier.model, adapterOpts)
            : await createLlmAdapter(tier.provider, client, tier.model);
          const adapter = new Proxy(originalAdapter, { get(target,key) {
            if (key === 'call' || key === 'callStream') return async (...args) => {
              telemetry.request(args[0],args[1]);
              const response = await target[key](...args);
              telemetry.usage(response?.usage);
              return response;
            };
            const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;
          }});
          return { client, adapter };
        })());
      }
      return tierRuntimes.get(tier.tier);
    };
    // The tier that answered last, and its adapter (which formats the tool
    // results for the calls it made). Later calls start from this tier.
    let serving = chain[0];
    let servingAdapter = null;

    // Prepare messages
    let messages = JSON.parse(JSON.stringify(inputMessages));

    // Add or update system message if provided
    if (systemPrompt) {
      const systemMessageIndex = messages.findIndex((m) => m.role === 'system');
      if (systemMessageIndex !== -1) {
        messages[systemMessageIndex].content = `${systemPrompt}\n\n${messages[systemMessageIndex].content}`;
      } else {
        messages.unshift({ role: 'system', content: systemPrompt });
      }
    }

    // Deduplicate tools by name
    const uniqueToolMap = new Map();
    for (const tool of toolSchemas) {
      if (!uniqueToolMap.has(tool.function.name)) {
        uniqueToolMap.set(tool.function.name, tool);
      }
    }
    // Withhold tools any provider in the chain refuses to accept, so a
    // failover never sends one. Applied BEFORE manageContext so the token
    // budget is computed over the list that is actually sent.
    //
    // These two methods serve the goal-task executor and the run_agent tool.
    // The rule lived in OrchestratorService and not here, so on Claude Code
    // every goal task came back as an API-error string while the chat beside
    // it worked — see services/orchestrator/providerToolCompat.js.
    const chainProviders = [...new Set(chain.map((tier) => tier.provider))];
    const finalToolSchemas = toolsAcceptedBy(chainProviders, Array.from(uniqueToolMap.values()));

    // Apply context management
    const contextResult = manageContext(messages, serving.model, finalToolSchemas, serving.provider);
    messages = contextResult.messages;
    // Guard every outbound history: strip orphan tool_use, unexpected
    // tool_result, and empty assistant turns before the provider sees it.
    messages = sanitizeOrphanToolCalls(messages);
    messages = sanitizeUnexpectedToolResults(messages);
    messages = sanitizeEmptyAssistantMessages(messages);

    // Client, provider and model are the serving tier's, set before each call
    // (tools read them from the context).
    const executionContext = {
      ...isolateToolContext(context, finalToolSchemas),
      computerImages: [],
      llmClient: null,
      userId,
      ...(conversationId ? { conversationId } : {}),
      provider: serving.provider,
      model: serving.model,
      // PRD-051 identity mapping — goal/autonomous loops run as 'agent'
      role: context?.role || 'agent',
    };

    executionContext.abortSignal = signal || context.abortSignal;

    // One model call across the chain, starting at the serving tier. A tier
    // that fails (its adapter's error notice, or a throw) rolls to the next.
    // Pause/stop is never a failure: it propagates as the error it was.
    // When every tier threw, the last error is thrown, as a single tier's
    // would be; otherwise the last adapter result (possibly an error notice)
    // is the answer.
    const callModel = async () => {
      let cancellation = null;
      let lastThrown = null;
      let lastReturned = null;
      const { result, tier } = await runWithFallback({
        chain: chain.slice(chain.indexOf(serving)),
        shouldStop: () => signal?.aborted === true,
        health: providerHealth.forUser(userId),
        onFallback: ({ from, to, reason, recoveredError }) => {
          const why = String(recoveredError || '').replace(/\s+/g, ' ').slice(0, 300);
          console.warn(`[LlmExecutionService] Provider failover: ${from.provider}/${from.model} → ${to.provider}/${to.model} (${reason}${why ? `: ${why}` : ''})`);
        },
        runOne: async (attempt) => {
          try {
            const runtime = await runtimeFor(attempt);
            executionContext.llmClient = runtime.client;
            executionContext.provider = attempt.provider;
            executionContext.model = attempt.model;
            const response = await raceWithAbort(() => runtime.adapter.call(messages, finalToolSchemas, executionContext), signal);
            lastReturned = { response, attempt, runtime };
            return response;
          } catch (error) {
            if (isCancellationError(error)) cancellation = error;
            else lastThrown = error;
            throw error;
          }
        },
      });
      if (cancellation) throw cancellation;
      if (result?._threw && !lastReturned) throw lastThrown;
      const answered = result?._threw ? lastReturned : { response: result, attempt: tier };
      const runtime = await runtimeFor(answered.attempt);
      serving = answered.attempt;
      servingAdapter = runtime.adapter;
      executionContext.llmClient = runtime.client;
      executionContext.provider = serving.provider;
      executionContext.model = serving.model;
      return answered.response;
    };

    // Track accumulated token usage across all LLM calls
    const accumulatedUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

    // Initial LLM call (raced against abort so pause/stop unblocks immediately)
    const initialResponse = await callModel();
    let { responseMessage, toolCalls, usage: initialUsage } = initialResponse;
    // Adapters that exhaust retries return an error notice as assistant text,
    // flagged recoveredFromError. Track the flag for the reply we end on.
    let recovered = recoveredFailure(initialResponse);
    if (initialUsage) {
      accumulatedUsage.inputTokens += initialUsage.prompt_tokens || initialUsage.input_tokens || 0;
      accumulatedUsage.outputTokens += initialUsage.completion_tokens || initialUsage.output_tokens || 0;
      accumulatedUsage.totalTokens += initialUsage.total_tokens || ((initialUsage.prompt_tokens || initialUsage.input_tokens || 0) + (initialUsage.completion_tokens || initialUsage.output_tokens || 0));
    }
    messages.push(responseMessage);

    // Tool execution loop
    let currentRound = 0;
    const allToolExecutions = config._observedReceipts;

    while (toolCalls && toolCalls.length > 0 && currentRound < maxToolRounds) {
      currentRound++;

      const toolPromises = mapOrderedComputerCalls(toolCalls, async (toolCall) => {
        const functionName = toolCall.function.name;
        let functionArgs;

        try {
          functionArgs = JSON.parse(toolCall.function.arguments);
        } catch (parseError) {
          console.error(`Tool argument parsing failed for ${functionName}:`, parseError);
          return {
            tool_call_id: toolCall.id,
            role: 'tool',
            name: functionName,
            content: JSON.stringify({
              success: false,
              error: `Failed to parse tool arguments: ${parseError.message}`,
            }),
          };
        }

        console.log('[LlmExecutionService] Executing tool');

        try {
          telemetry.toolStarted();
          let functionResponse;
          try { functionResponse = await requirePort('orchestrator.tools').executeTool(functionName, functionArgs, null, executionContext); } finally { telemetry.toolFinished(); }
          if (/^computer[-_]input$/.test(functionName)) executionContext.computerImages = [];
          functionResponse = captureComputerImages(functionResponse, functionName, toolCall.id, executionContext);

          // Store execution details
          allToolExecutions.push({
            name: functionName,
            callId: toolCall.id ?? null,
            arguments: functionArgs,
            response: functionResponse,
          });

          return {
            tool_call_id: toolCall.id,
            role: 'tool',
            name: functionName,
            content: functionResponse,
          };
        } catch (error) {
          console.error('[LlmExecutionService] Tool execution failed');

          const errorResponse = JSON.stringify({
            success: false,
            error: 'Tool execution failed',
          });

          allToolExecutions.push({
            name: functionName,
            callId: toolCall.id ?? null,
            arguments: functionArgs,
            response: errorResponse,
            error: 'Tool execution failed',
          });

          return {
            tool_call_id: toolCall.id,
            role: 'tool',
            name: functionName,
            content: errorResponse,
          };
        }
      });

      const toolResponses = await raceWithAbort(Promise.all(toolPromises), signal);
      const formattedToolResponses = servingAdapter.formatToolResults(toolResponses);
      messages.push(...formattedToolResponses);

      if (typeof betweenRounds === 'function') {
        const notice = await betweenRounds({ round: currentRound, toolCalls });
        if (typeof notice === 'string' && notice.trim()) appendTextAfterToolResults(messages, notice);
      }

      await raceWithAbort(() => loadRequestedTools(executionContext, finalToolSchemas, chainProviders, userId), signal);

      // Apply context management before next LLM call
      const loopContextResult = manageContext(messages, serving.model, finalToolSchemas, serving.provider);
      messages = loopContextResult.messages;
      // Guard every outbound history: strip orphan tool_use, unexpected
      // tool_result, and empty assistant turns before the provider sees it.
      messages = sanitizeOrphanToolCalls(messages);
      messages = sanitizeUnexpectedToolResults(messages);
      messages = sanitizeEmptyAssistantMessages(messages);

      // Get next response (raced against abort per attempt: never fires if already aborted)
      const nextResponse = await callModel();
      recovered = recoveredFailure(nextResponse);
      responseMessage = nextResponse.responseMessage;
      toolCalls = nextResponse.toolCalls;
      if (nextResponse.usage) {
        accumulatedUsage.inputTokens += nextResponse.usage.prompt_tokens || nextResponse.usage.input_tokens || 0;
        accumulatedUsage.outputTokens += nextResponse.usage.completion_tokens || nextResponse.usage.output_tokens || 0;
        accumulatedUsage.totalTokens += nextResponse.usage.total_tokens || ((nextResponse.usage.prompt_tokens || nextResponse.usage.input_tokens || 0) + (nextResponse.usage.completion_tokens || nextResponse.usage.output_tokens || 0));
      }

      messages.push(responseMessage);
    }

    if (currentRound >= maxToolRounds) {
      console.warn(`[LlmExecutionService] Maximum tool rounds (${maxToolRounds}) reached`);
    }

    // Extract final content as text. Several adapters (Anthropic, Claude
    // Code) return content blocks; only 'anthropic' was unwrapped, so on
    // Claude Code every goal task's output was an array that downstream text
    // consumers read as "[object Object]" (next-task context, file
    // references, blocker detection, retries).
    const finalContent = messageText(responseMessage?.content);
    // The loop ended with tool calls still pending: the agent was cut off
    // mid-work, and the final message is a request for more tools, not an
    // answer. Callers must be able to tell, and continue the work.
    const toolRoundsExhausted = Boolean(toolCalls && toolCalls.length > 0 && currentRound >= maxToolRounds);

    // Calculate execution time and update metrics (attributed to the tier that answered)
    const executionTime = Date.now() - startTime;
    const actualTokens = accumulatedUsage.totalTokens || contextResult.managedTokens || 0;
    this._updateMetrics(serving.provider, serving.model, executionTime, actualTokens, allToolExecutions.length);

    // PRD-122: persist what we just measured.
    //
    // accumulatedUsage has been correct for a long time — it sums usage across
    // every tool-call round above — but it was discarded when this function
    // returned. Every goal task in AGNT runs through here, so that discard is
    // why an autonomous goal could run 50 iterations and report the cost of
    // judging the work rather than doing it.
    await recordLlmCall({
      userId,
      executionId: ledger?.executionId || null,
      parentExecutionId: ledger?.parentExecutionId || null,
      rootExecutionId: ledger?.rootExecutionId || null,
      origin: ledger?.origin || 'system',
      originId: ledger?.originId || null,
      conversationId: ledger?.conversationId || null,
      provider: serving.provider,
      model: serving.model,
      usage: accumulatedUsage,
      durationMs: executionTime,
    });

    const result = {
      responseMessage,
      content: finalContent,
      toolRoundsExhausted,
      provider: serving.provider,
      model: serving.model,
      toolExecutions: allToolExecutions,
      messages,
      metrics: {
        executionTime,
        estimatedTokens: contextResult.managedTokens || 0,
        toolCallCount: allToolExecutions.length,
      },
      usage: accumulatedUsage.totalTokens > 0 ? accumulatedUsage : undefined,
      ...recovered,
    };

    // Cache the result if no tools were used
    if (toolSchemas.length === 0) {
      this._setCachedResponse(cacheKey, result);
    }

    return result;
  }

  /**
   * Execute LLM with tools (streaming version)
   * @param {Object} config - Same as executeWithTools
   * @param {Function} onChunk - Callback for streaming chunks: (chunk) => void
   * @returns {Promise<Object>} { responseMessage, toolExecutions, messages }
   */
  async executeWithToolsStreaming(config, onChunk) {
    const telemetry = createExecutionTelemetry();
    const observedReceipts = [];
    try {
      const result = await this._executeWithToolsStreamingMeasured({...config, _executionTelemetry:telemetry, _observedReceipts:observedReceipts}, onChunk);
      return {...result,executionTelemetry:telemetry.snapshot('completed'),requestMetrics:telemetry.snapshot('completed').requestMetrics};
    } catch (caught) {
      const error = caught instanceof Error ? caught : new Error('Execution failed');
      const measured = telemetry.snapshot(['AbortError','GoalCancelledError'].includes(error.name) ? 'cancelled' : error.code === 'TASK_CONTEXT_BUDGET' ? 'blocked' : 'failed');
      retainFailureTelemetry(error,measured);
      retainFailureReceipts(error, observedReceipts, measured);
      // Compatibility projection only: it is never read back as host evidence.
      try { error.executionTelemetry = measured; } catch { /* frozen/accessor error */ }
      throw error;
    }
  }

  async _executeWithToolsStreamingMeasured(config, onChunk) {
    const { provider, model, userId, messages: inputMessages, toolSchemas = [], systemPrompt = null, context = {}, maxToolRounds = 10 } = config;

    // Create LLM client and adapter
    const conversationId = context?.conversationId || null;
    const adapterOpts = {
      ...(conversationId ? { conversationId } : {}),
      ...(!conversationId && toolSchemas.length === 0 ? { cacheMode: 'none' } : {}),
    };
    const client = conversationId
      ? await createLlmClient(provider, userId, { conversationId })
      : await createLlmClient(provider, userId);
    const originalAdapter = Object.keys(adapterOpts).length
      ? await createLlmAdapter(provider, client, model, adapterOpts)
      : await createLlmAdapter(provider, client, model);
    // Instrument actual adapter requests without changing the shared adapter.
    const telemetry = config._executionTelemetry;
    const adapter = new Proxy(originalAdapter, { get(target,key) {
      if (key === 'call' || key === 'callStream') return async (...args) => {
        telemetry.request(args[0],args[1]);
        const response = await target[key](...args);
        telemetry.usage(response?.usage);
        return response;
      };
      const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;
    }});

    // Prepare messages
    let messages = JSON.parse(JSON.stringify(inputMessages));

    // Add or update system message if provided
    if (systemPrompt) {
      const systemMessageIndex = messages.findIndex((m) => m.role === 'system');
      if (systemMessageIndex !== -1) {
        messages[systemMessageIndex].content = `${systemPrompt}\n\n${messages[systemMessageIndex].content}`;
      } else {
        messages.unshift({ role: 'system', content: systemPrompt });
      }
    }

    // Deduplicate tools by name
    const uniqueToolMap = new Map();
    for (const tool of toolSchemas) {
      if (!uniqueToolMap.has(tool.function.name)) {
        uniqueToolMap.set(tool.function.name, tool);
      }
    }
    // Withhold tools this provider refuses to accept. Applied BEFORE
    // manageContext so the token budget is computed over the list that is
    // actually sent.
    //
    // These two methods serve the goal-task executor and the run_agent tool.
    // The rule lived in OrchestratorService and not here, so on Claude Code
    // every goal task came back as an API-error string while the chat beside
    // it worked — see services/orchestrator/providerToolCompat.js.
    const finalToolSchemas = stripProviderIncompatibleTools(
      Array.from(uniqueToolMap.values()),
      provider
    );

    // Apply context management
    const contextResult = manageContext(messages, model, finalToolSchemas, provider);
    messages = contextResult.messages;
    // Guard every outbound history: strip orphan tool_use, unexpected
    // tool_result, and empty assistant turns before the provider sees it.
    messages = sanitizeOrphanToolCalls(messages);
    messages = sanitizeUnexpectedToolResults(messages);
    messages = sanitizeEmptyAssistantMessages(messages);

    // Store client in context for tool execution
    const executionContext = {
      ...isolateToolContext(context, finalToolSchemas),
      computerImages: [],
      llmClient: client,
      userId,
      ...(conversationId ? { conversationId } : {}),
      provider,
      model,
      // PRD-051 identity mapping — goal/autonomous loops run as 'agent'
      role: context?.role || 'agent',
    };

    // Initial LLM call with streaming
    const initialResponse = await adapter.callStream(messages, finalToolSchemas, onChunk, executionContext);
    let { responseMessage, toolCalls } = initialResponse;
    let recovered = recoveredFailure(initialResponse);
    messages.push(responseMessage);

    // Tool execution loop
    let currentRound = 0;
    const allToolExecutions = config._observedReceipts;

    while (toolCalls && toolCalls.length > 0 && currentRound < maxToolRounds) {
      currentRound++;

      const toolPromises = mapOrderedComputerCalls(toolCalls, async (toolCall) => {
        const functionName = toolCall.function.name;
        let functionArgs;

        try {
          functionArgs = JSON.parse(toolCall.function.arguments);
        } catch (parseError) {
          console.error(`Tool argument parsing failed for ${functionName}:`, parseError);
          return {
            tool_call_id: toolCall.id,
            role: 'tool',
            name: functionName,
            content: JSON.stringify({
              success: false,
              error: `Failed to parse tool arguments: ${parseError.message}`,
            }),
          };
        }

        console.log('[LlmExecutionService] Executing tool');

        try {
          telemetry.toolStarted();
          let functionResponse;
          try { functionResponse = await requirePort('orchestrator.tools').executeTool(functionName, functionArgs, null, executionContext); } finally { telemetry.toolFinished(); }
          if (/^computer[-_]input$/.test(functionName)) executionContext.computerImages = [];
          functionResponse = captureComputerImages(functionResponse, functionName, toolCall.id, executionContext);

          // Store execution details
          allToolExecutions.push({
            name: functionName,
            callId: toolCall.id ?? null,
            arguments: functionArgs,
            response: functionResponse,
          });

          return {
            tool_call_id: toolCall.id,
            role: 'tool',
            name: functionName,
            content: functionResponse,
          };
        } catch (error) {
          console.error('[LlmExecutionService] Tool execution failed');

          const errorResponse = JSON.stringify({
            success: false,
            error: 'Tool execution failed',
          });

          allToolExecutions.push({
            name: functionName,
            callId: toolCall.id ?? null,
            arguments: functionArgs,
            response: errorResponse,
            error: 'Tool execution failed',
          });

          return {
            tool_call_id: toolCall.id,
            role: 'tool',
            name: functionName,
            content: errorResponse,
          };
        }
      });

      const toolResponses = await Promise.all(toolPromises);
      const formattedToolResponses = adapter.formatToolResults(toolResponses);
      messages.push(...formattedToolResponses);

      await loadRequestedTools(executionContext, finalToolSchemas, provider, userId);

      // Apply context management before next LLM call
      const loopContextResult = manageContext(messages, model, finalToolSchemas, provider);
      messages = loopContextResult.messages;
      // Guard every outbound history: strip orphan tool_use, unexpected
      // tool_result, and empty assistant turns before the provider sees it.
      messages = sanitizeOrphanToolCalls(messages);
      messages = sanitizeUnexpectedToolResults(messages);
      messages = sanitizeEmptyAssistantMessages(messages);

      // Get next response with streaming
      const nextResponse = await adapter.callStream(messages, finalToolSchemas, onChunk, executionContext);
      recovered = recoveredFailure(nextResponse);
      responseMessage = nextResponse.responseMessage;
      toolCalls = nextResponse.toolCalls;

      messages.push(responseMessage);
    }

    if (currentRound >= maxToolRounds) {
      console.warn(`[LlmExecutionService] Maximum tool rounds (${maxToolRounds}) reached`);
    }

    // Extract final content as text. Several adapters (Anthropic, Claude
    // Code) return content blocks; only 'anthropic' was unwrapped, so on
    // Claude Code every goal task's output was an array that downstream text
    // consumers read as "[object Object]" (next-task context, file
    // references, blocker detection, retries).
    const finalContent = messageText(responseMessage?.content);
    // The loop ended with tool calls still pending: the agent was cut off
    // mid-work, and the final message is a request for more tools, not an
    // answer. Callers must be able to tell, and continue the work.
    const toolRoundsExhausted = Boolean(toolCalls && toolCalls.length > 0 && currentRound >= maxToolRounds);

    return {
      responseMessage,
      content: finalContent,
      toolRoundsExhausted,
      toolExecutions: allToolExecutions,
      messages,
      ...recovered,
    };
  }

  /**
   * NOTE: buildAgentSystemPrompt() lived here and was deleted.
   *
   * It was the goal system's private, second agent-prompt builder — a
   * persona line, a workspace path and a flat tool list. It had no skills
   * catalog, no memory, and no platform guidance, so a goal-run agent was a
   * strictly smaller thing than the same agent in chat. That divergence is
   * the mechanism behind issue #64, and leaving a working-looking builder
   * here is an invitation to recreate it.
   *
   * Saved-agent prompts come from ONE place now:
   * orchestrator/agentRuntime.js → buildAgentRuntime().
   */
}

export default new LlmExecutionService();
