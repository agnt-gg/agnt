import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { launch } = vi.hoisted(() => ({ launch: vi.fn() }));

vi.mock('puppeteer-core', () => ({ default: { launch } }));
vi.mock('../models/database/index.js', () => ({ default: {} }));
// A path that cannot exist, so no real Chrome can start even if a launch
// ever bypasses the puppeteer mock.
vi.mock('../utils/chrome-detector.js', () => ({ getBestChromePath: () => '/nonexistent/chrome-for-tests' }));
vi.mock('./browserRuntime.js', () => ({ sandboxFlags: () => [] }));
vi.mock('../utils/widgetChangeNotifier.js', () => ({ notifyWidgetChanged: () => {} }));
vi.mock('./widgetProvenance.js', () => ({ isWidgetContentChange: () => false }));

function fakeBrowser({ closeHangs = false } = {}) {
  const handlers = {};
  const chromeProcess = { kill: vi.fn() };
  return {
    connected: true,
    chromeProcess,
    // Fails fast so a capture finishes without driving a real page.
    newPage: vi.fn(async () => { throw new Error('no page in this test'); }),
    on: (event, handler) => { handlers[event] = handler; },
    emit: (event) => handlers[event]?.(),
    close: vi.fn(() => (closeHangs ? new Promise(() => {}) : Promise.resolve())),
    process: () => chromeProcess,
  };
}

function fakeResponse() {
  return { status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}

async function loadService() {
  return (await import('./WidgetDefinitionService.js')).default;
}

const capture = (service) => service.captureThumbnail({ body: { html: '<p>w</p>' } }, fakeResponse());

describe('thumbnail capture browser lifecycle', () => {
  beforeEach(() => {
    vi.resetModules();
    launch.mockReset();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('starts one browser for captures that arrive together', async () => {
    const service = await loadService();
    const browsers = [];
    let releaseLaunches;
    const launchGate = new Promise((resolve) => { releaseLaunches = resolve; });
    launch.mockImplementation(async () => {
      await launchGate;
      const browser = fakeBrowser();
      browsers.push(browser);
      return browser;
    });

    const captures = Array.from({ length: 8 }, () => capture(service));
    // Let every capture get as far as it can before any launch completes.
    await new Promise((resolve) => setTimeout(resolve, 50));
    releaseLaunches();
    await Promise.all(captures);

    expect(launch, 'each extra launch is a Chrome nothing will ever close').toHaveBeenCalledTimes(1);
    expect(browsers[0].newPage).toHaveBeenCalledTimes(8);
  });

  it('retries the launch on the next capture after a failed one', async () => {
    const service = await loadService();
    launch.mockRejectedValueOnce(new Error('chrome failed to start')).mockResolvedValueOnce(fakeBrowser());

    await capture(service);
    await capture(service);

    expect(launch).toHaveBeenCalledTimes(2);
  });

  it('kills Chrome when the idle close does not finish', async () => {
    vi.useFakeTimers();
    const service = await loadService();
    const browser = fakeBrowser({ closeHangs: true });
    launch.mockResolvedValue(browser);

    await capture(service);
    await vi.advanceTimersByTimeAsync(60000);
    expect(browser.close).toHaveBeenCalledTimes(1);
    expect(browser.chromeProcess.kill).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5000);
    expect(browser.chromeProcess.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('kills Chrome on disconnect and launches a fresh one for the next capture', async () => {
    const service = await loadService();
    const first = fakeBrowser();
    const second = fakeBrowser();
    launch.mockResolvedValueOnce(first).mockResolvedValueOnce(second);

    await capture(service);
    first.connected = false;
    first.emit('disconnected');
    expect(first.chromeProcess.kill).toHaveBeenCalledWith('SIGKILL');

    await capture(service);
    expect(launch).toHaveBeenCalledTimes(2);
    expect(second.newPage).toHaveBeenCalledTimes(1);
  });
});
