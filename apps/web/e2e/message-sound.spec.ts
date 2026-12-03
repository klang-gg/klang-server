import {
  expect,
  request as apiRequest,
  test,
  type APIRequestContext,
  type Browser,
  type Page,
} from './utils/test.js';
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
 * "People write to me and I don't notice" (18 October 2026): Klang's message sound, the browser's
 * notifications and the number in the tab's title, in the real app.
 *
 * Nothing is heard: what's played in Web Audio is recorded, as in sounds.spec. A message's
 * sound is recognised by its buffer's duration (0.9 s, synthesis.ts: nothing else lasts that).
 * Notifications are recorded by wrapping the browser's `Notification`, which is still the real
 * one. "The tab behind" is imitated by answering `hidden` to the page (`visibilityState`,
 * `hidden` and `hasFocus`): with Playwright, every page believes it always has focus.
 */

const MESSAGE = 0.9;
/** What has to pass between two message sounds (sounds.ts), with margin. */
const QUIET_MS = 2_300;

interface SystemNotification {
  readonly title: string;
  readonly body: string;
  readonly silent: boolean | undefined;
}

/** Records what plays and the notifications; `__behind` acts as if the tab were behind. */
async function spy(page: Page, fakedPermission?: NotificationPermission): Promise<void> {
  await page.addInitScript((faked: NotificationPermission | null) => {
    const w = window as unknown as {
      __sounds: number[];
      __notifications: SystemNotification[];
      __behind: boolean;
      __permission: NotificationPermission | null;
      Notification: unknown;
    };
    w.__sounds = [];
    w.__notifications = [];
    w.__behind = false;
    w.__permission = faked;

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

    // The tests' windowless Chromium doesn't show notifications: its
    // `Notification.permission` always says "denied". What Playwright grants
    // (`permissions: ['notifications']`) does show in the permissions API, and the spy reads
    // it from there.
    if (w.__permission === null) {
      void navigator.permissions.query({ name: 'notifications' }).then((status) => {
        w.__permission ??= status.state === 'prompt' ? 'default' : status.state;
      });
    }
    class SpyNotification {
      static get permission(): NotificationPermission {
        return w.__permission ?? 'default';
      }
      static requestPermission(): Promise<NotificationPermission> {
        // Asking for it with a real click: the tests' browser says yes.
        w.__permission = 'granted';
        return Promise.resolve('granted');
      }
      onclick: (() => void) | null = null;
      constructor(title: string, options?: NotificationOptions) {
        w.__notifications.push({
          title,
          body: options?.body ?? '',
          silent: options?.silent ?? undefined,
        });
      }
      close(): void {
        // Nothing to remove.
      }
    }
    w.Notification = SpyNotification;
  }, fakedPermission ?? null);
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

function write(ctx: APIRequestContext, who: TestUser, channelId: string, content: string) {
  return ctx.post(`${API}/api/v1/channels/${channelId}/messages`, {
    headers: { ...ORIGIN, cookie: who.cookie },
    data: { content },
  });
}

async function pickStatus(page: Page, status: string): Promise<void> {
  await page.getByRole('button', { name: 'Tu estado y tu perfil' }).click();
  await page.getByRole('menuitemradio', { name: status }).click();
  await expect(page.getByRole('button', { name: 'Tu estado y tu perfil' })).toContainText(status);
}

async function openNotifications(page: Page) {
  await page.getByRole('button', { name: 'Ajustes' }).click();
  const settings = page.getByRole('dialog', { name: 'Ajustes' });
  await settings.getByRole('tab', { name: 'Notificaciones' }).click();
  await expect(settings.getByRole('heading', { name: 'Sonido y avisos' })).toBeVisible();
  return settings;
}

async function toggleSound(page: Page): Promise<void> {
  const settings = await openNotifications(page);
  const saved = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/users/@me/settings') && r.request().method() === 'PATCH',
  );
  await settings.getByRole('switch', { name: 'Sonido al recibir mensajes', exact: true }).click();
  expect((await saved).ok()).toBe(true);
  await settings.getByRole('button', { name: 'Cerrar', exact: true }).click();
}

/** Ana, with the session set, and Bea, who writes to her by DM from outside (the API). */
async function anaAndBea(browser: Browser, options: { permission?: NotificationPermission } = {}) {
  const ca = await apiRequest.newContext();
  const cb = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  const bea = await createUser(cb, 'Bea');
  await makeFriends({ context: ca, user: ana }, { context: cb, user: bea });
  const { channelId: withBea } = await openDm(cb, bea, [ana.id]);
  const context = await browser.newContext(
    options.permission === 'granted' ? { permissions: ['notifications'] } : {},
  );
  const page = await context.newPage();
  await spy(page, options.permission === 'granted' ? undefined : options.permission);
  await signIn(page, ana);
  return { ca, cb, ana, bea, withBea, page };
}

test('it sounds in another conversation and not in the one you\'re looking at; not with "Do not disturb" or turned off; the title keeps count', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const { ca, cb, ana, bea, withBea, page } = await anaAndBea(browser);
  const cc = await apiRequest.newContext();
  const carla = await createUser(cc, 'Carla');
  await makeFriends({ context: ca, user: ana }, { context: cc, user: carla });
  const { channelId: withCarla } = await openDm(ca, ana, [carla.id]);

  await page.goto(`/messages/${withCarla}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Carla' })).toBeVisible();
  await expect(page).toHaveTitle('Klang');

  await test.step('Ana is with Carla: Bea writes three in a row and it sounds once', async () => {
    await Promise.all(['¿Estás?', '¿Hola?', '¿Me lees?'].map((t) => write(cb, bea, withBea, t)));
    await expect.poll(() => messageSounds(page), { timeout: 10_000 }).toBe(1);
    // The title carries what's pending: the three, like the desktop badge.
    await expect(page).toHaveTitle('(3) Klang');
    await page.waitForTimeout(500);
    expect(await messageSounds(page)).toBe(1);
    // With the tab in front no system notification shows.
    expect(await systemNotifications(page)).toEqual([]);
  });

  await test.step("looking at the conversation with Bea, it doesn't sound", async () => {
    await page.goto(`/messages/${withBea}`);
    await expect(page.getByRole('heading', { level: 1, name: 'Bea' })).toBeVisible();
    await expect(page).toHaveTitle('Klang');
    await page.waitForTimeout(QUIET_MS);
    const before = await messageSounds(page);
    await write(cb, bea, withBea, 'Ya te veo');
    await expect(page.getByText('Ya te veo')).toBeVisible();
    await page.waitForTimeout(500);
    expect(await messageSounds(page)).toBe(before);
    await expect(page).toHaveTitle('Klang');
  });

  await test.step('with "Do not disturb", it doesn\'t sound', async () => {
    await page.goto(`/messages/${withCarla}`);
    await expect(page.getByRole('heading', { level: 1, name: 'Carla' })).toBeVisible();
    await pickStatus(page, 'No molestar');
    await page.waitForTimeout(QUIET_MS);
    const before = await messageSounds(page);
    await write(cb, bea, withBea, 'Molesto un poco');
    await expect(page).toHaveTitle('(1) Klang');
    await page.waitForTimeout(500);
    expect(await messageSounds(page)).toBe(before);
    await pickStatus(page, 'En línea');
  });

  await test.step('with "Sound for new messages" off, it doesn\'t sound; on, it does again', async () => {
    await toggleSound(page);
    await page.waitForTimeout(QUIET_MS);
    const before = await messageSounds(page);
    await write(cb, bea, withBea, 'Sin sonido');
    await expect(page).toHaveTitle('(2) Klang');
    await page.waitForTimeout(500);
    expect(await messageSounds(page)).toBe(before);

    await toggleSound(page);
    await write(cb, bea, withBea, 'Con sonido');
    await expect.poll(() => messageSounds(page), { timeout: 10_000 }).toBe(before + 1);
  });

  await test.step("what Ana writes from another session doesn't sound for her", async () => {
    await page.waitForTimeout(QUIET_MS);
    const before = await messageSounds(page);
    await write(ca, ana, withBea, 'Desde el móvil');
    await page.waitForTimeout(1_000);
    expect(await messageSounds(page)).toBe(before);
  });
});

test("with the browser's permission and the tab behind, the notification shows; without it, it invites to grant it once", async ({
  browser,
}) => {
  test.setTimeout(90_000);

  await test.step('with permission: the system notification, silent because Klang already sounds', async () => {
    const { cb, bea, withBea, page } = await anaAndBea(browser, { permission: 'granted' });
    await page.goto('/messages');
    await expect(page.getByRole('button', { name: 'Tu estado y tu perfil' })).toBeVisible();
    await setBehind(page, true);
    await write(cb, bea, withBea, '¿Me ves?');
    await expect
      .poll(() => systemNotifications(page), { timeout: 10_000 })
      .toEqual([{ title: 'Bea', body: '¿Me ves?', silent: true }]);
    expect(await messageSounds(page)).toBe(1);
    await page.context().close();
  });

  await test.step('without asking: it invites once, and "Turn on notifications" asks for the permission', async () => {
    const { cb, bea, withBea, page } = await anaAndBea(browser, { permission: 'default' });
    await page.goto('/messages');
    await expect(page.getByRole('button', { name: 'Tu estado y tu perfil' })).toBeVisible();
    const invite = page.locator('[data-notifications-prompt]');
    // On loading nothing is asked for or invited.
    await expect(invite).toHaveCount(0);

    await setBehind(page, true);
    await write(cb, bea, withBea, 'Te escribo');
    await expect.poll(() => messageSounds(page), { timeout: 10_000 }).toBe(1);
    expect(await systemNotifications(page)).toEqual([]);
    await setBehind(page, false);
    await expect(invite).toBeVisible();

    const settings = await openNotifications(page);
    await expect(settings.getByText('Sin activar: el navegador te pedirá permiso.')).toBeVisible();
    await settings.getByRole('button', { name: 'Cerrar', exact: true }).click();

    await invite.getByRole('button', { name: 'Activar avisos' }).click();
    await expect(invite).toHaveCount(0);
    const after = await openNotifications(page);
    await expect(after.getByText('Activados en este navegador.')).toBeVisible();
    await after.getByRole('button', { name: 'Cerrar', exact: true }).click();

    // Answered, it doesn't come back: not after reloading either.
    await page.reload();
    await expect(page.getByRole('button', { name: 'Tu estado y tu perfil' })).toBeVisible();
    await expect(invite).toHaveCount(0);
  });
});
