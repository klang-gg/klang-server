import { expect, request as apiRequest, test, type Browser, type Page } from './utils/test.js';
import { API, ORIGIN, openDm, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * Pinning conversations (docs/03, pinned conversations; 19 October 2026), in the real app: a
 * DM pinned from its right click goes up to the "Pinned" section, at the very top, with its
 * pin; in another tab with the same account too, right away; after reloading it stays (it
 * comes in the `READY`); and unpinned from the other tab it goes back to its place by activity
 * in both.
 */

async function write(who: TestUser, channelId: string, content: string): Promise<void> {
  const ctx = await apiRequest.newContext();
  const response = await ctx.post(`${API}/api/v1/channels/${channelId}/messages`, {
    headers: { ...ORIGIN, cookie: who.cookie },
    data: { content },
  });
  expect(response.ok(), `write: ${String(response.status())}`).toBe(true);
}

/** A tab with someone's session, in its own context. */
async function tab(browser: Browser, who: TestUser, path: string): Promise<Page> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await signIn(page, who);
  await page.goto(path);
  return page;
}

const list = (page: Page) => page.getByRole('navigation', { name: 'Conversaciones' });

/**
 * The conversations' names, top to bottom: in each row, the first line that isn't the avatar's
 * initial.
 */
const inOrder = (page: Page) => async () =>
  (await list(page).getByRole('listitem').allInnerTexts()).map(
    (text) =>
      text
        .split('\n')
        .map((line) => line.trim())
        .find((line) => line.length > 1) ?? '',
  );

const pinnedHeading = (page: Page) =>
  list(page).getByRole('heading', { name: 'Fijadas', exact: true });

test('pinning a DM moves it to the top, also in another tab, and unpinning puts it back', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const ca = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  const [bea, carla, dani] = await Promise.all(
    ['Bea', 'Carla', 'Dani'].map(async (name) => createUser(await apiRequest.newContext(), name)),
  );
  if (!bea || !carla || !dani) throw new Error('People missing.');
  const withBea = await openDm(ca, ana, [bea.id]);
  const withCarla = await openDm(ca, ana, [carla.id]);
  const withDani = await openDm(ca, ana, [dani.id]);
  // By activity: Dani, Carla and Bea, the quietest.
  await write(bea, withBea.channelId, 'hola');
  await write(carla, withCarla.channelId, 'hola');
  await write(dani, withDani.channelId, 'hola');

  const page = await tab(browser, ana, '/messages');
  const other = await tab(browser, ana, '/messages');
  for (const p of [page, other]) {
    await expect.poll(inOrder(p)).toEqual(['Dani', 'Carla', 'Bea']);
    await expect(pinnedHeading(p)).toHaveCount(0);
  }

  await test.step('it is pinned from its right click and goes up to "Pinned", with its pin', async () => {
    await list(page).getByRole('link', { name: /Bea/ }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Fijar conversación' }).click();
    // Right away, with the pointer still over the list.
    await expect(pinnedHeading(page)).toBeVisible();
    await expect.poll(inOrder(page)).toEqual(['Bea', 'Dani', 'Carla']);
    await expect(
      list(page).getByRole('link', { name: /Bea/ }).getByRole('img', { name: 'Fijada' }),
    ).toBeVisible();
    await expect(
      list(page).getByRole('link', { name: /Dani/ }).getByRole('img', { name: 'Fijada' }),
    ).toHaveCount(0);
  });

  await test.step('in the other tab too, without reloading', async () => {
    await expect(pinnedHeading(other)).toBeVisible();
    await expect.poll(inOrder(other)).toEqual(['Bea', 'Dani', 'Carla']);
  });

  await test.step('a new message moves the rest, not the pinned one', async () => {
    await write(carla, withCarla.channelId, '¿sigues?');
    await page.mouse.move(900, 400);
    await expect.poll(inOrder(page)).toEqual(['Bea', 'Carla', 'Dani']);
  });

  await test.step('after reloading it stays pinned (it comes in the READY)', async () => {
    await page.reload();
    await expect(pinnedHeading(page)).toBeVisible();
    await expect.poll(inOrder(page)).toEqual(['Bea', 'Carla', 'Dani']);
  });

  await test.step('it is unpinned from the other tab and goes back to its place in both', async () => {
    await list(other).getByRole('link', { name: /Bea/ }).click({ button: 'right' });
    await other.getByRole('menuitem', { name: 'Desfijar conversación' }).click();
    for (const p of [other, page]) {
      await expect(pinnedHeading(p)).toHaveCount(0);
      await expect.poll(inOrder(p)).toEqual(['Carla', 'Dani', 'Bea']);
      await expect(
        list(p).getByRole('link', { name: /Bea/ }).getByRole('img', { name: 'Fijada' }),
      ).toHaveCount(0);
    }
  });
});
