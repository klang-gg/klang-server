import { expect, request as apiRequest, test, type Browser, type Page } from './utils/test.js';
import { API, ORIGIN, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * A server's notification level and muting a category (docs/03, notification level and
 * muting; Klang 0.0.24), in the real app:
 *
 * - "Notifications › All messages" from the rail's right click: a plain message sounds and,
 *   with the tab behind, notifies. "Nothing": not even a mention of you sounds or notifies,
 *   but its number stays in the rail. It's kept after reloading (it comes in the READY).
 * - A category muted from its right click: its channels look dimmed, it too, and a message
 *   inside doesn't make the server show as unread.
 *
 * Nothing is heard: what's played in Web Audio is recorded, as in message-sound.spec (a
 * message's sound is recognised by its buffer's duration, 0.9 s), and the notifications by
 * wrapping the browser's `Notification`. "The tab behind" is imitated by answering `hidden`.
 */

const MESSAGE = 0.9;
/** What has to pass between two message sounds (sounds.ts), with margin. */
const QUIET_MS = 2_300;

interface SystemNotification {
  readonly title: string;
  readonly body: string;
}

/** Records what plays and the notifications; `__behind` acts as if the tab were behind. */
async function spy(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as {
      __sounds: number[];
      __notifications: SystemNotification[];
      __behind: boolean;
      Notification: unknown;
    };
    w.__sounds = [];
    w.__notifications = [];
    w.__behind = false;

    type Method = (this: AudioBufferSourceNode, ...args: number[]) => void;
    const proto = AudioBufferSourceNode.prototype;
    const start = Object.getOwnPropertyDescriptor(proto, 'start')?.value as Method;
    Object.defineProperty(proto, 'start', {
      value: function (this: AudioBufferSourceNode, ...args: number[]) {
        w.__sounds.push(Math.round((this.buffer?.duration ?? 0) * 10) / 10);
        start.apply(this, args);
      },
    });

    Object.defineProperty(document, 'visibilityState', {
      get: () => (w.__behind ? 'hidden' : 'visible'),
    });
    Object.defineProperty(document, 'hidden', { get: () => w.__behind });
    document.hasFocus = () => !w.__behind;

    class SpyNotification {
      static readonly permission: NotificationPermission = 'granted';
      static requestPermission(): Promise<NotificationPermission> {
        return Promise.resolve('granted');
      }
      onclick: (() => void) | null = null;
      constructor(title: string, options?: NotificationOptions) {
        w.__notifications.push({ title, body: options?.body ?? '' });
      }
      close(): void {
        // Nothing to remove.
      }
    }
    w.Notification = SpyNotification;
  });
}

const messageSounds = (page: Page) =>
  page.evaluate(
    (duration) =>
      (window as unknown as { __sounds: number[] }).__sounds.filter((d) => d === duration).length,
    MESSAGE,
  );

const systemNotifications = (page: Page) =>
  page.evaluate(
    () => (window as unknown as { __notifications: SystemNotification[] }).__notifications,
  );

async function setBehind(page: Page, behind: boolean): Promise<void> {
  await page.evaluate((value) => {
    (window as unknown as { __behind: boolean }).__behind = value;
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event(value ? 'blur' : 'focus'));
  }, behind);
}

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

const write = (who: TestUser, channelId: string, content: string) =>
  fetchApi(who, 'POST', `/api/v1/channels/${channelId}/messages`, { content });

/** Bea's server, with Ana inside. */
async function serverWithAna(name: string) {
  const bea = await registered('Bea');
  const ana = await createUser(await apiRequest.newContext(), 'Ana');
  const server = await fetchApi<{
    id: string;
    channels: { id: string; type: string; name: string }[];
  }>(bea, 'POST', '/api/v1/guilds', { name });
  const first = server.channels.find((c) => c.type === 'text');
  const general = first?.id ?? '';
  const { code } = await fetchApi<{ code: string }>(
    bea,
    'POST',
    `/api/v1/channels/${general}/invites`,
    {},
  );
  await fetchApi(ana, 'POST', `/api/v1/invites/${code}`);
  return { bea, ana, server, general, generalName: first?.name ?? '' };
}

/** A tab with someone's session and the spy set. */
async function tab(browser: Browser, who: TestUser, path: string): Promise<Page> {
  const context = await browser.newContext({ permissions: ['notifications'] });
  const page = await context.newPage();
  await spy(page);
  await signIn(page, who);
  await page.goto(path);
  return page;
}

/** Picks a level in the server's "Notifications ›" from the rail's right click. */
async function chooseLevel(page: Page, guildId: string, server: string, level: RegExp) {
  await page.getByRole('link', { name: server, exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Avisos' }).hover();
  const saved = page.waitForResponse(
    (r) =>
      r.url().endsWith(`/users/@me/guilds/${guildId}/notification-level`) &&
      r.request().method() === 'PUT',
  );
  await page.getByRole('menuitemradio', { name: level }).click();
  expect((await saved).ok()).toBe(true);
}

test('"All messages" makes a plain message sound and notify; "Nothing" silences even a mention', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const { bea, ana, server, general } = await serverWithAna('Mensajes');
  const page = await tab(browser, ana, '/messages');
  await expect(page.getByRole('link', { name: 'Mensajes', exact: true })).toBeVisible();

  await test.step('by default ("only mentions") a plain message is silent', async () => {
    await write(bea, general, 'hola a todos');
    await page.waitForTimeout(1_500);
    expect(await messageSounds(page)).toBe(0);
  });

  await test.step('"All messages": the menu marks it, and a plain message sounds', async () => {
    await chooseLevel(page, server.id, 'Mensajes', /^Todos los mensajes/);
    await page.getByRole('link', { name: 'Mensajes', exact: true }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Avisos' }).hover();
    await expect(page.getByRole('menuitemradio', { name: /^Todos los mensajes/ })).toBeChecked();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');

    await write(bea, general, 'otra cosa');
    await expect.poll(() => messageSounds(page), { timeout: 10_000 }).toBe(1);
  });

  await test.step('with the tab behind, it notifies too', async () => {
    await page.waitForTimeout(QUIET_MS);
    await setBehind(page, true);
    await write(bea, general, 'y otra más');
    await expect
      .poll(() => systemNotifications(page), { timeout: 10_000 })
      .toEqual([expect.objectContaining({ body: 'y otra más' })]);
    await setBehind(page, false);
  });

  await test.step('it stays after reloading: it comes in the READY', async () => {
    await page.reload();
    await expect(page.getByRole('link', { name: 'Mensajes', exact: true })).toBeVisible();
    await page.getByRole('link', { name: 'Mensajes', exact: true }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Avisos' }).hover();
    await expect(page.getByRole('menuitemradio', { name: /^Todos los mensajes/ })).toBeChecked();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
  });

  await test.step('"Nothing": a mention of you neither sounds nor notifies, but its number shows', async () => {
    await chooseLevel(page, server.id, 'Mensajes', /^Nada/);
    const before = await messageSounds(page);
    await page.waitForTimeout(QUIET_MS);
    await setBehind(page, true);
    await write(bea, general, `<@${ana.id}> mira esto`);
    await expect(page.getByLabel('1 mención', { exact: true })).toBeVisible();
    await page.waitForTimeout(1_500);
    expect(await messageSounds(page)).toBe(before);
    // The reload emptied the spy: nothing new since.
    expect(await systemNotifications(page)).toEqual([]);
    await setBehind(page, false);
  });

  await test.step('back to "Only mentions", the mention sounds again', async () => {
    await chooseLevel(page, server.id, 'Mensajes', /^Solo menciones/);
    const before = await messageSounds(page);
    await write(bea, general, `<@${ana.id}> ¿y ahora?`);
    await expect.poll(() => messageSounds(page), { timeout: 10_000 }).toBe(before + 1);
  });

  await page.context().close();
});

test('a category muted from its right click dims its channels and quiets the server', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const { bea, ana, server, general, generalName } = await serverWithAna('Categorías');
  const category = await fetchApi<{ id: string }>(
    bea,
    'POST',
    `/api/v1/guilds/${server.id}/channels`,
    { type: 'category', name: 'Ruidosa' },
  );
  const inside = await fetchApi<{ id: string }>(
    bea,
    'POST',
    `/api/v1/guilds/${server.id}/channels`,
    { type: 'text', name: 'dentro', parentId: category.id },
  );

  const page = await tab(browser, ana, `/servers/${server.id}/${general}`);
  const sidebar = page.getByRole('navigation', { name: 'Canales de Categorías' });
  const insideName = sidebar.getByRole('link', { name: /dentro/ }).getByText('dentro', {
    exact: true,
  });
  const header = sidebar.getByRole('button', { name: /^Ruidosa/ });
  await expect(insideName).toBeVisible();
  await expect(insideName).toHaveCSS('opacity', '1');

  await test.step('muted from the category’s right click', async () => {
    await header.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Silenciar la categoría' }).hover();
    const saved = page.waitForResponse(
      (r) =>
        r.url().endsWith(`/users/@me/channels/${category.id}/mute`) &&
        r.request().method() === 'PUT',
    );
    await page.getByRole('menuitem', { name: 'Durante 1 hora' }).click();
    expect((await saved).ok()).toBe(true);
  });

  await test.step('its channel and the category look dimmed, with the crossed bell', async () => {
    await expect(insideName).toHaveCSS('opacity', '0.6');
    await expect(header.getByText('Ruidosa', { exact: true })).toHaveCSS('opacity', '0.6');
    await expect(header.getByRole('img', { name: /^En silencio hasta/ })).toBeVisible();
    // The channel outside it doesn't.
    await expect(
      sidebar
        .getByRole('link', { name: new RegExp(generalName) })
        .getByText(generalName, { exact: true }),
    ).toHaveCSS('opacity', '1');
  });

  await test.step('a message inside neither sounds nor makes the server unread', async () => {
    await write(bea, inside.id, '@everyone ruido');
    await page.waitForTimeout(1_500);
    expect(await messageSounds(page)).toBe(0);
    await expect(page).toHaveTitle('Klang');
  });

  await test.step('unmuting brings it back', async () => {
    await header.click({ button: 'right' });
    await page.getByRole('menuitem', { name: /Quitar el silencio de la categoría/ }).click();
    await expect(insideName).not.toHaveCSS('opacity', '0.6');
  });

  await page.context().close();
});
