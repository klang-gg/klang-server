import { expect, test } from './utils/test.js';
import { API, ORIGIN, openDm, createUser, makeFriends, signIn } from './utils/users.js';

/**
 * The startup asks for the open channel's history in parallel with the connection. What is
 * sent between that page and the subscription doesn't come through the gateway: the first
 * READY has to catch it up (lib/messages.ts, `catchUpWithReady`). CI caught it once in the GIFs.
 */
test('a message sent between the history and the READY shows without changing channel', async ({
  browser,
  playwright,
}) => {
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  const { channelId } = await openDm(ca, ana, [luis.id]);

  const luisPage = await (await browser.newContext()).newPage();
  let historyLoaded = false;
  luisPage.on('response', (r) => {
    if (r.url().includes(`/channels/${channelId}/messages?`)) historyLoaded = true;
  });
  // The connection takes 3 s: the history comes first.
  await luisPage.route(`${API}/api/v1/gateway/ticket`, async (route) => {
    await new Promise((done) => setTimeout(done, 3000));
    await route.continue();
  });
  await signIn(luisPage, luis);
  await luisPage.goto(`/messages/${channelId}`);
  await expect.poll(() => historyLoaded).toBe(true);
  await expect(luisPage.getByText('Todavía no hay nada por aquí')).toBeVisible();
  const sent = await ca.post(`${API}/api/v1/channels/${channelId}/messages`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { content: 'llegó en el hueco', nonce: String(Date.now()) },
  });
  expect(sent.status()).toBe(201);
  await expect(luisPage.getByText('llegó en el hueco')).toBeVisible({ timeout: 10_000 });
});
