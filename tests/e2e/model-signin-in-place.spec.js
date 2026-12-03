/**
 * AI models reconnect and disconnect on the Apps page, in Studio and in AGNT One,
 * without the page changing: the real built app in a real browser, clicked the
 * way a person clicks it.
 *
 * The vendors' sign-in services cannot run on a CI runner, so the provider auth
 * endpoints are answered at the browser's network layer, along with the
 * connected list and the health check, which say what the page shows. Every
 * request the page makes for a sign-in is recorded and asserted on.
 */
import { test, expect } from './fixtures/appFixture.js';

const json = (body, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const isLocal = (url) => /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/)/.test(url);

const SHELLS = {
  studio: { name: 'Studio', marker: '[data-testid="studio-apps"]', toast: '.studio-apps-toast' },
  focused: { name: 'AGNT One', marker: '.ui-one [data-testid="one-apps"]', toast: '.focused-toast' },
};

/** What the fake world says: who is connected and whose sign-in is failing. */
function fakeWorld() {
  return {
    connected: new Set(['claude-code', 'openai-codex', 'deepseek']),
    failing: new Set(['claude-code', 'openai-codex', 'deepseek']),
    requests: [],
  };
}

async function installFakes(page, world, uiMode) {
  await page.addInitScript((mode) => {
    localStorage.setItem('uiMode', mode);
    localStorage.setItem('tours_auto_start', 'false');
    // The vendor's page opens in the system browser on desktop; record it instead of opening it.
    window.__openedExternally = [];
    const open = window.open.bind(window);
    window.open = (url, ...rest) => {
      if (/^https:\/\//.test(String(url))) { window.__openedExternally.push(String(url)); return null; }
      return open(url, ...rest);
    };
  }, uiMode);

  const record = (route) => {
    const request = route.request();
    world.requests.push({ method: request.method(), path: new URL(request.url()).pathname, body: request.postDataJSON?.() ?? null });
  };

  await page.route('**/auth/connected', (route) => route.fulfill(json([...world.connected])));
  await page.route((url) => url.pathname.endsWith('/auth/providers') && !isLocal(url.href), (route) =>
    route.fulfill(json([{ id: 'deepseek', name: 'DeepSeek', connection_type: 'apikey', is_global: '1' }])));
  await page.route((url) => url.pathname.includes('/users/connection-health'), (route) => {
    if (route.request().url().includes('connection-health-stream')) return route.abort();
    const providers = [...world.connected].map((provider) => ({ provider, status: world.failing.has(provider) ? 'error' : 'healthy', error: world.failing.has(provider) ? 'token expired' : null }));
    return route.fulfill(json({ success: true, data: { providers } }));
  });
  await page.route(/\/api\/providers\/[^/]+\/auth\/status/, (route) => {
    const id = new URL(route.request().url()).pathname.split('/')[3];
    return route.fulfill(json({ available: world.connected.has(id), apiUsable: world.connected.has(id), disconnected: !world.connected.has(id) }));
  });

  // Claude Code: a sign-in page, then the code it shows pasted back.
  await page.route('**/api/providers/claude-code/auth/capabilities', (route) => route.fulfill(json({ local: true, capabilities: ['status', 'connect-token', 'disconnect', 'refresh', 'oauth-pkce'] })));
  await page.route('**/api/providers/claude-code/auth/oauth/start', (route) => { record(route); return route.fulfill(json({ authUrl: 'https://claude.e2e.test/oauth/authorize', sessionId: 'e2e-session' })); });
  await page.route('**/api/providers/claude-code/auth/oauth/exchange', (route) => {
    record(route);
    world.failing.delete('claude-code');
    return route.fulfill(json({ success: true }));
  });
  await page.route('**/api/providers/claude-code/auth/disconnect', (route) => {
    record(route);
    world.connected.delete('claude-code');
    return route.fulfill(json({ success: true }));
  });

  // Codex: a URL and a one-time code.
  await page.route('**/api/providers/openai-codex/auth/capabilities', (route) => route.fulfill(json({ local: true, capabilities: ['status', 'disconnect', 'device-auth', 'refresh'] })));
  await page.route('**/api/providers/openai-codex/auth/device/start', (route) => {
    record(route);
    return route.fulfill(json({ success: true, sessionId: 'e2e-device', deviceUrl: 'https://auth.openai.e2e.test/codex/device', deviceCode: 'E2E-4821' }));
  });
  await page.route('**/api/providers/openai-codex/auth/device/status**', (route) => {
    record(route);
    world.failing.delete('openai-codex');
    return route.fulfill(json({ success: true, state: 'success' }));
  });

  // DeepSeek: an API key.
  await page.route((url) => url.pathname.endsWith('/auth/apikeys/deepseek'), (route) => {
    record(route);
    world.failing.delete('deepseek');
    return route.fulfill(json({ success: true }));
  });
}

/** Every path the tab showed; an SPA route change counts. */
function trackPages(page) {
  const paths = [];
  page.on('framenavigated', (frame) => { if (frame === page.mainFrame()) paths.push(new URL(frame.url()).pathname); });
  return paths;
}

async function openApps(page, shell) {
  await page.goto('/connectors', { waitUntil: 'domcontentloaded' });
  await expect(page.locator(shell.marker), `the Apps page never rendered. Console:\n${page.__consoleLogs.slice(-20).join('\n')}`).toBeAttached({ timeout: 60000 });
  const apps = page.locator('[data-testid="one-apps"]');
  await expect(apps.locator('[data-section="connections"] h1')).toHaveText('Connections', { timeout: 30000 });
  return apps;
}

/** The row's details; both shells offer its sign-in there. */
async function openDetails(page, apps, id, name) {
  await apps.getByTestId('apps-search').fill(name);
  const row = apps.locator(`.tr.body-row[data-row="${id}"]`);
  await expect(row, `${name} is not on the Apps page`).toBeVisible({ timeout: 30000 });
  await row.locator('.name').click();
  return { row, drawer: page.getByTestId('apps-drawer').getByRole('dialog', { name }) };
}

const dialogOf = (page) => page.locator('.modal-content');

for (const [uiMode, shell] of Object.entries(SHELLS)) {
  test.describe(`AI models on the Apps page, in ${shell.name}`, () => {
    test.setTimeout(120000);

    test(`Reconnect Claude Code, Codex and a DeepSeek key, then Disconnect, without leaving the page @ci`, async ({ appPage: page }) => {
      const world = fakeWorld();
      await installFakes(page, world, uiMode);
      const paths = trackPages(page);
      const apps = await openApps(page, shell);
      // The Apps page's own address (Studio serves it at /plugins); it must never change.
      const home = new URL(page.url()).pathname;
      const startedAt = paths.length;
      const toast = page.locator(shell.toast);
      const dialog = dialogOf(page);

      // Claude Code: Reconnect opens its sign-in page and asks for the code right here.
      let { row, drawer } = await openDetails(page, apps, 'claude-code', 'Claude Code');
      await expect(row).toContainText('Reconnect');
      await drawer.locator('[data-section="status"] button[data-action="signin"]').click();
      await expect(dialog.locator('h3')).toHaveText('Sign in to Claude Code');
      await dialog.locator('input').fill('e2e-code#e2e-state');
      await dialog.locator('.modal-actions button', { hasText: 'Connect' }).click();
      await expect(toast).toHaveText('Claude Code connected.', { timeout: 30000 });
      expect(await page.evaluate(() => window.__openedExternally)).toContain('https://claude.e2e.test/oauth/authorize');
      expect(world.requests).toContainEqual({ method: 'POST', path: '/api/providers/claude-code/auth/oauth/exchange', body: { sessionId: 'e2e-session', codeState: 'e2e-code#e2e-state' } });
      await expect(drawer.locator('[data-section="status"] strong')).toHaveText('Connected', { timeout: 30000 });

      // Codex: Reconnect shows the one-time code right here.
      await page.keyboard.press('Escape');
      ({ row, drawer } = await openDetails(page, apps, 'openai-codex', 'OpenAI Codex'));
      await drawer.locator('[data-section="status"] button[data-action="signin"]').click();
      await expect(dialog.locator('h3')).toHaveText('Sign in to OpenAI Codex');
      await expect(dialog.locator('.modal-message')).toContainText('E2E-4821');
      await dialog.locator('.modal-actions button', { hasText: 'Done' }).click();
      await expect(toast).toHaveText('OpenAI Codex connected.', { timeout: 30000 });
      expect(await page.evaluate(() => window.__openedExternally)).toContain('https://auth.openai.e2e.test/codex/device');
      expect(world.requests.some((r) => r.path === '/api/providers/openai-codex/auth/device/status')).toBe(true);

      // DeepSeek: Reconnect asks for the new key right here.
      await page.keyboard.press('Escape');
      ({ row, drawer } = await openDetails(page, apps, 'deepseek', 'DeepSeek'));
      await drawer.locator('[data-section="status"] button[data-action="signin"]').click();
      await expect(dialog.locator('h3')).toHaveText('Connect DeepSeek');
      await expect(dialog.locator('input')).toHaveAttribute('type', 'password');
      await dialog.locator('input').fill('sk-e2e-new-key');
      await dialog.locator('.modal-actions button', { hasText: 'Connect' }).click();
      await expect(toast).toHaveText('DeepSeek connected.', { timeout: 30000 });
      expect(world.requests.some((r) => r.method === 'POST' && r.path.endsWith('/auth/apikeys/deepseek'))).toBe(true);

      // Claude Code: Disconnect confirms and disconnects right here.
      await page.keyboard.press('Escape');
      ({ row, drawer } = await openDetails(page, apps, 'claude-code', 'Claude Code'));
      await drawer.locator('button[data-action="disconnect"]').click();
      await expect(dialog.locator('h3')).toHaveText('Disconnect Claude Code?');
      await dialog.locator('.modal-actions button', { hasText: 'Disconnect' }).click();
      await expect(toast).toHaveText('Claude Code disconnected.', { timeout: 30000 });
      expect(world.requests.some((r) => r.method === 'POST' && r.path === '/api/providers/claude-code/auth/disconnect')).toBe(true);

      // The page never changed: no Settings, no Studio screen, no second page.
      const after = paths.slice(startedAt);
      expect(after.filter((p) => p !== home), `the tab left the Apps page: ${after.join(' -> ')}`).toEqual([]);
      expect(new URL(page.url()).pathname).toBe(home);
    });
  });
}

test.afterEach(async ({ appPage: page }, testInfo) => {
  if (testInfo.status === testInfo.expectedStatus) return;
  console.log(`[model-signin] failed. Console:\n${(page.__consoleLogs || []).slice(-40).join('\n')}`);
});
