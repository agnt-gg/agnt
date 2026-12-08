import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE_AGY = path.join(here, '__fixtures__', 'fakeAgy.mjs');
const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agnt-acp-img-'));
process.env.AGNT_AGY_GEMINI_HOME = tempHome;

const { AcpConnection } = await import('./acpConnection.js');
const { AntigravityAcpAuthManager } = await import('./AntigravityAcpAuthManager.js');
const {
  generateAntigravityImage,
  antigravitySubscriptionSignedIn,
  resolveAntigravityAspectRatio,
  detectImageMime,
} = await import('./antigravityImageTransport.js');

const connections = [];
function connectionWith(env = {}) {
  const connection = new AcpConnection({
    command: process.execPath,
    args: [FAKE_AGY],
    env: { ...process.env, AGNT_AGY_GEMINI_HOME: tempHome, ...env },
  });
  connections.push(connection);
  return connection;
}

afterAll(async () => {
  await Promise.all(connections.map((c) => c.stop()));
  fs.rmSync(tempHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('aspect ratio and image magic detection', () => {
  it('maps explicit aspectRatio and OpenAI sizes cleanly', () => {
    expect(resolveAntigravityAspectRatio('16:9', '1024x1024')).toBe('16:9');
    expect(resolveAntigravityAspectRatio(undefined, '1536x1024')).toBe('3:2');
    expect(resolveAntigravityAspectRatio(undefined, '1024x1792')).toBe('9:16');
    expect(resolveAntigravityAspectRatio('bogus', undefined)).toBe('1:1');
  });

  it('detects PNG, JPEG, and WebP from bytes and rejects garbage', () => {
    expect(detectImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]))).toEqual({ mime: 'image/png', format: 'png' });
    expect(detectImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]))).toEqual({ mime: 'image/jpeg', format: 'jpeg' });
    expect(detectImageMime(Buffer.from('RIFF1234WEBP'))).toEqual({ mime: 'image/webp', format: 'webp' });
    expect(detectImageMime(Buffer.from('hello world!!!'))).toBeNull();
  });
});

describe('generateAntigravityImage over ACP', () => {
  it('generates an image, returns a validated data URI, and cleans up the brain folder', async () => {
    const connection = connectionWith({ FAKE_AGY_IMAGE_MODE: 'ok' });
    const out = await generateAntigravityImage(
      { imagePrompt: 'a sunlit painting studio', aspectRatio: '16:9' },
      { connection, retryDelayMs: 10 },
    );

    expect(out.generatedImages).toHaveLength(1);
    expect(out.generatedImages[0]).toMatch(/^data:image\/jpeg;base64,/);
    expect(out.imageMetadata).toMatchObject({
      provider: 'antigravity',
      model: 'nano-banana-2',
      returnedModel: 'nano-banana-2',
      aspectRatio: '16:9',
      format: 'jpeg',
      count: 1,
      usage: { inputTokens: 1500, outputTokens: 120, totalTokens: 1620 },
    });

    const brainRoot = path.join(tempHome, 'agnt-acp', 'brain');
    const leftover = fs.existsSync(brainRoot) ? fs.readdirSync(brainRoot) : [];
    expect(leftover).toEqual([]);
  });

  it('supports PNG output as well', async () => {
    const connection = connectionWith({ FAKE_AGY_IMAGE_MODE: 'ok', FAKE_AGY_IMAGE_FORMAT: 'png' });
    const out = await generateAntigravityImage({ imagePrompt: 'a crisp icon' }, { connection, retryDelayMs: 10 });
    expect(out.generatedImages[0]).toMatch(/^data:image\/png;base64,/);
    expect(out.imageMetadata.format).toBe('png');
  });

  it('retries once on transient 503 capacity errors and succeeds when capacity recovers', async () => {
    const connection = connectionWith({ FAKE_AGY_IMAGE_MODE: 'flaky_503' });
    const out = await generateAntigravityImage(
      { imagePrompt: 'a mountain lake' },
      { connection, maxAttempts: 2, retryDelayMs: 10 },
    );
    expect(out.generatedImages).toHaveLength(1);
    expect(out.generatedImages[0]).toMatch(/^data:image\/jpeg;base64,/);
  });

  it('reports a clear capacity error when all attempts hit 503', async () => {
    const connection = connectionWith({ FAKE_AGY_IMAGE_MODE: 'always_503' });
    await expect(
      generateAntigravityImage({ imagePrompt: 'a lighthouse' }, { connection, maxAttempts: 2, retryDelayMs: 10 }),
    ).rejects.toThrow(/out of capacity.*503/i);
  });

  it('does not retry quota errors', async () => {
    const connection = connectionWith({ FAKE_AGY_IMAGE_MODE: 'quota' });
    await expect(
      generateAntigravityImage({ imagePrompt: 'a lighthouse' }, { connection, maxAttempts: 3, retryDelayMs: 10 }),
    ).rejects.toThrow(/quota or rate limit/i);
  });

  it('rejects corrupt non-image files', async () => {
    const connection = connectionWith({ FAKE_AGY_IMAGE_MODE: 'corrupt' });
    await expect(
      generateAntigravityImage({ imagePrompt: 'a lighthouse' }, { connection, maxAttempts: 1 }),
    ).rejects.toThrow(/did not produce an image/i);
  });

  it('cancels unexpected permission requests rather than allowing side effects', async () => {
    const connection = connectionWith({ FAKE_AGY_IMAGE_MODE: 'permission' });
    await expect(
      generateAntigravityImage({ imagePrompt: 'a lighthouse' }, { connection, maxAttempts: 1 }),
    ).rejects.toThrow(/PERMISSION:cancelled/);
  });

  it('reports disconnected CLI cleanly', async () => {
    const connection = connectionWith({ FAKE_AGY_AUTH: 'missing' });
    await expect(
      generateAntigravityImage({ imagePrompt: 'a lighthouse' }, { connection }),
    ).rejects.toThrow(/Antigravity is not connected/i);
  });

  it('rejects unsupported operations and multi-image requests before dispatch', async () => {
    const connection = new AcpConnection({ resolveBinary: () => null });
    await expect(generateAntigravityImage({ imagePrompt: 'x', imageOperation: 'Edit' }, { connection })).rejects.toThrow(/Generate/);
    await expect(generateAntigravityImage({ imagePrompt: 'x', numberOfImages: 2 }, { connection })).rejects.toThrow(/one image/);
    await expect(generateAntigravityImage({ imagePrompt: '   ' }, { connection })).rejects.toThrow(/prompt/i);
    await expect(generateAntigravityImage({ imagePrompt: 'x' }, { connection })).rejects.toThrow(/not installed/i);
  });

  it('reports signed-in status through the auth manager', async () => {
    const signedInManager = new AntigravityAcpAuthManager({ connection: connectionWith() });
    const signedOutManager = new AntigravityAcpAuthManager({ connection: connectionWith({ FAKE_AGY_AUTH: 'missing' }) });
    expect(await antigravitySubscriptionSignedIn(signedInManager)).toBe(true);
    expect(await antigravitySubscriptionSignedIn(signedOutManager)).toBe(false);
  });
});
