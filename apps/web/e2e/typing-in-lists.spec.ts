import { expect, request as apiRequest, test, type Page } from './utils/test.js';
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
 * "Is typing" from outside the conversation (docs/08, typing in lists;
 * in October 2026, like Fluxer and Discord): in the direct message list,
 * the row of the DM where someone is typing shows the dots; in a server's channel list, the
 * channel's row, with the face of whoever is typing. It goes away when the message arrives or
 * when the notice expires (6.5 s), yours never shows, and the open conversation doesn't repeat
 * it in its row (it already says it above the composer).
 */

async function call(user: TestUser, method: string, path: string, data?: unknown) {
  const ctx = await apiRequest.newContext();
  const response = await ctx.fetch(`${API}${path}`, {
    method,
    headers: { ...ORIGIN, cookie: user.cookie },
    ...(data === undefined ? {} : { data }),
  });
  expect(response.ok(), `${method} ${path}: ${String(response.status())}`).toBe(true);
  const text = await response.text();
  return text === '' ? null : (JSON.parse(text) as unknown);
}

const notifyTyping = (user: TestUser, channelId: string) =>
  call(user, 'POST', `/api/v1/channels/${channelId}/typing`);

const send = (user: TestUser, channelId: string, content: string) =>
  call(user, 'POST', `/api/v1/channels/${channelId}/messages`, {
    content,
    nonce: crypto.randomUUID(),
  });

/** A row's "is typing" mark. */
const mark = (row: ReturnType<Page['locator']>) => row.locator('[data-typing]');

test('"is typing" shows in the DM row and the channel row, and goes away with the message or by itself', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const anaContext = await apiRequest.newContext();
  const luisContext = await apiRequest.newContext();
  const ana = await createUser(anaContext, 'Ana');
  const luis = await createUser(luisContext, 'Luis');
  // Creating a server needs a registered account (docs/00).
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  await call(ana, 'POST', '/api/v1/users/@me/claim', {
    username: `e2e${suffix}`,
    displayName: 'Ana',
    email: `e2e${suffix}@ejemplo.com`,
    password: 'una-contraseña-larga',
  });
  await makeFriends({ context: anaContext, user: ana }, { context: luisContext, user: luis });
  const dm = await openDm(anaContext, ana, [luis.id]);

  const server = (await call(ana, 'POST', '/api/v1/guilds', { name: 'Taller' })) as {
    id: string;
    systemChannelId: string;
  };
  const general = server.systemChannelId;
  const chat = (
    (await call(ana, 'POST', `/api/v1/guilds/${server.id}/channels`, {
      type: 'text',
      name: 'charla',
    })) as { id: string }
  ).id;
  const { code } = (await call(ana, 'POST', `/api/v1/channels/${general}/invites`, {})) as {
    code: string;
  };
  await call(luis, 'POST', `/api/v1/invites/${code}`);

  await signIn(page, ana);
  await page.goto('/messages');
  const dmRow = page
    .getByRole('navigation', { name: 'Conversaciones' })
    .getByRole('listitem')
    .filter({ hasText: 'Luis' });
  await expect(dmRow).toBeVisible();

  await test.step("in the DM list, Luis's row shows he is typing", async () => {
    // Repeated until it arrives: the tab may not have finished connecting. Every 2.5 s, so as
    // not to go over the notice limit (5 every 10 s).
    await expect(async () => {
      await notifyTyping(luis, dm.channelId);
      await expect(mark(dmRow)).toBeVisible({ timeout: 2500 });
    }).toPass({ timeout: 20_000 });
    // For the screen reader, the same phrase as inside the conversation.
    await expect(mark(dmRow)).toContainText('Luis está escribiendo');
  });

  await test.step('the message turns it off at once', async () => {
    await send(luis, dm.channelId, 'Ya está');
    // The notice was valid for 6.5 s: if it goes before 2, the message removed it.
    await expect(mark(dmRow)).toBeHidden({ timeout: 2000 });
  });

  await test.step('without a message, it expires by itself, even with the conversation closed', async () => {
    await notifyTyping(luis, dm.channelId);
    await expect(mark(dmRow)).toBeVisible();
    // Before 6.5 s it stays; past the deadline, it goes without anyone doing anything.
    await page.waitForTimeout(4000);
    await expect(mark(dmRow)).toBeVisible();
    await expect(mark(dmRow)).toBeHidden({ timeout: 5000 });
  });

  await page.goto(`/servers/${server.id}/${general}`);
  const channels = page.getByRole('navigation', { name: 'Canales de Taller' });
  const chatRow = channels.getByRole('link', { name: /^charla/ });
  const generalRow = channels.getByRole('link', { name: /^general/ });
  await expect(chatRow).toBeVisible();

  await test.step("in the server, the #charla row has the dots and Luis's face", async () => {
    await notifyTyping(luis, chat);
    await expect(mark(chatRow)).toBeVisible();
    await expect(mark(chatRow)).toHaveAttribute('data-typing', luis.id);
    await expect(mark(chatRow)).toContainText('Luis está escribiendo');
    // Only in its row: the #general one doesn't find out.
    await expect(mark(generalRow)).toHaveCount(0);
  });

  await test.step('in the open channel it is said above the composer, not in its row', async () => {
    await notifyTyping(luis, general);
    await expect(
      page.getByRole('status').filter({ hasText: 'Luis está escribiendo' }),
    ).toBeVisible();
    await expect(mark(generalRow)).toHaveCount(0);
  });

  await test.step('yours never shows', async () => {
    await notifyTyping(luis, chat);
    await notifyTyping(ana, chat);
    // Luis's stays in #charla; Ana's doesn't: only he is in the mark.
    await page.waitForTimeout(500);
    await expect(mark(chatRow)).toHaveAttribute('data-typing', luis.id);
  });

  await test.step("Luis's message in #charla turns it off", async () => {
    await send(luis, chat, 'Hola, taller');
    await expect(mark(chatRow)).toBeHidden({ timeout: 2000 });
  });
});
