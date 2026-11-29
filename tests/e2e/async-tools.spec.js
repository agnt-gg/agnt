/**
 * Async Tool Stop Button — real browser check against built frontend/dist.
 *
 * Seeds an assistant message containing a running async tool call and verifies
 * that clicking `.stop-async-tool-btn` cancels the execution via
 * `POST /api/async-tools/cancel/:executionId` and removes the Stop button.
 */
import { test, expect, gotoApp } from './fixtures/appFixture.js';

const CONV_ID = 'async-tool-stop-fixture';
const EXEC_ID = 'exec-async-fixture-1';

test.describe('Async Tool Stop Button', () => {
  test('shows Stop button for a running async tool and cancels it on click @ci', async ({ appPage: page }) => {
    const cancelledIds = [];
    await page.route('**/api/async-tools/cancel/*', async (route) => {
      const id = route.request().url().split('/').pop();
      cancelledIds.push(id);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, executionId: id, status: 'cancelled' }),
      });
    });

    await gotoApp(page, '/chat');

    await page.evaluate(({ convId, execId }) => {
      const store = document.querySelector('#app').__vue_app__.config.globalProperties.$store;
      store.commit('chat/ENSURE_CONVERSATION', convId);
      store.commit('chat/SCOPED_SET_MESSAGES', {
        conversationId: convId,
        messages: [
          {
            id: 'msg-user-1',
            role: 'user',
            content: 'Roll a dice in the background',
            timestamp: 1,
            toolCalls: [],
          },
          {
            id: 'msg-assistant-1',
            role: 'assistant',
            content: 'Started the background dice roll.',
            timestamp: 2,
            toolCalls: [
              {
                id: 'tc-async-1',
                name: 'random_number',
                args: { min: 1, max: 6, _executeAsync: true },
                status: 'running',
                result: JSON.stringify({
                  executionId: execId,
                  status: 'running',
                  message: 'Running in background',
                }),
              },
            ],
          },
        ],
      });
      store.commit('chat/SET_ACTIVE_CONVERSATION', convId);
    }, { convId: CONV_ID, execId: EXEC_ID });

    // Tool rows may sit inside a collapsed steps disclosure; open it if needed.
    const stepsToggle = page.locator('.steps-summary').first();
    if (await stepsToggle.isVisible().catch(() => false)) {
      const stopAlreadyVisible = await page.locator('.stop-async-tool-btn').first().isVisible().catch(() => false);
      if (!stopAlreadyVisible) await stepsToggle.click();
    }

    const stopBtn = page.locator('.stop-async-tool-btn').first();
    await expect(stopBtn).toBeVisible({ timeout: 10000 });

    await stopBtn.click();

    await expect.poll(() => cancelledIds).toEqual([EXEC_ID]);
    await expect(page.locator('.stop-async-tool-btn')).toHaveCount(0);
  });
});
