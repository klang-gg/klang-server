import { expect, request as apiRequest, test, type Browser, type Page } from './utils/test.js';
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
 * Several sessions of the same person (docs/03, multiple sessions;
 * 20 October 2026): the same account open in two browsers (the desktop and the laptop). What's
 * done in one reaches the other right away, without reloading.
 *
 * - Reading a channel with a mention in one session turns off, in the other, the dot, the
 *   channel's and the rail's mention and the title's "(1)" (`MESSAGE_ACK`).
 * - "Mark as read" on a server: one request and one event for all its channels
 *   (`MESSAGE_ACK_BULK`), and in the other session everything turns off.
 * - What you write doesn't show unread in your other session, not after reloading either (the
 *   API marks it read on saving it), and the session that writes doesn't mark it read again.
 * - A setting (the theme) and closing a DM reach the other session right away
 *   (`USER_SETTINGS_UPDATE`, `CHANNEL_DELETE`): what already worked, so that it doesn't break.
 */

async function fetchApi<T>(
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

/**
 * A session of `who` in its own browser context (its cookies, its gateway connection), with a
 * mark on the window that's lost if the page reloads.
 */
async function session(browser: Browser, who: TestUser, path: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await signIn(page, who);
  await page.goto(path);
  await page.evaluate(() => {
    (window as unknown as { __notReloaded: boolean }).__notReloaded = true;
  });
  return page;
}

/** That the page is still the same: what came from the other session arrived without reloading. */
async function notReloaded(page: Page): Promise<void> {
  expect(
    await page.evaluate(
      () => (window as unknown as { __notReloaded?: boolean }).__notReloaded === true,
    ),
  ).toBe(true);
}

interface Server {
  readonly id: string;
  readonly channels: readonly { id: string; type: string; name: string }[];
}

/** A server of `owner`'s with `general` and `otro`, and `guest` inside. */
async function serverWithTwo(owner: TestUser, guest: TestUser, name: string) {
  const server = await fetchApi<Server>(owner, 'POST', '/api/v1/guilds', { name });
  const general = server.channels.find((c) => c.type === 'text')?.id ?? '';
  const other = await fetchApi<{ id: string }>(
    owner,
    'POST',
    `/api/v1/guilds/${server.id}/channels`,
    {
      name: 'otro',
      type: 'text',
    },
  );
  const { code } = await fetchApi<{ code: string }>(
    owner,
    'POST',
    `/api/v1/channels/${general}/invites`,
    {},
  );
  await fetchApi(guest, 'POST', `/api/v1/invites/${code}`);
  return { id: server.id, general, other: other.id };
}

test('reading a mention in one session turns it off in the other: the dot, the number and the title', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const ana = await registered('Ana');
  const bea = await createUser(await apiRequest.newContext(), 'Bea');
  const plaza = await serverWithTwo(ana, bea, 'Plaza');

  // The laptop, on the friends list; the desktop, in another channel of the same server.
  const laptop = await session(browser, ana, '/messages');
  const desktop = await session(browser, ana, `/servers/${plaza.id}/${plaza.other}`);
  const general = desktop
    .getByRole('navigation', { name: 'Canales de Plaza' })
    .getByRole('link', { name: /general/ });
  await expect(general).toBeVisible();
  await expect(laptop.getByRole('link', { name: 'Plaza', exact: true })).toBeVisible();

  await test.step('a mention arrives: both sessions count it', async () => {
    await write(bea, plaza.general, `<@${ana.id}> ¿vienes?`);
    for (const page of [laptop, desktop]) {
      await expect(
        page.getByRole('link', { name: 'Plaza', exact: true }).getByLabel('1 mención'),
      ).toBeVisible();
      await expect(page).toHaveTitle('(1) Klang');
    }
    await expect(general.getByLabel('1 mención')).toBeVisible();
    await expect(general).toContainText('Sin leer');
  });

  await test.step("it's read on the laptop, and on the desktop everything turns off without reloading", async () => {
    await laptop.getByRole('link', { name: 'Plaza', exact: true }).click();
    await laptop
      .getByRole('navigation', { name: 'Canales de Plaza' })
      .getByRole('link', { name: /general/ })
      .click();
    await expect(laptop.getByText('¿vienes?')).toBeVisible();
    await expect(laptop).toHaveTitle('Klang');

    await expect(desktop).toHaveTitle('Klang');
    await expect(general.getByLabel('1 mención')).toHaveCount(0);
    await expect(general).not.toContainText('Sin leer');
    await expect(
      desktop.getByRole('link', { name: 'Plaza', exact: true }).getByLabel('1 mención'),
    ).toHaveCount(0);
    await notReloaded(desktop);
  });
});

test('"Mark as read" on a server in one session turns it off in the other, in one go', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const ana = await registered('Ana');
  const bea = await createUser(await apiRequest.newContext(), 'Bea');
  const plaza = await serverWithTwo(ana, bea, 'Plaza');

  const laptop = await session(browser, ana, '/messages');
  const desktop = await session(browser, ana, '/messages');
  const iconOf = (page: Page) => page.getByRole('link', { name: 'Plaza', exact: true });
  await expect(iconOf(desktop)).toBeVisible();

  await write(bea, plaza.general, `<@${ana.id}> en general`);
  await write(bea, plaza.other, `<@${ana.id}> y en otro`);
  for (const page of [laptop, desktop]) {
    await expect(iconOf(page).getByLabel('2 menciones')).toBeVisible();
    await expect(page).toHaveTitle('(2) Klang');
  }

  // A single request for both channels, and a single event to the other sessions.
  const marked = laptop.waitForResponse(
    (r) => r.url().endsWith('/users/@me/read-states') && r.request().method() === 'PUT',
  );
  await iconOf(laptop).click({ button: 'right' });
  await laptop.getByRole('menu').getByRole('menuitem', { name: 'Marcar como leído' }).click();
  const response = await marked;
  expect(response.status()).toBe(204);
  const sent = JSON.parse(response.request().postData() ?? '{}') as {
    readStates?: { channelId: string }[];
  };
  expect(sent.readStates?.map((l) => l.channelId).sort()).toEqual(
    [plaza.general, plaza.other].sort(),
  );

  await expect(laptop).toHaveTitle('Klang');
  await expect(desktop).toHaveTitle('Klang');
  await expect(iconOf(desktop).getByLabel('2 menciones')).toHaveCount(0);
  await notReloaded(desktop);
});

test("what you write in one session doesn't show unread in the other, not after reloading either, and isn't marked twice", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const ana = await registered('Ana');
  const bea = await createUser(await apiRequest.newContext(), 'Bea');
  const plaza = await serverWithTwo(ana, bea, 'Plaza');

  const laptop = await session(browser, ana, `/servers/${plaza.id}/${plaza.other}`);
  const desktop = await session(browser, ana, `/servers/${plaza.id}/${plaza.general}`);
  const general = laptop
    .getByRole('navigation', { name: 'Canales de Plaza' })
    .getByRole('link', { name: /general/ });
  await expect(general).toBeVisible();

  // What the desktop marks as read (the message of each `PUT …/read-state`).
  const marked: string[] = [];
  desktop.on('request', (request) => {
    if (request.url().includes('read-state')) {
      const { messageId } = JSON.parse(request.postData() ?? '{}') as { messageId?: string };
      marked.push(messageId ?? '');
    }
  });

  const field = desktop.getByLabel('Escribe un mensaje');
  const sent = desktop.waitForResponse(
    (r) =>
      r.url().endsWith(`/channels/${plaza.general}/messages`) && r.request().method() === 'POST',
  );
  await field.fill('ya estoy aquí');
  await field.press('Enter');
  const { id: mine } = (await (await sent).json()) as { id: string };
  await expect(desktop.getByText('ya estoy aquí')).toBeVisible();

  // On the laptop, no dot: it's yours.
  await expect(general).not.toContainText('Sin leer');
  // And the database also has it as read (the API marks it on saving it): after reloading,
  // the same.
  await laptop.waitForTimeout(500);
  await laptop.reload();
  await expect(general).toBeVisible();
  await expect(general).not.toContainText('Sin leer');
  // The desktop hasn't had to mark its own message read.
  expect(marked).not.toContain(mine);
});

test('a setting and closing a DM in one session show in the other right away', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  // Each with its own request context (utils/users.ts, `createUser`).
  const anaCtx = await apiRequest.newContext();
  const beaCtx = await apiRequest.newContext();
  const ana = await createUser(anaCtx, 'Ana');
  const bea = await createUser(beaCtx, 'Bea');
  await makeFriends({ context: anaCtx, user: ana }, { context: beaCtx, user: bea });
  const withBea = await openDm(anaCtx, ana, [bea.id]);

  const desktop = await session(browser, ana, '/messages');
  const inList = desktop.locator(`a[href="/messages/${withBea.channelId}"]`);
  await expect(inList.first()).toBeVisible();
  const theme = () => desktop.evaluate(() => document.documentElement.dataset['theme']);
  const before = await theme();
  const other = before === 'light' ? 'dark' : 'light';

  // The laptop (another session of the same account) changes the theme and closes the DM.
  await fetchApi(ana, 'PATCH', '/api/v1/users/@me/settings', { theme: other });
  await expect.poll(theme).toBe(other);

  await fetchApi(ana, 'DELETE', `/api/v1/channels/${withBea.channelId}`);
  await expect(inList).toHaveCount(0);
  await notReloaded(desktop);
});
