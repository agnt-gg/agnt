export const GENERATE_WITH_AI_LLM_SCHEMA = {
    title: 'AI LLM Call',
    category: 'action',
    type: 'generate-with-ai-llm',
    icon: 'magic',
    description:
      'This action node uses AI models for text generation, vision analysis, and image generation. Supports multiple providers including OpenAI, Anthropic, Gemini, and Grok.',
    parameters: {
      mode: {
        type: 'string',
        inputType: 'select',
        inputSize: 'full',
        options: ['Text Generation', 'Vision (Image → Text)', 'Image Generation'],
        default: 'Text Generation',
        description: 'Choose the operation mode: generate text, analyze images, or create images',
      },
      provider: {
        type: 'string',
        inputType: 'select',
        inputSize: 'half',
        default: 'OpenAI',
        description: 'The AI provider to use',
      },
      model: {
        type: 'string',
        inputType: 'select',
        inputSize: 'half',
        default: 'gpt-4o-mini',
        description: 'The specific model to use',
      },
      // === TEXT GENERATION MODE ===
      prompt: {
        type: 'string',
        inputType: 'textarea',
        description: 'The input prompt or text for the LLM',
        conditional: {
          field: 'mode',
          value: 'Text Generation',
        },
      },
      // === VISION MODE ===
      visionPrompt: {
        type: 'string',
        inputType: 'textarea',
        description: 'Question or instruction about the image(s)',
        conditional: {
          field: 'mode',
          value: 'Vision (Image → Text)',
        },
      },
      visionImage: {
        type: 'string',
        inputType: 'textarea',
        description: 'Image data in base64 format (data:image/[type];base64,[data])',
        conditional: {
          field: 'mode',
          value: 'Vision (Image → Text)',
        },
      },
      // === IMAGE GENERATION MODE ===
      imagePrompt: {
        type: 'string',
        inputType: 'textarea',
        description: 'Describe the image you want to generate',
        conditional: {
          field: 'mode',
          value: 'Image Generation',
        },
      },
      imageOperation: {
        type: 'string',
        inputType: 'select',
        options: ['Generate', 'Edit', 'Variation'],
        default: 'Generate',
        description: 'Type of image operation (OpenAI only supports Edit/Variation)',
        conditional: {
          field: 'mode',
          value: 'Image Generation',
        },
      },
      referenceImage: {
        type: 'string',
        inputType: 'textarea',
        description: 'Base64 image for editing or creating variations',
        conditional: {
          field: 'imageOperation',
          value: ['Edit', 'Variation'],
        },
      },
      // === IMAGE GENERATION OPTIONS ===
      numberOfImages: {
        type: 'number',
        inputType: 'number',
        default: 1,
        description: 'Number of images to generate (1-10, OpenAI/Grok only)',
        conditional: {
          field: 'mode',
          value: 'Image Generation',
        },
      },
      imageSize: {
        type: 'string',
        inputType: 'select',
        options: ['256x256', '512x512', '1024x1024', '1792x1024', '1024x1792'],
        default: '1024x1024',
        description: 'Image size (OpenAI only)',
        conditional: {
          field: 'provider',
          value: 'OpenAI',
        },
      },
      imageQuality: {
        type: 'string',
        inputType: 'select',
        options: ['standard', 'hd'],
        default: 'standard',
        description: 'Image quality (OpenAI DALL-E 3 only)',
        conditional: {
          field: 'provider',
          value: 'OpenAI',
        },
      },
      imageStyle: {
        type: 'string',
        inputType: 'select',
        options: ['vivid', 'natural'],
        default: 'vivid',
        description: 'Image style (OpenAI DALL-E 3 only)',
        conditional: {
          field: 'provider',
          value: 'OpenAI',
        },
      },
      aspectRatio: {
        type: 'string',
        inputType: 'select',
        options: ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'],
        default: '1:1',
        description: 'Aspect ratio (Gemini only)',
        conditional: {
          field: 'provider',
          value: 'Gemini',
        },
      },
      imageResolution: {
        type: 'string',
        inputType: 'select',
        options: ['1K', '2K', '4K'],
        default: '1K',
        description: 'Image resolution (Gemini Pro only)',
        conditional: {
          field: 'provider',
          value: 'Gemini',
        },
      },
      useGoogleSearch: {
        type: 'string',
        inputType: 'checkbox',
        options: ['true'],
        default: 'false',
        description: 'Ground generation with real-time Google Search data (Gemini only)',
        conditional: {
          field: 'provider',
          value: 'Gemini',
        },
      },
      responseFormat: {
        type: 'string',
        inputType: 'select',
        options: ['url', 'b64_json'],
        default: 'b64_json',
        description: 'Response format: URL or base64 JSON (OpenAI/Grok only)',
        conditional: {
          field: 'mode',
          value: 'Image Generation',
        },
      },
      // === SHARED OPTIONS ===
      maxTokens: {
        type: 'number',
        inputType: 'number',
        inputSize: 'half',
        description: 'The maximum number of tokens to generate',
        conditional: {
          field: 'mode',
          value: ['Text Generation', 'Vision (Image → Text)'],
        },
      },
      temperature: {
        type: 'number',
        inputType: 'number',
        inputSize: 'half',
        description: 'Controls randomness in the output (0.0 to 1.0)',
        conditional: {
          field: 'mode',
          value: ['Text Generation', 'Vision (Image → Text)'],
        },
      },
      parseJson: {
        type: 'string',
        inputType: 'checkbox',
        options: ['true'],
        description: 'Parse the generated text as JSON',
        default: 'false',
        conditional: {
          field: 'mode',
          value: ['Text Generation', 'Vision (Image → Text)'],
        },
      },
    },
    outputs: {
      // Text outputs
      generatedText: {
        type: 'string',
        description: 'The text generated by the LLM',
      },
      tokenCount: {
        type: 'integer',
        description: 'The number of tokens in the generated text',
      },
      // Image outputs
      generatedImages: {
        type: 'array',
        description: 'Array of generated images (URLs or base64 data)',
      },
      firstImage: {
        type: 'string',
        description: 'The first generated image (convenience field for single image access)',
      },
      revisedPrompt: {
        type: 'string',
        description: 'Auto-enhanced prompt (Grok only)',
      },
      imageMetadata: {
        type: 'object',
        description: 'Image generation metadata (size, format, etc.)',
      },
      groundingMetadata: {
        type: 'object',
        description: 'Google Search grounding data (Gemini only)',
      },
      error: {
        type: 'string',
        description: 'Error message if the operation failed',
      },
    },
  };
