/**
 * Image generation through Google's Antigravity CLI (`agy acp`).
 *
 * Opens an isolated ACP session with no external MCP servers, delegates to
 * agy's built-in image-generator subagent, reads the saved image from the
 * session brain directory, and cleans up session artifacts afterwards.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getSharedAcpConnection, AUTH_REQUIRED_CODE } from './acpConnection.js';
import { agyAppDataDir, agyWorkspaceDir, removeAgySessionFiles } from './agyCli.js';
import antigravityAcpAuth from './AntigravityAcpAuthManager.js';

export const ANTIGRAVITY_IMAGE_MODEL = 'nano-banana-2';

const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_PROMPT_CHARS = 16_000;
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_ATTEMPTS = 2;
const DEFAULT_RETRY_DELAY_MS = 2_000;

const SUPPORTED_ASPECT_RATIOS = new Set([
  '1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9',
]);

const SIZE_TO_ASPECT_RATIO = {
  '256x256': '1:1',
  '512x512': '1:1',
  '1024x1024': '1:1',
  '1536x1024': '3:2',
  '1792x1024': '16:9',
  '1024x1536': '2:3',
  '1024x1792': '9:16',
};

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

/** Resolve the aspect ratio forwarded to agy's image-generator subagent. */
export function resolveAntigravityAspectRatio(aspectRatio, imageSize) {
  if (typeof aspectRatio === 'string' && SUPPORTED_ASPECT_RATIOS.has(aspectRatio.trim())) {
    return aspectRatio.trim();
  }
  if (typeof imageSize === 'string' && SIZE_TO_ASPECT_RATIO[imageSize.trim()]) {
    return SIZE_TO_ASPECT_RATIO[imageSize.trim()];
  }
  return '1:1';
}

/** Detect PNG, JPEG, or WebP from file magic bytes; null for anything else. */
export function detectImageMime(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
      && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return { mime: 'image/png', format: 'png' };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: 'image/jpeg', format: 'jpeg' };
  }
  if (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { mime: 'image/webp', format: 'webp' };
  }
  return null;
}

/** Check whether Antigravity is installed and signed in on this machine. */
export async function antigravitySubscriptionSignedIn(authManager = antigravityAcpAuth) {
  try {
    const result = await authManager.probe();
    return Boolean(result?.signedIn);
  } catch {
    return false;
  }
}

function validateImageRequest(params) {
  const operation = params.imageOperation || 'Generate';
  if (operation !== 'Generate') {
    throw new Error('Antigravity only supports Generate image operations.');
  }
  if (params.numberOfImages != null && Number(params.numberOfImages) !== 1) {
    throw new Error('Antigravity generates one image per request.');
  }
  const prompt = typeof params.imagePrompt === 'string' ? params.imagePrompt.trim() : '';
  if (!prompt || prompt.length > MAX_PROMPT_CHARS) {
    throw new Error(`Antigravity image prompt must contain 1-${MAX_PROMPT_CHARS} characters.`);
  }
  const aspectRatio = resolveAntigravityAspectRatio(params.aspectRatio, params.imageSize);
  return { operation, prompt, aspectRatio };
}

function buildImageSubagentPrompt({ imageName, aspectRatio, prompt }) {
  return [
    'Use your built-in image-generator subagent to generate exactly one image and nothing else.',
    'Do not write code, edit files, or run shell commands.',
    `- ImageName: ${imageName}`,
    `- AspectRatio: ${aspectRatio}`,
    `- Prompt: ${prompt}`,
    'Reply with only the saved image file path.',
  ].join('\n');
}

async function readGeneratedImageFromBrain(brainDir, imageName) {
  let entries;
  try {
    entries = await fs.readdir(brainDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const candidates = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith('.')) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!IMAGE_EXTENSIONS.has(ext)) continue;
    const filePath = path.join(brainDir, entry.name);
    const stat = await fs.stat(filePath).catch(() => null);
    if (!stat || stat.size === 0 || stat.size > MAX_IMAGE_BYTES) continue;
    candidates.push({ filePath, name: entry.name, mtimeMs: stat.mtimeMs });
  }

  if (!candidates.length) return null;
  candidates.sort((a, b) => {
    const aMatch = a.name.startsWith(imageName) ? 1 : 0;
    const bMatch = b.name.startsWith(imageName) ? 1 : 0;
    if (aMatch !== bMatch) return bMatch - aMatch;
    return b.mtimeMs - a.mtimeMs;
  });

  for (const candidate of candidates) {
    const bytes = await fs.readFile(candidate.filePath).catch(() => null);
    const detected = detectImageMime(bytes);
    if (detected) return { bytes, ...detected, filePath: candidate.filePath };
  }
  return null;
}

function classifyMissingImageError(responseText) {
  const text = String(responseText || '').trim();
  if (/503|no capacity|unavailable|overloaded/i.test(text)) {
    return {
      retryable: true,
      message: 'Antigravity image generation is temporarily out of capacity on Google servers (HTTP 503). Please try again shortly.',
    };
  }
  if (/quota|rate limit|429|limit reached/i.test(text)) {
    return { retryable: false, message: 'Antigravity image generation quota or rate limit reached.' };
  }
  if (/authentication required|not signed in|unauthenticated/i.test(text)) {
    return { retryable: false, message: 'Antigravity is not connected. Connect Antigravity to sign in.' };
  }
  const snippet = text.replace(/\s+/g, ' ').slice(0, 220);
  return {
    retryable: false,
    message: snippet ? `Antigravity did not produce an image: ${snippet}` : 'Antigravity did not produce an image.',
  };
}

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Antigravity image generation cancelled.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function runSingleAttempt({ connection, workspaceDir, appDataDir, promptText, imageName, signal, timeoutMs }) {
  await connection.ensureStarted();
  if (signal?.aborted) throw new Error('Antigravity image generation cancelled.');

  let session;
  try {
    session = await connection.request('session/new', { cwd: workspaceDir, mcpServers: [] });
  } catch (error) {
    if (error?.code === AUTH_REQUIRED_CODE || /authentication required/i.test(error?.message || '')) {
      throw new Error('Antigravity is not connected. Connect Antigravity to sign in.');
    }
    throw error;
  }

  const sessionId = session.sessionId;
  const brainDir = path.join(appDataDir, 'brain', sessionId);
  let responseText = '';
  const onAbort = () => connection.notify('session/cancel', { sessionId });

  connection.registerSession(sessionId, {
    onUpdate: (update) => {
      if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
        responseText += update.content.text || '';
      }
    },
    onPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
  });
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    await connection.request('session/set_config_option', {
      sessionId,
      configId: 'thought_level',
      value: 'low',
    }, 10_000).catch(() => {});

    const promptResult = await connection.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: promptText }],
    }, timeoutMs);

    const image = await readGeneratedImageFromBrain(brainDir, imageName);
    return { image, responseText, usage: promptResult?.usage ?? null };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    connection.unregisterSession(sessionId);
    connection.request('session/close', { sessionId }, 10_000).catch(() => {});
    await fs.rm(brainDir, { recursive: true, force: true }).catch(() => {});
    removeAgySessionFiles(sessionId).catch(() => {});
  }
}

/**
 * Generate an image through the local Antigravity CLI (`agy acp`).
 * Retries transient server capacity errors within the overall deadline.
 */
export async function generateAntigravityImage(params, options = {}) {
  const {
    connection = getSharedAcpConnection(),
    signal,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
    appDataDir = agyAppDataDir(),
    workspaceDir = agyWorkspaceDir(),
  } = options;

  const { operation, prompt, aspectRatio } = validateImageRequest(params);
  if (!connection.isInstalled()) {
    throw new Error('The Antigravity CLI (agy) is not installed on this computer.');
  }

  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const attempts = Math.max(1, Number(maxAttempts) || 1);
  let lastError = null;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (signal?.aborted) throw new Error('Antigravity image generation cancelled.');
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw new Error('Antigravity image generation timed out.');

    const imageName = `agnt_img_${crypto.randomBytes(4).toString('hex')}`;
    const promptText = buildImageSubagentPrompt({ imageName, aspectRatio, prompt });
    const { image, responseText, usage } = await runSingleAttempt({
      connection,
      workspaceDir,
      appDataDir,
      promptText,
      imageName,
      signal,
      timeoutMs: remainingMs,
    });

    if (image) {
      return {
        generatedImages: [`data:${image.mime};base64,${image.bytes.toString('base64')}`],
        imageMetadata: {
          provider: 'antigravity',
          model: ANTIGRAVITY_IMAGE_MODEL,
          returnedModel: ANTIGRAVITY_IMAGE_MODEL,
          operation,
          aspectRatio,
          count: 1,
          format: image.format,
          durationMs: Date.now() - startedAt,
          usage,
          cost: null,
        },
      };
    }

    const classified = classifyMissingImageError(responseText);
    lastError = new Error(classified.message);
    const canRetry = classified.retryable && attempt < attempts && (deadline - Date.now()) > retryDelayMs + 5_000;
    if (!canRetry) throw lastError;
    await sleep(retryDelayMs, signal);
  }

  throw lastError || new Error('Antigravity did not produce an image.');
}
