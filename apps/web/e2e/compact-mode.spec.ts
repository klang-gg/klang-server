import { expect, test } from './utils/test.js';
import { API, ORIGIN, openDm, createUser, makeFriends, signIn } from './utils/users.js';

/** In compact mode the author's name does the same as in the normal one. */
test("compact mode: the author's name opens their profile", async ({ browser, playwright }) => {
  const anaCtx = await playwright.request.newContext();
  const luisCtx = await playwright.request.newContext();
  const ana = await createUser(anaCtx, 'Ana');
  const luis = await createUser(luisCtx, 'Luis');
  await makeFriends({ context: anaCtx, user: ana }, { context: luisCtx, user: luis });
  const { channelId } = await openDm(anaCtx, ana, [luis.id]);

  const sent = await luisCtx.post(`${API}/api/v1/channels/${channelId}/messages`, {
    headers: { ...ORIGIN, cookie: luis.cookie },
    data: { content: 'hola desde el compacto' },
  });
  expect(sent.ok()).toBe(true);
  const compact = await anaCtx.patch(`${API}/api/v1/users/@me/settings`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { density: 'compact' },
  });
  expect(compact.ok()).toBe(true);

  const page = await (await browser.newContext()).newPage();
  await signIn(page, ana);
  await page.goto(`/messages/${channelId}`);
  const row = page
    .getByRole('article')
    .filter({ has: page.getByText('hola desde el compacto', { exact: true }) });
  await expect(row).toBeVisible();

  await row.getByRole('button', { name: 'Luis', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Luis' })).toBeVisible();
});
