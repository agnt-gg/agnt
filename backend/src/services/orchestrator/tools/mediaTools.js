import { withToolActor, currentToolActor, hostedToolBoundaryRequired } from '../../security/toolRunAuthority.js';
import { randomUUID } from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import AGNT from '../../../libs/agnt2.js';
import { getProvidersWithCapability } from '../../ai/providerConfigs.js';
import { getImageGenProviders } from '../../ai/ProviderRegistry.js';
import jwt from 'jsonwebtoken';
import { saveBase64Image, findImageFile, getImagesDir } from '../../ImageStorage.js';
import { resolveAccountAi, resolveAccountImageProvider } from '../../ai/accountAi.js';
import { antigravitySubscriptionSignedIn } from '../../ai/antigravityAcp/antigravityImageTransport.js';
import { isSubscriptionFirstProvider, chatGptSubscriptionSignedIn } from '../../images/subscriptionFirstImage.js';



/**
 * Providers that can generate images, from the registry.
 *
 * Computed once at module load so the tool SCHEMA the model sees and the
 * runtime check in the handler cannot disagree. They previously did: the enum
 * offered 'openai-codex', which supportsImageGeneration() denies, so the model
 * could pick a provider that was guaranteed to be rejected — and the tool
 * description advertised it in prose too.
 */
const IMAGE_GEN_PROVIDER_KEYS = getImageGenProviders().map((p) => p.provider);

/**
 * Pick the default provider and fallback when generate_image is called without
 * naming a provider. Prefers active subscriptions (Antigravity when selected as
 * the account's provider or as fallback, and ChatGPT/Codex) before API keys.
 */
export async function resolveDefaultImageRoute(userId, deps = {}) {
  const resolveAccount = deps.resolveAccountImageProvider || resolveAccountImageProvider;
  const checkCodex = deps.chatGptSubscriptionSignedIn || chatGptSubscriptionSignedIn;
  const checkAntigravity = deps.antigravitySubscriptionSignedIn || antigravitySubscriptionSignedIn;

  const [accountImageProvider, antigravitySignedIn, codexSignedIn] = await Promise.all([
    resolveAccount(userId),
    checkAntigravity(),
    checkCodex(),
  ]);

  if (accountImageProvider === 'antigravity' && antigravitySignedIn) {
    return { provider: 'antigravity', fallbackProvider: null };
  }
  if (codexSignedIn) {
    const fallback = (accountImageProvider && accountImageProvider !== 'openai')
      ? accountImageProvider
      : (antigravitySignedIn ? 'antigravity' : null);
    return { provider: 'openai', fallbackProvider: fallback };
  }
  if (accountImageProvider) return { provider: accountImageProvider, fallbackProvider: null };
  if (antigravitySignedIn) return { provider: 'antigravity', fallbackProvider: null };
  return { provider: null, fallbackProvider: null };
}

/**
 * Pick the image model to send. Explicit caller choices are validated strictly;
 * omitted models prefer the static default when live, else the first available
 * live model so a retired static default does not block generation.
 */
export function selectImageModel(requestedModel, availableModels, capabilities) {
  const list = Array.isArray(availableModels) ? availableModels : [];
  if (requestedModel) {
    return list.includes(requestedModel) ? { ok: true, model: requestedModel } : { ok: false, model: requestedModel };
  }
  const preferred = capabilities?.defaultModel;
  if (preferred && list.includes(preferred)) return { ok: true, model: preferred };
  const staticFirst = (capabilities?.models || []).find((m) => list.includes(m));
  if (staticFirst) return { ok: true, model: staticFirst };
  if (list.length > 0) return { ok: true, model: list[0] };
  return { ok: false, model: preferred || '(none)' };
}


const IMAGE_MIME_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
};


/**
 * An image AGNT itself generated, named by its {{IMAGE_REF:id}} or by the path generate_image returned,
 * as a file in the image store; otherwise null. Only a file findImageFile resolves is ever returned, so a
 * crafted path cannot reach anything else.
 *
 * Why: on a hosted instance a path is read inside the tool sandbox, which sees only the caller's
 * workspace, never the image store, so analyze_image failed (ENOENT) on images generated a moment
 * earlier (bravo, 2026-10-31).
 */
export function storedImageFor(requested, { imagesDir = getImagesDir(), find = findImageFile } = {}) {
  if (typeof requested !== 'string' || !requested) return null;
  const ref = requested.match(/^\{\{IMAGE_REF:([A-Za-z0-9_-]{1,128})\}\}$/)?.[1];
  if (ref) return find(ref);
  const resolved = path.resolve(requested);
  if (path.dirname(resolved) !== path.resolve(imagesDir)) return null;
  const file = find(path.basename(resolved).replace(/\.[A-Za-z0-9]+$/, ''));
  return file && path.resolve(file) === resolved ? file : null;
}


export async function resolveAnalyzeImageSource({
  image,
  imageIndex,
  uploads = [],
  findStoredImage = storedImageFor,
  readStoredImage = (file) => fs.readFile(file),
  readFile = async (filename) => {
    if (!hostedToolBoundaryRequired()) return fs.readFile(filename);
    const { isolatedFileCall } = await import('../../security/toolFiles.js');
    return Buffer.from(await isolatedFileCall('read-bytes', 'image-file', { path: filename }), 'base64');
  },
} = {}) {
  const available = Array.isArray(uploads) ? uploads : [];

  const pickUpload = (requested) => {
    const idx = Number.isInteger(requested)
      ? Math.min(Math.max(requested, 0), available.length - 1)
      : 0;
    const upload = available[idx];
    return {
      imageData: `data:${upload.type};base64,${upload.data}`,
      index: idx,
      filename: upload.filename,
    };
  };

  const requested = typeof image === 'string' ? image.trim() : '';
  const stored = findStoredImage(requested);
  if (stored) {
    const mimeType = IMAGE_MIME_TYPES[path.extname(stored).toLowerCase()] || 'image/png';
    const fileBuffer = await readStoredImage(stored);
    console.log(`[analyze_image] Read generated image from the image store: ${stored}`);
    return { ok: true, imageData: `data:${mimeType};base64,${fileBuffer.toString('base64')}`, source: `generated:${path.basename(stored)}` };
  }
  const isDataUri = requested.startsWith('data:image/');
  // A path needs a directory separator or a known image extension. A sentence
  // like "the uploaded image" satisfies neither and correctly falls through.
  const looksLikePath = !isDataUri
    && requested.length > 0
    && (/[\\/]/.test(requested) || /\.(png|jpe?g|gif|webp|bmp)$/i.test(requested));

  if (isDataUri) {
    console.log('[analyze_image] Using base64 image from parameter');
    return { ok: true, imageData: requested, source: 'parameter:base64' };
  }

  if (looksLikePath) {
    try {
      const fileBuffer = await readFile(requested);
      const mimeType = IMAGE_MIME_TYPES[path.extname(requested).toLowerCase()] || 'image/jpeg';
      console.log(`[analyze_image] Read image from file: ${requested} (${mimeType})`);
      return {
        ok: true,
        imageData: `data:${mimeType};base64,${fileBuffer.toString('base64')}`,
        source: `parameter:file:${requested}`,
      };
    } catch (fileError) {
      if (available.length === 0) {
        return {
          ok: false,
          error: `Failed to read image file: ${fileError.message}`,
          path: requested,
          hint: 'Check that the path exists and is readable, pass a data:image/...;base64,... URI instead, or upload the image in chat.',
        };
      }
      // The model most likely fabricated a path. Don't burn a round trip - use
      // the upload, but say so loudly and record it in `source`.
      const picked = pickUpload(imageIndex);
      console.warn(`[analyze_image] Path "${requested}" unreadable (${fileError.message}); falling back to uploaded image ${picked.filename}`);
      return {
        ok: true,
        imageData: picked.imageData,
        source: `upload[${picked.index}]:${picked.filename} (fallback: "${requested}" unreadable)`,
      };
    }
  }

  if (available.length > 0) {
    if (Number.isInteger(imageIndex) && (imageIndex < 0 || imageIndex >= available.length)) {
      return {
        ok: false,
        error: `imageIndex ${imageIndex} is out of range: ${available.length} image(s) uploaded (valid indices 0-${available.length - 1}).`,
      };
    }
    const picked = pickUpload(imageIndex);
    console.log(`[analyze_image] Using uploaded image ${picked.filename} (index ${picked.index} of ${available.length})`);
    return {
      ok: true,
      imageData: picked.imageData,
      source: `upload[${picked.index}]:${picked.filename}`,
    };
  }

  return {
    ok: false,
    error: requested
      ? `Could not resolve an image: ${JSON.stringify(requested.slice(0, 80))} is neither a data URI nor a file path, and no images were uploaded in this conversation.`
      : 'No image data available. Pass a file path or data URI in "image", or upload an image in chat.',
    hint: 'Pass an absolute file path, a data:image/...;base64,... URI, or upload the image in the chat.',
  };
}

export const mediaTools = {

  analyze_image: {
    schema: {
      type: 'function',
      function: {
        name: 'analyze_image',
        description:
          'Analyze images using the user\'s currently selected vision-capable AI model. Supports detailed image analysis, object detection, text extraction (OCR), and answering questions about images. The provider and model are determined by the user\'s chat selection — DO NOT pass provider or model parameters; they will be ignored.',
        parameters: {
          type: 'object',
          properties: {            image: {
              type: 'string',
              description:
                'OPTIONAL. A file path (e.g. C:\\path\\to\\image.png or /path/to/image.png) or base64 data URI (data:image/[type];base64,[data]) of the image to analyze. An explicit path or data URI ALWAYS takes precedence over an image the user uploaded in chat — pass one whenever you want to analyze a file on disk. If the user uploaded an image and you simply want to analyze that, OMIT this parameter entirely; do NOT invent a placeholder path.',
            },
            imageIndex: {
              type: 'number',
              description:
                'Which uploaded image to analyze when the user attached more than one and no explicit "image" was supplied. Zero-based. Defaults to 0 (the first upload).',
              default: 0,
            },
            prompt: {
              type: 'string',
              description:
                'Question or instruction about the image. Examples: "What objects are in this image?", "Extract all text from this image", "Describe this image in detail", "What is the main subject of this photo?"',
            },
            maxTokens: {
              type: 'number',
              description: 'Maximum tokens for the response. Default is 4096. Increase for more detailed analysis.',
              default: 4096,
            },
            temperature: {
              type: 'number',
              description: 'Controls randomness in the output (0.0 to 1.0). Lower values are more focused and deterministic. Default is 0.',
              default: 0,
            },
          },
          // `image` is intentionally NOT required: when the user has uploaded an
          // image, forcing this field is what pressures the model into inventing a
          // plausible-but-fake path. Omitting it selects the upload cleanly.
          required: ['prompt'],
        },
      },
    },
    execute: async ({ image, imageIndex, prompt, maxTokens = 4096, temperature = 0, ...rest }, authToken, context) => {
      // ALWAYS use the session's provider/model. The LLM is not allowed to
      // override — earlier versions exposed `provider`/`model` in the schema
      // and the model would hallucinate (e.g. provider:"openai" model:"gpt-4o-mini")
      // even when the user's session was Codex. Schema no longer accepts
      // those keys; if they leak through (older agents, replayed history) we
      // log and ignore them.
      if (rest && (rest.provider || rest.model)) {
        console.warn(`[analyze_image] Ignoring LLM-supplied provider/model (provider=${rest.provider}, model=${rest.model}); session defaults are authoritative.`);
      }

      const resolvedProvider = (context?.provider && String(context.provider).trim())
        || (context?.normalizedProvider && String(context.normalizedProvider).trim())
        || null;
      const resolvedModel = (context?.model && String(context.model).trim()) || null;

      console.log(`Tool call: analyze_image with session provider: ${resolvedProvider || '(none)'}, model: ${resolvedModel || '(none)'}, prompt: "${prompt?.substring(0, 50) || ''}..."`);

      if (!prompt) {
        return JSON.stringify({ success: false, error: 'Prompt is required to specify what to analyze in the image.' });
      }

      if (!resolvedProvider || !resolvedModel) {
        return JSON.stringify({
          success: false,
          error: 'analyze_image requires the chat session to have a selected provider and model. None were found in context.',
        });
      }

      try {
        const normalizedProvider = resolvedProvider.toLowerCase();
        // WHO CAN DO VISION IS A REGISTRY QUESTION.
        //
        // This was a hand-maintained array, and it had drifted: measured
        // 2026-08-11 it was wrong in 6 of 17 entries. It BLOCKED cerebras and
        // chutes, which declare vision, and ALLOWED deepseek, minimax and
        // local, which do not — so a capable provider was refused outright
        // while three incapable ones were sent an image and failed at the API
        // with a far less useful error.
        //
        // Gated at the PROVIDER level rather than per-model on purpose:
        // supportsVision(provider, model) returns false for a model the
        // registry has not learned yet, so gating on it would block a
        // brand-new vision model on its launch day. The provider's own API is
        // the right thing to reject an incapable model, and it says so
        // precisely.
        const supportedProviders = getProvidersWithCapability('vision').map((p) => p.key);
        if (!supportedProviders.includes(normalizedProvider)) {
          return JSON.stringify({
            success: false,
            error: `Your active provider '${normalizedProvider}' is not supported for image analysis. Switch to a vision-capable provider in your chat settings.`,
          });
        }

        // Get userId from context
        // Supports multiple JWT field names: id, userId, user_id, sub
        let userId = context?.userId;
        if (!userId && authToken) {
          try {
            const decodedToken = jwt.decode(authToken.replace('Bearer ', ''));
            userId = decodedToken?.id || decodedToken?.userId || decodedToken?.user_id || decodedToken?.sub || null;
          } catch (e) {
            console.warn('Could not decode auth token to get userId:', e.message);
          }
        }

        // Verify userId is available
        if (!userId) {
          return JSON.stringify({
            success: false,
            error: 'User authentication is required for image analysis.',
          });
        }        // Precedence, upload fallback and `source` reporting all live in
        // resolveAnalyzeImageSource() so they can be unit tested directly.
        const resolved = await resolveAnalyzeImageSource({
          image,
          imageIndex,
          uploads: context?.imageData,
        });

        if (!resolved.ok) {
          const { ok, ...failure } = resolved;
          return JSON.stringify({ success: false, ...failure });
        }

        const { imageData, source: imageSource } = resolved;

        // Validate image data format
        if (!imageData.match(/^data:image\/(jpeg|jpg|png|gif|webp|bmp);base64,/)) {
          return JSON.stringify({
            success: false,
            error: 'Invalid image format. Expected data URL format: data:image/[type];base64,[data]',
          });
        }

        // Use the user's session model exactly as-is. We don't substitute
        // alternatives behind their back — that previously sent gpt-5.2 calls
        // with `max_tokens` (Responses API requires `max_completion_tokens`)
        // and obscured the real fix (switch model in chat settings).
        const selectedModel = resolvedModel;

        // Import and execute the generate-with-ai-llm tool
        const generateWithAiLlm = await import('../../../tools/library/actions/generate-with-ai-llm.js');
        const tool = generateWithAiLlm.default;

        // Build parameters for Vision mode
        const params = {
          mode: 'Vision (Image → Text)',
          provider: normalizedProvider,
          model: selectedModel,
          visionPrompt: prompt,
          visionImage: imageData,
          maxTokens: maxTokens,
          temperature: temperature,
        };

        // Create a mock workflow engine context
        const mockWorkflowEngine = {
          userId: userId,
        };

        // Execute the tool
        const result = await tool.execute(params, {}, mockWorkflowEngine);

        // Check for errors
        if (result.error) {
          return JSON.stringify({
            success: false,
            error: result.error,
            provider: normalizedProvider,
            model: selectedModel,
            source: imageSource,
          });
        }

        // `source` tells the caller exactly which image was analyzed. Without it,
        // an overridden argument is undetectable from the response alone.
        return JSON.stringify({
          success: true,
          provider: normalizedProvider,
          model: selectedModel,
          source: imageSource,
          analysis: result.generatedText,
          tokenCount: result.tokenCount,
          message: `Successfully analyzed image using ${normalizedProvider} ${selectedModel} (source: ${imageSource})`,
        });
      } catch (error) {
        console.error('Error in analyze_image tool:', error);
        return JSON.stringify({
          success: false,
          error: `Image analysis failed: ${error.message}`,
          details: error.toString(),
        });
      }
    },
  },

  generate_image: {
    schema: {
      type: 'function',
      function: {
        name: 'generate_image',
        description:
            'Generate images using AI. Supports Antigravity, OpenAI, Google Gemini, and Grok image generation. Uses your Antigravity or ChatGPT/Codex subscription first when signed in, then API keys. Use this tool when the user asks you to create, generate, or make images.',
        parameters: {
          type: 'object',
          properties: {
            prompt: {
              type: 'string',
              description: 'Detailed description of the image to generate. Be specific and descriptive.',
            },
            provider: {
              type: 'string',
              enum: IMAGE_GEN_PROVIDER_KEYS,
              description:
                `AI provider to use for image generation. Supported: ${IMAGE_GEN_PROVIDER_KEYS.join(', ')}. If not specified, uses the user's own image-capable provider.`,
            },
            model: {
              type: 'string',
              description:
                "Specific image model. If omitted, the provider's current default is used. The handler validates this against the provider's live model list, so naming a model that no longer exists is reported rather than silently substituted.",
            },
            numberOfImages: {
              type: 'number',
              description: 'Number of images to generate (1-10). Default is 1. Only supported by OpenAI and Grok.',
              default: 1,
            },
            size: {
              type: 'string',
              description: "Image size for OpenAI. Options: '256x256', '512x512', '1024x1024', '1792x1024', '1024x1792'. Default is '1024x1024'.",
            },
            aspectRatio: {
              type: 'string',
              description:
                "Aspect ratio for Gemini and Antigravity. Options: '1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'. Default is '1:1'.",
            },
            quality: {
              type: 'string',
              enum: ['standard', 'hd'],
              description: "Image quality for OpenAI DALL-E 3. Options: 'standard', 'hd'. Default is 'standard'.",
            },
            style: {
              type: 'string',
              enum: ['vivid', 'natural'],
              description: "Image style for OpenAI DALL-E 3. Options: 'vivid', 'natural'. Default is 'vivid'.",
            },
          },
          required: ['prompt'],
        },
      },
    },
    execute: async ({ prompt, provider, model, numberOfImages = 1, size, aspectRatio, quality, style }, authToken, context) => {
      if (!prompt) {
        return JSON.stringify({ success: false, error: 'Prompt is required for image generation.' });
      }

      try {
        // Import the ProviderRegistry to check capabilities
        const ProviderRegistry = await import('../../../services/ai/ProviderRegistry.js');

        let fallbackProvider = null;
        if (!provider) {
          const resolved = await resolveDefaultImageRoute(context?.userId);
          provider = resolved.provider;
          fallbackProvider = resolved.fallbackProvider;
          if (!provider) {
            const supportedProviders = ProviderRegistry.getImageGenProviders().map((p) => p.provider).join(', ');
            return JSON.stringify({
              success: false,
              error: `None of your configured providers can generate images. Connect one of: ${supportedProviders}, or name a provider.`,
            });
          }
        }
        console.log(`Tool call: generate_image with provider: ${provider}, prompt: "${prompt.substring(0, 50)}..."`);

        // Validate provider supports image generation. openai / openai-codex
        // go to the ChatGPT subscription first; their model and options are
        // checked against the API provider they fall back to.
        const normalizedProvider = provider.toLowerCase();
        const subscriptionFirst = isSubscriptionFirstProvider(normalizedProvider);
        const routeProvider = subscriptionFirst ? fallbackProvider || 'openai' : normalizedProvider;
        if (!ProviderRegistry.supportsImageGeneration(routeProvider)) {
          const supportedProviders = ProviderRegistry.getImageGenProviders()
            .map((p) => p.provider)
            .join(', ');
          return JSON.stringify({
            success: false,
            error: `Provider '${provider}' does not support image generation. Supported providers: ${supportedProviders}`,
          });
        }

        // Get userId from context
        // Supports multiple JWT field names: id, userId, user_id, sub
        let userId = context?.userId;
        if (!userId && authToken) {
          try {
            const decodedToken = jwt.decode(authToken.replace('Bearer ', ''));
            userId = decodedToken?.id || decodedToken?.userId || decodedToken?.user_id || decodedToken?.sub || null;
          } catch (e) {
            console.warn('Could not decode auth token to get userId:', e.message);
          }
        }

        // Get available models dynamically (with fallback to static)
        const availableModels = await ProviderRegistry.getImageGenModels(routeProvider, userId, authToken);

        // Get provider capabilities and resolve/validate model
        const capabilities = ProviderRegistry.getImageGenCapabilities(routeProvider);
        const picked = selectImageModel(model, availableModels, capabilities);
        if (!picked.ok) {
          return JSON.stringify({
            success: false,
            error: `Model '${picked.model}' is not valid for ${provider}. Available models: ${availableModels.join(', ')}`,
            hint: 'The model list is dynamically fetched from the provider API. If you expected this model to be available, try refreshing your models list.',
          });
        }
        const selectedModel = picked.model;

        // Import and execute the generate-with-ai-llm tool
        const generateWithAiLlm = await import('../../../tools/library/actions/generate-with-ai-llm.js');
        const tool = generateWithAiLlm.default;

        // Verify userId is available for tool execution
        if (!userId) {
          return JSON.stringify({
            success: false,
            error: 'User authentication is required for image generation.',
          });
        }

        // Build parameters for the generate-with-ai-llm tool
        const params = {
          mode: 'Image Generation',
          provider: provider,
          model: selectedModel,
          imagePrompt: prompt,
          imageOperation: 'Generate',
          numberOfImages: numberOfImages,
          ...(fallbackProvider ? { fallbackProvider } : {}),
        };

        // Add provider-specific parameters
        if (subscriptionFirst || routeProvider === 'openai') {
          if (size) params.imageSize = size;
          if (quality) params.imageQuality = quality;
          if (style) params.imageStyle = style;
          params.responseFormat = 'b64_json'; // Always use base64 for orchestrator
        }
        if ((routeProvider === 'gemini' || routeProvider === 'antigravity') && aspectRatio) params.aspectRatio = aspectRatio;
        if (routeProvider === 'antigravity' && size) params.imageSize = size;
        if (routeProvider === 'grokai') params.responseFormat = 'b64_json'; // Always use base64 for orchestrator

        // Create a mock workflow engine context
        const mockWorkflowEngine = {
          userId: userId,
        };

        // Execute the tool
        const result = await tool.execute(params, {}, mockWorkflowEngine);

        // Check for errors
        if (result.error) {
          return JSON.stringify({
            success: false,
            error: result.error,
            provider: provider,
            model: selectedModel,
          });
        }

        // Persist generated images to disk so we can return stable URLs/paths
        // to the LLM (instead of round-tripping full base64 through context).
        const generatedImages = Array.isArray(result.generatedImages) ? result.generatedImages : [];
        const savedImageIds = [];
        const savedImagePaths = [];
        const imageUrls = [];
        generatedImages.forEach((img, index) => {
          if (img && typeof img === 'string' && img.startsWith('data:image/')) {
            const id = `img-gen-${randomUUID()}`;
            const savedPath = saveBase64Image(id, img);
            if (savedPath) {
              savedImageIds[index] = id;
              savedImagePaths[index] = savedPath;
              imageUrls[index] = `/api/images/${id}`;
            }
          }
        });

        let firstImageId = null;
        let firstImagePath = null;
        let firstImageUrl = null;
        if (result.firstImage && typeof result.firstImage === 'string' && result.firstImage.startsWith('data:image/')) {
          // Reuse the first generated image's ID if it matches, otherwise save separately
          if (savedImageIds[0] && generatedImages[0] === result.firstImage) {
            firstImageId = savedImageIds[0];
            firstImagePath = savedImagePaths[0];
            firstImageUrl = imageUrls[0];
          } else {
            firstImageId = `img-gen-${randomUUID()}`;
            firstImagePath = saveBase64Image(firstImageId, result.firstImage);
            if (firstImagePath) {
              firstImageUrl = `/api/images/${firstImageId}`;
            } else {
              firstImageId = null;
            }
          }
        }

        // Report what actually served the request, not what was asked for.
        const meta = result.imageMetadata || {};
        const bySubscription = meta.servedBy === 'subscription';
        const servedProvider = meta.servedBy ? meta.provider : provider;
        const servedModel = bySubscription
          ? meta.returnedModel || (servedProvider === 'antigravity' ? 'nano-banana-2' : 'ChatGPT subscription')
          : meta.model || selectedModel;
        const servedVia = bySubscription
          ? (servedProvider === 'antigravity' ? 'your Antigravity subscription' : 'your ChatGPT subscription')
          : `${servedProvider} ${servedModel}`;

        return JSON.stringify({
          success: true,
          provider: servedProvider,
          model: servedModel,
          servedBy: meta.servedBy || 'api',
          ...(meta.subscriptionSkipped ? { subscriptionSkipped: meta.subscriptionSkipped } : {}),
          generatedImages,
          firstImage: result.firstImage || null,
          savedImageIds,
          savedImagePaths,
          imageUrls,
          firstImageId,
          firstImagePath,
          firstImageUrl,
          revisedPrompt: result.revisedPrompt || null,
          imageMetadata: result.imageMetadata || null,
          message: `Successfully generated ${generatedImages.length} image(s) using ${servedVia}. Saved to: ${imageUrls.filter(Boolean).join(', ') || firstImageUrl || '(none)'}`,
        });
      } catch (error) {
        console.error('Error in generate_image tool:', error);
        return JSON.stringify({
          success: false,
          error: `Image generation failed: ${error.message}`,
          details: error.toString(),
        });
      }
    },
  }
};
