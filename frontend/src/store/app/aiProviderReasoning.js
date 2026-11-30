import { isOpenAIResponsesReasoningModel as isOpenAIReasoningModel, anthropicReasoningEfforts, effortOptionsFromList, isGemini3ReasoningModel, isGemini25ReasoningModel, geminiBaselineThinkingLevels, supportsDeepSeekThinkingToggle as supportsDeepSeekThinking, isGroqGptOssReasoningModel, isGroqQwenReasoningModel, isCerebrasGptOssReasoningModel, isCerebrasGlmReasoningModel, isCerebrasQwenReasoningModel, supportsZaiThinkingToggle, supportsZaiReasoningEffort, supportsKimiReasoningToggle as supportsKimiToggle, isOpenRouterOpenAIReasoningModel, isOpenRouterAnthropicReasoningModel, isOpenRouterGeminiReasoningModel, isOpenRouterXaiReasoningModel, isTogetherGptOssReasoningModel, isChutesKimiReasoningModel, isChutesGlmReasoningModel, isChutesQwenReasoningModel } from '@llm/reasoningPredicates.js';
function buildReasoningControl(kind, options, defaultValue = 'default') {
  return { kind, options, defaultValue };
}


// Exported (as well as exposed through the store getter) so the reasoning
// control it derives can be asserted directly against the shared descriptor,
// without standing up a store. It is pure: provider key + model id in, control
// descriptor out.
export function inferReasoningControl(providerKey, modelId) {
  const lowerProvider = String(providerKey || '').toLowerCase();
  const lowerModel = String(modelId || '').toLowerCase();

  if (!lowerProvider || !lowerModel) return null;

    if (lowerProvider === 'openai' || lowerProvider === 'openai-codex') {
      if (!isOpenAIReasoningModel(modelId)) return null;

      if (lowerModel.startsWith('gpt-5.4')) {
        return buildReasoningControl('effort', [
          { value: 'default', label: 'Default' },
          { value: 'off', label: 'Off' },
          { value: 'low', label: 'Low' },
          { value: 'medium', label: 'Medium' },
          { value: 'high', label: 'High' },
          { value: 'xhigh', label: 'Max' },
        ]);
      }

      if (lowerProvider === 'openai-codex' && (lowerModel.startsWith('gpt-5.3') || lowerModel.startsWith('gpt-5.2'))) {
        return buildReasoningControl('effort', [
          { value: 'default', label: 'Default' },
          { value: 'low', label: 'Low' },
          { value: 'medium', label: 'Medium' },
          { value: 'high', label: 'High' },
          { value: 'xhigh', label: 'Max' },
        ]);
      }

      if (lowerModel.startsWith('gpt-5.2') || lowerModel.startsWith('gpt-5.1')) {
        return buildReasoningControl('effort', [
          { value: 'default', label: 'Default' },
          { value: 'off', label: 'Off' },
          { value: 'low', label: 'Low' },
          { value: 'medium', label: 'Medium' },
          { value: 'high', label: 'High' },
          { value: 'xhigh', label: 'Max' },
        ]);
      }

      if (lowerModel.startsWith('gpt-5')) {
        return buildReasoningControl('effort', [
          { value: 'default', label: 'Default' },
          { value: 'minimal', label: 'Minimal' },
          { value: 'low', label: 'Low' },
          { value: 'medium', label: 'Medium' },
          { value: 'high', label: 'High' },
        ]);
      }

      if (/^o\d/.test(lowerModel)) {
        return buildReasoningControl('effort', [
          { value: 'default', label: 'Default' },
          { value: 'low', label: 'Low' },
          { value: 'medium', label: 'Medium' },
          { value: 'high', label: 'High' },
        ]);
      }

      return null;
    }


  return inferOtherProviderReasoningControl(lowerProvider, modelId);
}

export function inferOtherProviderReasoningControl(lowerProvider, modelId) {
  const lowerModel = String(modelId || '').toLowerCase();
  if (lowerProvider === 'anthropic' || lowerProvider === 'claude-code') {
    // Cold-start fallback only: once metadata loads, the server's control —
    // built from Anthropic's own catalog — takes precedence (see
    // selectedModelMetadata). Same rule and same builder as the backend.
    const options = effortOptionsFromList(anthropicReasoningEfforts(modelId));
    return options ? buildReasoningControl('effort', options) : null;
  }

  if (lowerProvider === 'gemini' || lowerProvider === 'antigravity') {
    // Cold-start fallback only, as for Anthropic above: the server's control
    // adds the grades a model publishes (xhigh on neon/hydrogen).
    const baselineLevels = geminiBaselineThinkingLevels(modelId);
    if (baselineLevels) {
      const options = effortOptionsFromList(baselineLevels);
      return options ? buildReasoningControl('effort', options) : null;
    }

    if (isGemini3ReasoningModel(modelId) || isGemini25ReasoningModel(modelId)) {
      const options = [{ value: 'default', label: 'Default' }];
      if (lowerModel.includes('flash')) {
        options.push({ value: 'off', label: 'Off' });
      }
      options.push(
        { value: 'low', label: 'Low' },
        { value: 'medium', label: 'Medium' },
        { value: 'high', label: 'High' },
      );
      return buildReasoningControl('effort', options);
    }
    return null;
  }

  if (lowerProvider === 'deepseek') {
    if (!supportsDeepSeekThinking(modelId)) return null;
    return buildReasoningControl('effort', [
      { value: 'default', label: 'Default' },
      { value: 'off', label: 'Off' },
      { value: 'high', label: 'High' },
      { value: 'max', label: 'Max' },
    ]);
  }

  if (lowerProvider === 'groq') {
    if (isGroqGptOssReasoningModel(modelId)) {
      return buildReasoningControl('effort', [
        { value: 'default', label: 'Default' },
        { value: 'low', label: 'Low' },
        { value: 'medium', label: 'Medium' },
        { value: 'high', label: 'High' },
      ]);
    }
    if (isGroqQwenReasoningModel(modelId)) {
      return buildReasoningControl('toggle', [
        { value: 'default', label: 'Default' },
        { value: 'off', label: 'Off' },
      ]);
    }
    return null;
  }

  if (lowerProvider === 'cerebras') {
    // Cerebras ids carry no vendor prefix ('gpt-oss-120b'), so the Groq
    // predicate ('openai/gpt-oss-') never matched and the UI showed no effort
    // control for a model the backend does send one for.
    if (isCerebrasGptOssReasoningModel(modelId)) {
      return buildReasoningControl('effort', [
        { value: 'default', label: 'Default' },
        { value: 'low', label: 'Low' },
        { value: 'medium', label: 'Medium' },
        { value: 'high', label: 'High' },
      ]);
    }
    if (isCerebrasGlmReasoningModel(modelId) || isCerebrasQwenReasoningModel(modelId)) {
      return buildReasoningControl('toggle', [
        { value: 'default', label: 'Default' },
        { value: 'off', label: 'Off' },
      ]);
    }
    return null;
  }

  if (lowerProvider === 'openrouter') {
    if (isOpenRouterOpenAIReasoningModel(modelId) || isOpenRouterXaiReasoningModel(modelId)) {
      return buildReasoningControl('effort', [
        { value: 'default', label: 'Default' },
        { value: 'off', label: 'Off' },
        { value: 'low', label: 'Low' },
        { value: 'medium', label: 'Medium' },
        { value: 'high', label: 'High' },
        { value: 'xhigh', label: 'Max' },
      ]);
    }
    if (isOpenRouterAnthropicReasoningModel(modelId) || isOpenRouterGeminiReasoningModel(modelId)) {
      return buildReasoningControl('effort', [
        { value: 'default', label: 'Default' },
        { value: 'off', label: 'Off' },
        { value: 'low', label: 'Low' },
        { value: 'medium', label: 'Medium' },
        { value: 'high', label: 'High' },
      ]);
    }
    return null;
  }

  if (lowerProvider === 'togetherai') {
    if (isTogetherGptOssReasoningModel(modelId)) {
      return buildReasoningControl('effort', [
        { value: 'default', label: 'Default' },
        { value: 'low', label: 'Low' },
        { value: 'medium', label: 'Medium' },
        { value: 'high', label: 'High' },
      ]);
    }
    return null;
  }

  if (lowerProvider === 'zai') {
    // GLM-5.2 takes an OpenAI-compatible `reasoning_effort` of high (default)
    // or max, and has no off — adaptive thinking is always on. This branch was
    // MISSING here while the backend had it, so the UI offered GLM-5.2 users an
    // on/off toggle for a control the model does not have. Found by adopting
    // the shared descriptor: its supportsZaiThinkingToggle excludes GLM-5.2,
    // which made the gap visible instead of silently mismatched.
    if (supportsZaiReasoningEffort(modelId)) {
      return buildReasoningControl('effort', [
        { value: 'default', label: 'Default' },
        { value: 'high', label: 'High' },
        { value: 'max', label: 'Max' },
      ]);
    }
    if (!supportsZaiThinkingToggle(modelId)) return null;
    return buildReasoningControl('toggle', [
      { value: 'default', label: 'Default' },
      { value: 'off', label: 'Off' },
    ]);
  }

  if (lowerProvider === 'kimi' || lowerProvider === 'kimi-code') {
    if (!supportsKimiToggle(lowerProvider, modelId)) return null;
    return buildReasoningControl('toggle', [
      { value: 'default', label: 'Default' },
      { value: 'off', label: 'Off' },
    ]);
  }

  if (lowerProvider === 'chutes') {
    if (
      isChutesKimiReasoningModel(modelId) ||
      isChutesGlmReasoningModel(modelId) ||
      isChutesQwenReasoningModel(modelId)
    ) {
      return buildReasoningControl('toggle', [
        { value: 'default', label: 'Default' },
        { value: 'off', label: 'Off' },
      ]);
    }
    return null;
  }

  return null;
}
