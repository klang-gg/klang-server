import { endGift, giftTier } from './utils/plans.js';
import { expect, request as apiRequest, test, type Page } from './utils/test.js';
import {
  API,
  ORIGIN,
  openDm,
  createUser,
  makeFriends,
  signIn,
  type TestUser,
} from './utils/users.js';

/**
 * Two status marks read at a glance:
 *
 * - unread private conversations show in the rail, under the direct messages, with their
 *   number, as in Discord: wherever you are you know someone has written to you;
 * - the server's tier, next to its name, and it changes only when the tier changes.
 */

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
  // On registering the username changes, which is what people find her by.
  return { ...user, username: `e2e${suffix}` };
}

async function createServer(user: TestUser, name: string): Promise<{ id: string }> {
  const ctx = await apiRequest.newContext();
  const created = await ctx.post(`${API}/api/v1/guilds`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: { name },
  });
  expect(created.ok()).toBe(true);
  return (await created.json()) as { id: string };
}

async function write(user: TestUser, channelId: string, content: string): Promise<void> {
  const ctx = await apiRequest.newContext();
  const sent = await ctx.post(`${API}/api/v1/channels/${channelId}/messages`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: { content },
  });
  expect(sent.ok()).toBe(true);
}

/** The rail's conversations, in their order. */
function inRail(page: Page) {
  return page.getByRole('navigation', { name: 'Servidores' }).locator('a[href^="/messages/"]');
}

test('unread private messages show in the rail with their number, and go away when read', async ({
  page,
}) => {
  test.setTimeout(60_000);
  const ana = await registered('Ana');
  const server = await createServer(ana, 'Plaza');
  const context = await apiRequest.newContext();
  const luis = await createUser(context, 'Luis');
  const eva = await createUser(await apiRequest.newContext(), 'Eva');
  await makeFriends({ context, user: luis }, { context, user: ana });
  await makeFriends({ context, user: eva }, { context, user: ana });
  const withLuis = await openDm(context, luis, [ana.id]);
  const withEva = await openDm(context, eva, [ana.id]);

  // Ana is in a server, far from the direct messages.
  await signIn(page, ana);
  await page.goto(`/servers/${server.id}`);
  await expect(page.getByRole('navigation', { name: 'Canales de Plaza' })).toBeVisible();
  await expect(inRail(page)).toHaveCount(0);

  await write(luis, withLuis.channelId, 'hola');
  await write(luis, withLuis.channelId, '¿estás?');
  const luisLink = page.getByRole('link', { name: 'Luis', exact: true });
  await expect(luisLink).toBeVisible();
  await expect(luisLink.getByLabel('2 mensajes sin leer')).toHaveText('2');

  // The most recent, on top.
  await write(eva, withEva.channelId, 'buenas');
  await expect(inRail(page).first()).toHaveAccessibleName('Eva');
  await expect(inRail(page).nth(1)).toHaveAccessibleName('Luis');
  await write(luis, withLuis.channelId, 'te espero');
  await expect(inRail(page).first()).toHaveAccessibleName('Luis');
  await expect(luisLink.getByLabel('3 mensajes sin leer')).toHaveText('3');

  // The number is kept by the server: reloading doesn't lose it.
  await page.reload();
  await expect(luisLink.getByLabel('3 mensajes sin leer')).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Eva', exact: true }).getByLabel('1 mensaje sin leer'),
  ).toBeVisible();

  // Clicking opens the conversation, and reading it removes it from the rail. The other stays.
  await luisLink.click();
  await expect(page).toHaveURL(new RegExp(`/messages/${withLuis.channelId}$`));
  await expect(page.getByText('te espero')).toBeVisible();
  await expect(inRail(page)).toHaveCount(1);
  await expect(inRail(page).first()).toHaveAccessibleName('Eva');

  // And it doesn't show again even when moving elsewhere: it's already read.
  await page.goto(`/servers/${server.id}`);
  await expect(page.getByRole('link', { name: 'Eva', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Luis', exact: true })).toHaveCount(0);
});

const DAY = 24 * 60 * 60 * 1000;

test("the server's tier shows next to its name, changes on its own and leads to boosting it", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const ana = await registered('Ana');
  const server = await createServer(ana, 'Taller');
  await signIn(page, ana);
  await page.goto(`/servers/${server.id}`);
  await expect(page.getByRole('navigation', { name: 'Canales de Taller' })).toBeVisible();
  // Without a tier, nothing.
  await expect(page.getByRole('button', { name: /^Tier/ })).toHaveCount(0);

  // A tier arrives through the gateway (an admin gifts it, utils/plans.ts) and the mark shows
  // without reloading.
  const forever = await giftTier(server.id, 1);
  await expect(page.getByRole('button', { name: 'Tier 1', exact: true })).toBeVisible();

  // One that ends on a date (a cancelled one, or a gift until then) says until when. A server
  // has one gift in force at a time: the one with no end goes first.
  const end = new Date(Date.now() + 10 * DAY);
  await endGift(forever);
  await giftTier(server.id, 1, end);
  const until = end.toLocaleDateString('es-ES', { day: 'numeric', month: 'long' });
  const mark = page.getByRole('button', { name: `Tier 1 hasta el ${until}` });
  await expect(mark).toBeVisible();

  // Clicking it leads to boosting the server, not to the menu.
  await mark.click();
  const dialog = page.getByRole('dialog', { name: 'Mejorar el servidor' });
  await expect(dialog).toContainText(`Taller tiene Tier 1 hasta el ${until}`);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);

  // Another server, with Tier 2: another mark.
  const other = await createServer(ana, 'Estudio');
  await giftTier(other.id, 2);
  await page.getByRole('link', { name: 'Estudio' }).click();
  await expect(page.getByRole('button', { name: 'Tier 2', exact: true })).toBeVisible();
});

test('what was written to you while you were away shows in the rail as soon as Klang opens', async ({
  page,
}) => {
  test.setTimeout(60_000);
  const ana = await registered('Ana');
  const context = await apiRequest.newContext();
  const luis = await createUser(context, 'Luis');
  const eva = await createUser(await apiRequest.newContext(), 'Eva');
  await makeFriends({ context, user: luis }, { context, user: ana });
  await makeFriends({ context, user: eva }, { context, user: ana });
  const withLuis = await openDm(context, luis, [ana.id]);
  const withEva = await openDm(context, eva, [ana.id]);

  // Ana doesn't have Klang open: two people write to her.
  await write(luis, withLuis.channelId, 'hola');
  await write(luis, withLuis.channelId, '¿estás?');
  await write(eva, withEva.channelId, 'buenas');

  // She opens Klang (in a server that isn't any of theirs, or in the messages): there they are.
  await signIn(page, ana);
  await page.goto('/messages');
  await expect(inRail(page)).toHaveCount(2);
  await expect(inRail(page).first()).toHaveAccessibleName('Eva');
  await expect(
    page.getByRole('link', { name: 'Luis', exact: true }).getByLabel('2 mensajes sin leer'),
  ).toBeVisible();
});

test("a channel whose last message is a removed tombstone stays read when it's read", async ({
  browser,
}) => {
  const ana = await registered('Ana');
  const luis = await registered('Luis');
  const server = await createServer(ana, 'Lápidas leídas');
  const ctx = await apiRequest.newContext();
  const asAna = { ...ORIGIN, cookie: ana.cookie };

  const detail = (await (
    await ctx.get(`${API}/api/v1/guilds/${server.id}`, { headers: asAna })
  ).json()) as { channels: { id: string; type: string }[] };
  const general = detail.channels.find((c) => c.type === 'text')?.id ?? '';
  const other = (await (
    await ctx.post(`${API}/api/v1/guilds/${server.id}/channels`, {
      headers: asAna,
      data: { type: 'text', name: 'otro' },
    })
  ).json()) as { id: string };
  const { code } = (await (
    await ctx.post(`${API}/api/v1/channels/${general}/invites`, { headers: asAna, data: {} })
  ).json()) as { code: string };
  expect(
    (
      await ctx.post(`${API}/api/v1/invites/${code}`, {
        headers: { ...ORIGIN, cookie: luis.cookie },
      })
    ).ok(),
  ).toBe(true);

  // The channel's last thing is a deleted and removed message: it doesn't show in the list.
  await write(ana, general, 'lo que se ve');
  const removed = (await (
    await ctx.post(`${API}/api/v1/channels/${general}/messages`, {
      headers: asAna,
      data: { content: 'lo que se quita' },
    })
  ).json()) as { id: string };
  for (let time = 0; time < 2; time += 1) {
    const deleted = await ctx.delete(`${API}/api/v1/channels/${general}/messages/${removed.id}`, {
      headers: asAna,
    });
    expect(deleted.status()).toBe(204);
  }

  const page = await (await browser.newContext()).newPage();
  await signIn(page, luis);
  await page.goto(`/servers/${server.id}/${other.id}`);
  const generalRow = page.getByRole('link', { name: /general/ });
  await expect(generalRow.getByText('Sin leer')).toHaveCount(1);

  await generalRow.click();
  await expect(page.getByText('lo que se ve')).toBeVisible();
  await expect(page.getByText('lo que se quita')).toHaveCount(0);

  // On coming back (and after reloading, with whatever the API says), it stays read.
  await page.getByRole('link', { name: /otro/ }).click();
  await expect(generalRow.getByText('Sin leer')).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('link', { name: /otro/ })).toBeVisible();
  await expect(generalRow.getByText('Sin leer')).toHaveCount(0);
});
