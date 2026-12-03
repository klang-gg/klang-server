import type { Browser, Page } from '@playwright/test';

import { expect, request as apiRequest, test } from './utils/test.js';
import {
  API,
  ORIGIN,
  createUser,
  makeFriends,
  openDm,
  signIn,
  type TestUser,
} from './utils/users.js';

/**
 * "Mark unread" from a message (docs/02 `read_states`, docs/03 `MESSAGE_ACK`), as in
 * Discord: the channel is unread from that message in all your sessions, live, with the counter
 * recomputed; the conversation you're looking at doesn't read it again on its own until you
 * scroll to the bottom, write, or leave and come back; and "New" marks where it starts.
 */

async function fetchApi<T = unknown>(
  who: TestUser,
  method: string,
  path: string,
  data?: unknown,
): Promise<T> {
  const ctx = await apiRequest.newContext();
  const response = await ctx.fetch(`${API}${path}`, {
    method,
    headers: { ...ORIGIN, cookie: who.cookie },
    ...(data === undefined ? {} : { data }),
  });
  expect(response.ok(), `${method} ${path}: ${String(response.status())}`).toBe(true);
  const text = await response.text();
  return (text === '' ? null : JSON.parse(text)) as T;
}

/** A registered account (anonymous ones can't create servers). */
async function registered(name: string): Promise<TestUser> {
  const ctx = await apiRequest.newContext();
  const user = await createUser(ctx, name);
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const claim = await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: {
      username: `e2e${suffix}`,
      displayName: name,
      email: `e2e${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  expect(claim.ok()).toBe(true);
  return { ...user, username: `e2e${suffix}` };
}

const write = (who: TestUser, channelId: string, content: string) =>
  fetchApi(who, 'POST', `/api/v1/channels/${channelId}/messages`, { content });

/** A session of `who` in its own browser context, with a mark that's lost if the page reloads. */
async function session(browser: Browser, who: TestUser, path: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await signIn(page, who);
  await page.goto(path);
  await page.evaluate(() => {
    (window as unknown as { __notReloaded: boolean }).__notReloaded = true;
  });
  return page;
}

async function notReloaded(page: Page): Promise<void> {
  expect(
    await page.evaluate(
      () => (window as unknown as { __notReloaded?: boolean }).__notReloaded === true,
    ),
  ).toBe(true);
}

/** Marks a message unread from its right-click menu. */
async function markUnread(page: Page, text: string): Promise<void> {
  await page.locator('article', { hasText: text }).click({ button: 'right' });
  await page.getByRole('menu').getByRole('menuitem', { name: 'Marcar como no leído' }).click();
}

const newDivider = (page: Page) => page.getByRole('separator', { name: 'Nuevos' });

test('in a server: unread from that message in the other session, held here until scrolling to the bottom', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const ana = await registered('Ana');
  const bea = await createUser(await apiRequest.newContext(), 'Bea');
  const server = await fetchApi<{ id: string; channels: { id: string; type: string }[] }>(
    ana,
    'POST',
    '/api/v1/guilds',
    { name: 'Plaza' },
  );
  const general = server.channels.find((c) => c.type === 'text')?.id ?? '';
  const other = await fetchApi<{ id: string }>(
    ana,
    'POST',
    `/api/v1/guilds/${server.id}/channels`,
    {
      name: 'otro',
      type: 'text',
    },
  );
  const { code } = await fetchApi<{ code: string }>(
    ana,
    'POST',
    `/api/v1/channels/${general}/invites`,
    {},
  );
  await fetchApi(bea, 'POST', `/api/v1/invites/${code}`);
  await write(bea, general, 'primero sin mención');
  await write(bea, general, `<@${ana.id}> esto es para ti`);
  await write(bea, general, 'y el último');

  // The laptop reads #general; the desktop is in `#otro` of the same server.
  const laptop = await session(browser, ana, `/servers/${server.id}/${general}`);
  const desktop = await session(browser, ana, `/servers/${server.id}/${other.id}`);
  const generalOn = (page: Page) =>
    page
      .getByRole('navigation', { name: 'Canales de Plaza' })
      .getByRole('link', { name: /general/ });
  await expect(laptop.getByText('y el último')).toBeVisible();
  await expect(generalOn(desktop)).not.toContainText('Sin leer');

  await test.step('marked unread on the laptop: unread on both, with the mention recounted', async () => {
    await markUnread(laptop, 'primero sin mención');
    // "New" right above the marked message.
    await expect(newDivider(laptop)).toBeVisible();
    await expect(laptop.locator('[data-index]', { has: newDivider(laptop) })).toContainText(
      'primero sin mención',
    );
    for (const page of [laptop, desktop]) {
      await expect(generalOn(page).getByLabel('1 mención')).toBeVisible();
      await expect(page).toHaveTitle('(1) Klang');
    }
    // The open one is the selected row, which doesn't say "Unread"; the other session's does.
    await expect(generalOn(desktop)).toContainText('Sin leer');
    await notReloaded(desktop);
  });

  await test.step('the open conversation keeps it unread, also when something arrives', async () => {
    await laptop.waitForTimeout(1500);
    await expect(laptop).toHaveTitle('(1) Klang');
    await write(bea, general, `<@${ana.id}> otra más`);
    await expect(laptop.getByText('otra más')).toBeVisible();
    await expect(laptop).toHaveTitle('(2) Klang');
    await laptop.waitForTimeout(1000);
    await expect(generalOn(desktop).getByLabel('2 menciones')).toBeVisible();
  });

  await test.step('scrolling to the bottom reads it, in both sessions', async () => {
    await laptop.locator('[role="log"]').hover();
    await laptop.mouse.wheel(0, 600);
    for (const page of [laptop, desktop]) {
      await expect(page).toHaveTitle('Klang');
      await expect(generalOn(page).getByLabel(/menci/)).toHaveCount(0);
    }
    await expect(generalOn(desktop)).not.toContainText('Sin leer');
    // The divider stays where it was until leaving.
    await expect(newDivider(laptop)).toBeVisible();
  });
});

test('in a DM: every message counts, the other session sees it live, and coming back reads it', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const context = await apiRequest.newContext();
  const ana = await createUser(await apiRequest.newContext(), 'Ana');
  const luis = await createUser(await apiRequest.newContext(), 'Luis');
  await makeFriends({ context, user: luis }, { context, user: ana });
  const dm = await openDm(context, luis, [ana.id]);
  await write(luis, dm.channelId, 'uno');
  await write(luis, dm.channelId, 'dos');
  await write(luis, dm.channelId, 'tres');

  const laptop = await session(browser, ana, `/messages/${dm.channelId}`);
  const desktop = await session(browser, ana, '/messages');
  await expect(laptop.getByText('tres')).toBeVisible();
  const luisInRail = desktop
    .getByRole('navigation', { name: 'Servidores' })
    .getByRole('link', { name: 'Luis', exact: true });
  await expect(luisInRail).toHaveCount(0);

  await test.step('marking `dos` unread: two unread on the desktop, live', async () => {
    await markUnread(laptop, 'dos');
    await expect(luisInRail.getByLabel('2 mensajes sin leer')).toHaveText('2');
    await expect(laptop.locator('[data-index]', { has: newDivider(laptop) })).toContainText('dos');
    await notReloaded(desktop);
  });

  await test.step('it stays unread here; leaving and coming back reads it everywhere', async () => {
    await laptop.waitForTimeout(1500);
    await expect(laptop).toHaveTitle('(2) Klang');
    await laptop.getByRole('link', { name: 'Amigos' }).click();
    await expect(
      laptop.getByRole('heading', { level: 1, name: 'Amigos', exact: true }),
    ).toBeVisible();
    await laptop
      .getByRole('navigation', { name: 'Conversaciones' })
      .getByRole('link', { name: /Luis/ })
      .click();
    await expect(laptop.getByText('tres')).toBeVisible();
    await expect(laptop).toHaveTitle('Klang');
    await expect(luisInRail).toHaveCount(0);
  });

  await test.step('marking again and writing reads it too', async () => {
    await markUnread(laptop, 'uno');
    await expect(luisInRail.getByLabel('3 mensajes sin leer')).toBeVisible();
    const composer = laptop.getByRole('textbox', { name: 'Escribe un mensaje' });
    await composer.fill('ya lo leo');
    await composer.press('Enter');
    await expect(luisInRail).toHaveCount(0);
    await expect(laptop).toHaveTitle('Klang');
  });
});
