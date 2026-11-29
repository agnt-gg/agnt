import { createLlmClient } from '../../../services/ai/LlmService.js';
import { createLlmAdapter } from '../../../services/ai/kernel/llmAdapters.js';
import { getProviderConfig, resolveMaxOutputTokens, buildBaseURLs } from '../../../services/ai/providerConfigs.js';
import { usageTotals } from '../../../services/ai/kernel/conversationCompaction.js';

export function attachGenerateAiLlmTextMethods(TargetClass, { providerDefaultModel, countedUsage, BASE_URLS, OpenAI }) {
  class TextMethods {
    async generateWithAnthropic(params) {
      // claude-code and anthropic — the only providers PROVIDER_ROUTES sends
      // here — use the SAME createLlmClient + createLlmAdapter + adapter.call()
      // path the orchestrator chat uses. The adapter handles the billing header
      // block, cache_control, model-specific max_tokens, and retries.
      const provider = params.provider.toLowerCase();
      const client = await createLlmClient(provider, params.userId);
      const model = params.model || providerDefaultModel(provider);
      if (!model) throw new Error(`No model could be resolved for provider: ${provider}`);
      const adapter = await createLlmAdapter(provider, client, model);
  
      // Build user message content (text + optional image) in Anthropic format.
      const userContent = [{ type: 'text', text: params.prompt }];
      const imageData = this.processImageData(params);
      if (imageData) {
        userContent.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: imageData.mimeType,
            data: imageData.base64Data,
          },
        });
      }
  
      const result = await adapter.call([{ role: 'user', content: userContent }], []);
  
      // Extract text from Anthropic content blocks
      const responseContent = result?.responseMessage?.content;
      const textBlock = Array.isArray(responseContent)
        ? responseContent.find((b) => b.type === 'text')
        : null;
  
      return { generatedText: textBlock?.text || '', ...countedUsage(result?.usage) };
    }
  
    async generateWithCodex(params) {
      // Codex uses OAuth + a custom ChatGPT backend (chatgpt.com/backend-api/codex)
      // and only exposes /responses, not /chat/completions. Constructing a raw OpenAI
      // SDK client here would miss the OAuth token, the ChatGPT-Account-ID header, and
      // would call the wrong endpoint. Delegate to the same createLlmClient +
      // createLlmAdapter path the orchestrator chat uses.
      const provider = 'openai-codex';
      if (!params.model) {
        throw new Error('Codex provider requires an explicit model in the workflow node configuration (no defaultModel fallback).');
      }
      const client = await createLlmClient(provider, params.userId);
      const adapter = await createLlmAdapter(provider, client, params.model);
  
      // Vision: the Responses API needs input_image blocks, which the adapter
      // builds from context.imageData. Previously this method accepted an image
      // argument and never used it, so analyze_image asked Codex to describe a
      // picture it was never sent.
      const imageData = this.processImageData(params);
      const context = imageData
        ? { imageData: [{ type: imageData.mimeType, data: imageData.base64Data }] }
        : {};
  
      const { responseMessage, usage } = await adapter.call(
        [{ role: 'user', content: params.prompt }],
        [],
        context,
      );
  
      let generatedText = '';
      if (typeof responseMessage?.content === 'string') {
        generatedText = responseMessage.content;
      } else if (Array.isArray(responseMessage?.content)) {
        generatedText = responseMessage.content
          .filter((b) => b && (b.type === 'text' || b.type === 'output_text' || typeof b.text === 'string'))
          .map((b) => b.text || '')
          .join('');
      }
  
      return { generatedText, ...countedUsage(usage) };
    }
  
    /**
     * Shared path for providers whose client MUST come from createLlmClient:
     * custom baseURL, a spoofed CLI User-Agent, OAuth, or an encrypting
     * transport (Chutes' E2EE fetch). Building a raw OpenAI SDK client for
     * these silently targets api.openai.com and/or bypasses encryption.
     *
     * Images are sent as an OpenAI-style multimodal content array with the
     * image part FIRST, which is the shape Kimi documents; a serialised-string
     * array is explicitly unsupported.
     * https://platform.kimi.ai/docs/guide/use-kimi-vision-model
     */
    async generateWithManagedOpenAiLike(params, { provider }) {
      const client = await createLlmClient(provider, params.userId);
      const model = params.model || providerDefaultModel(provider);
      if (!model) {
        throw new Error(`${provider} requires an explicit model in the node configuration.`);
      }
      const adapter = await createLlmAdapter(provider, client, model);
  
      const imageData = this.processImageData(params);
      const userContent = imageData
        ? [
          { type: 'image_url', image_url: { url: imageData.dataUrl } },
          { type: 'text', text: params.prompt },
        ]
        : params.prompt;
  
      const { responseMessage, usage } = await adapter.call(
        [{ role: 'user', content: userContent }],
        [],
      );
  
      let generatedText = '';
      if (typeof responseMessage?.content === 'string') {
        generatedText = responseMessage.content;
      } else if (Array.isArray(responseMessage?.content)) {
        generatedText = responseMessage.content
          .filter((b) => b && (b.type === 'text' || b.type === 'output_text' || typeof b.text === 'string'))
          .map((b) => b.text || '')
          .join('');
      }
  
      return { generatedText, ...countedUsage(usage) };
    }
  
    async generateWithKimiCode(params) {
      // Kimi Code: custom baseURL (api.kimi.com/coding/v1) + a User-Agent that
      // spoofs kimi-cli + developer->user role mapping. All four Kimi Code
      // models accept image input (verified live against the API).
      return this.generateWithManagedOpenAiLike(params, { provider: 'kimi-code' });
    }
  
    async generateWithChutes(params) {
      // Chutes is E2EE: createLlmClient installs ChutesE2EEFetchTransport, which
      // encrypts the payload. It is also absent from the local PROVIDER_CONFIG
      // map, so the raw-SDK path would resolve baseURL undefined -> api.openai.com.
      return this.generateWithManagedOpenAiLike(params, { provider: 'chutes' });
    }
  
    async generateWithOpenAiLike(params) {
      const providerKey = params.provider.toLowerCase();
      const sharedConfig = getProviderConfig(providerKey);
      const defaultHeaders = sharedConfig?.sdkOptions?.defaultHeaders;
      // Local is routed per request to the server that has the model, and may
      // start AGNT's own one (services/localModels); a fixed URL would miss both.
      const endpoint = providerKey === 'local'
        ? (await import('../../../services/localModels/index.js')).localClientOptions()
        : { baseURL: BASE_URLS[providerKey] };
      const openai = new OpenAI({
        apiKey: params.apiKey,
        ...endpoint,
        ...(defaultHeaders ? { defaultHeaders } : {}),
      });
  
      // Handle image data for vision models
      const imageData = this.processImageData(params);
      let messageContent = params.prompt;
  
      if (imageData) {
        // Use array format for content when including images
        messageContent = [
          {
            type: 'text',
            text: params.prompt,
          },
          {
            type: 'image_url',
            image_url: {
              url: imageData.dataUrl,
            },
          },
        ];
      }
  
      const messages = [{ role: 'user', content: messageContent }];
      const currentModel = params.model || providerDefaultModel(providerKey);
      const maxTokens = Number(params.maxTokens) || resolveMaxOutputTokens(providerKey, currentModel);
      // Include "gpt-4o-mini" in the mini models list
      const isMiniModel = ['o1-mini', 'o3-mini', 'gpt-4o-mini'].includes(currentModel) && providerKey === 'openai';
  
      const completionOptions = {
        model: currentModel,
        messages,
      };
  
      // Use max_completion_tokens for mini models, and max_tokens otherwise.
      if (isMiniModel) {
        completionOptions.max_completion_tokens = maxTokens;
      } else {
        completionOptions.max_tokens = maxTokens;
      }
  
      // Only add temperature if supported:
      // - Do not add if the model is mini (which includes "o1-mini", "o3-mini", "gpt-4o-mini")
      // - Or if the model is "deepseek-reasoner" or the provider is "groq"
      if (!isMiniModel && currentModel !== 'deepseek-reasoner' && providerKey !== 'groq') {
        completionOptions.temperature = Number(params.temperature) || 0;
      }
  
      // ROUTED THROUGH THE SHARED ADAPTER.
      //
      // This function serves most of the catalog — groq, deepseek, openrouter,
      // togetherai, grokai, minimax, zai and friends — and used to call
      // `openai.chat.completions.create` itself. That meant the workflow AI node
      // was a third provider implementation alongside the orchestrator and
      // StreamEngine, and it had none of their fixes: no cache affinity, no
      // usage-before-choices guard on the streaming path, no normalized usage,
      // no retry/backoff, and no provider-specific tool-schema handling.
      //
      // The CLIENT is still built here rather than by createLlmClient, on
      // purpose: a workflow node may carry its own `params.apiKey`, and the
      // vault-backed factory has no way to accept one. Keeping construction
      // local preserves bring-your-own-key; routing the CALL through the adapter
      // is what buys the shared behaviour.
      //
      // The node's own max-tokens and temperature rules are preserved verbatim
      // via extraBody, which the adapter merges into the request — including the
      // max_completion_tokens spelling the o-series/mini models require, and the
      // deliberate omission of temperature for models that reject it.
      const adapter = await createLlmAdapter(providerKey, openai, currentModel, {
        provider: providerKey,
        extraBody: {
          ...(isMiniModel
            ? { max_completion_tokens: completionOptions.max_completion_tokens }
            : { max_tokens: completionOptions.max_tokens }),
          ...(completionOptions.temperature !== undefined
            ? { temperature: completionOptions.temperature }
            : {}),
        },
      });
  
      const { responseMessage, usage, recoveredFromError, recoveredError } = await adapter.call(messages, []);
  
      // A workflow node must fail loudly. The adapter recovers from an exhausted
      // retry by returning the provider's error text as the assistant message,
      // which is right for a chat turn and wrong for a node whose output feeds
      // the next step.
      if (recoveredFromError) {
        throw new Error(recoveredError || 'Provider request failed after retries');
      }
  
      let content = '';
      if (typeof responseMessage?.content === 'string') {
        content = responseMessage.content;
      } else if (Array.isArray(responseMessage?.content)) {
        content = responseMessage.content
          .filter((b) => b && (b.type === 'text' || b.type === 'output_text' || typeof b.text === 'string'))
          .map((b) => b.text || '')
          .join('');
      }
  
      const counted = countedUsage(usage);
      return {
        generatedText: content,
        ...counted,
        // Unchanged: the provider's own total wins when it reports one.
        tokenCount: usage?.total_tokens || counted.tokenCount || null,
      };
    }
  
  }
  for (const name of Object.getOwnPropertyNames(TextMethods.prototype)) {
    if (name === 'constructor') continue;
    TargetClass.prototype[name] = TextMethods.prototype[name];
  }
}
