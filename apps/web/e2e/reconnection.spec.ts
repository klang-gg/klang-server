import { expect, test, type Page } from './utils/test.js';
import { API, ORIGIN, openDm, createUser, makeFriends, signIn } from './utils/users.js';

/**
 * Two behaviours fixed in October 2026 (docs/03, heartbeat and `TYPING_START`):
 * - "is typing" has to go away as soon as the message arrives, not seconds later;
 * - on coming back after a while without connection, the app recovers on its own, once, and
 *   shows what was written meanwhile. Before, it reconnected several times in a row.
 */

/** The connection notice, with any of its texts. */
function connectionNotice(page: Page) {
  return page
    .getByRole('status')
    .filter({ hasText: /^(Conectando|Recuperando la conexión|Sin conexión.*)$/ });
}

test('"is typing" goes away when the message arrives, and after a while without network everything comes back on its own', async ({
  browser,
  playwright,
}) => {
  test.setTimeout(90_000);
  const anaContext = await playwright.request.newContext();
  const luisContext = await playwright.request.newContext();
  const ana = await createUser(anaContext, 'Ana');
  const luis = await createUser(luisContext, 'Luis');
  await makeFriends({ context: anaContext, user: ana }, { context: luisContext, user: luis });
  const dm = await openDm(anaContext, ana, [luis.id]);

  const asLuis = async (path: string, data: unknown = {}): Promise<void> => {
    const response = await luisContext.post(`${API}${path}`, {
      headers: { ...ORIGIN, cookie: luis.cookie },
      data,
    });
    expect(response.ok(), path).toBe(true);
  };

  const context = await browser.newContext();
  const page = await context.newPage();
  await signIn(page, ana);
  await page.goto(`/messages/${dm.channelId}`);
  await expect(page.getByRole('textbox', { name: 'Escribe un mensaje' })).toBeVisible();

  await test.step('"is typing" turns off with the message', async () => {
    const typing = page.getByRole('status').filter({ hasText: 'Luis está escribiendo' });
    // It's repeated until it arrives: the tab may not have finished connecting (no notice
    // isn't enough, since it waits 1.5 s before showing). Every 2.5 s, so as not to exceed the
    // typing limit (5 every 10 s).
    await expect(async () => {
      await asLuis(`/api/v1/channels/${dm.channelId}/typing`);
      await expect(typing).toBeVisible({ timeout: 2500 });
    }).toPass({ timeout: 20_000 });

    await asLuis(`/api/v1/channels/${dm.channelId}/messages`, {
      content: 'Ya está escrito',
      nonce: crypto.randomUUID(),
    });
    await expect(page.getByText('Ya está escrito')).toBeVisible();
    // The notice lasted 6.5 s: if it goes before 2, the message removed it.
    await expect(typing).toBeHidden({ timeout: 2000 });
  });

  await test.step('without network, Luis writes; when the network is back, it arrives', async () => {
    await context.setOffline(true);
    await asLuis(`/api/v1/channels/${dm.channelId}/messages`, {
      content: 'Mientras no estabas',
      nonce: crypto.randomUUID(),
    });
    // Let the heartbeat deadline pass: that way the previous connection is considered dead.
    await page.waitForTimeout(12_000);
    await context.setOffline(false);

    await expect(page.getByText('Mientras no estabas')).toBeVisible({ timeout: 15_000 });
    await expect(connectionNotice(page)).toBeHidden({ timeout: 15_000 });
  });

  await test.step("and the connection stays: it doesn't drop again shortly after", async () => {
    // Before, it dropped again right after coming back. It must hold for a while and keep
    // receiving.
    await page.waitForTimeout(12_000);
    await expect(connectionNotice(page)).toBeHidden();
    await asLuis(`/api/v1/channels/${dm.channelId}/messages`, {
      content: 'Y esto ya en directo',
      nonce: crypto.randomUUID(),
    });
    await expect(page.getByText('Y esto ya en directo')).toBeVisible({ timeout: 5000 });
  });

  await context.close();
});
