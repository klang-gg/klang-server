import {
  expect,
  request as apiRequest,
  test,
  type APIRequestContext,
  type Page,
} from './utils/test.js';
import { API, GATEWAY, ORIGIN, openDm, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * Settings › Notifications (docs/02, `notification_preferences`): two blocks, "In Klang"
 * (the bell) and "Sound and notifications" (the message sound and the system notifications, on
 * desktop and, since 18 October 2026, in the browser: message-sound.spec).
 * It's saved in the account, it's still there after reloading and it's honoured: the API
 * doesn't record in the bell what is turned off, and the desktop doesn't notify about what
 * you don't want.
 *
 * The desktop is imitated with a fake bridge (`window.klangDesktop`, at the minimum version) that records what
 * it's asked for, and the system notifications with a fake `Notification`: that way we see
 * what the web decides without opening Electron (that is tested by
 * apps/desktop/e2e/notifications.spec.ts).
 */

interface SystemNotification {
  readonly title: string;
  readonly body: string;
  readonly silent: boolean | undefined;
}

/** A fake desktop: the window goes "behind" when told to, and records what it's asked for. */
async function likeOnDesktop(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as {
      __focused: boolean;
      __broughtToFront: number;
      __notifications: SystemNotification[];
      klangDesktop: unknown;
      Notification: unknown;
    };
    w.__focused = true;
    w.__broughtToFront = 0;
    w.__notifications = [];
    const noop = (): void => undefined;
    w.klangDesktop = {
      // The minimum (MIN_DESKTOP_VERSION): an older app would only get the forced update
      // screen (forced-update.spec).
      version: '0.0.20',
      os: 'windows',
      titleBar: { height: 32, controls: 'right' },
      setTitleBarColors: noop,
      setLanguage: noop,
      loaded: noop,
      onScreenPickerRequest: () => noop,
      chooseScreen: noop,
      openScreenPermission: noop,
      setPushToTalkKey: noop,
      onPushToTalk: () => noop,
      setBadgeCount: noop,
      focus: noop,
      bringToFront: () => {
        w.__broughtToFront += 1;
      },
      isWindowFocused: () => w.__focused,
      getLaunchAtLogin: () => Promise.resolve(false),
      setLaunchAtLogin: () => Promise.resolve(),
      onUpdate: () => noop,
      installUpdate: noop,
    };
    class FakeNotification {
      static permission = 'granted';
      static requestPermission = () => Promise.resolve('granted');
      onclick: (() => void) | null = null;
      constructor(title: string, options?: { body?: string; silent?: boolean }) {
        w.__notifications.push({ title, body: options?.body ?? '', silent: options?.silent });
      }
      close(): void {
        // Nothing to remove.
      }
    }
    w.Notification = FakeNotification;
  });
}

const systemNotifications = (page: Page) =>
  page.evaluate(
    () => (window as unknown as { __notifications: SystemNotification[] }).__notifications,
  );

async function openNotifications(page: Page) {
  await page.getByRole('button', { name: 'Ajustes' }).click();
  const settings = page.getByRole('dialog', { name: 'Ajustes' });
  await settings.getByRole('tab', { name: 'Notificaciones' }).click();
  await expect(settings.getByRole('heading', { name: 'Notificaciones', level: 3 })).toBeVisible();
  return settings;
}

/**
 * The bell's settings: "Friend requests" is in both blocks (what goes into the bell
 * and what the system notifies about), so it's looked up inside its own.
 */
const bellBlock = (settings: ReturnType<Page['getByRole']>) =>
  settings.locator('[data-setting="bell"]');

/** Clicks a switch and waits for it to be saved. */
async function toggle(page: Page, settings: ReturnType<Page['locator']>, name: string) {
  const saved = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/users/@me/settings') && r.request().method() === 'PATCH',
  );
  await settings.getByRole('switch', { name, exact: true }).click();
  expect((await saved).ok()).toBe(true);
}

/** What someone else's Klang would do: connect, join the call and make it ring. */
async function call(ctx: APIRequestContext, who: TestUser, guildId: string, channelId: string) {
  const { token } = (await (
    await ctx.post(`${API}/api/v1/gateway/ticket`, {
      headers: { ...ORIGIN, cookie: who.cookie },
      data: {},
    })
  ).json()) as { token: string };
  const socket = new WebSocket(GATEWAY);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('error', () => {
      reject(new Error('Could not connect to the gateway.'));
    });
    socket.addEventListener('message', (event) => {
      const frame = JSON.parse(String((event as { data: unknown }).data)) as {
        op: number;
        t?: string;
      };
      if (frame.op === 10) socket.send(JSON.stringify({ op: 2, d: { token } }));
      if (frame.t === 'READY') resolve();
    });
  });
  // Joining voice in the DM's channel is calling (docs/05): the token starts it and it rings.
  socket.send(
    JSON.stringify({ op: 4, d: { guildId, channelId, selfMute: false, selfDeaf: false } }),
  );
  const token2 = await ctx.post(`${API}/api/v1/channels/${channelId}/voice`, {
    headers: { ...ORIGIN, cookie: who.cookie },
    // A current client: calls are end-to-end encrypted (docs/05).
    data: { e2ee: true },
  });
  expect(token2.ok()).toBe(true);
  return socket;
}

test("on the web: the bell is configured and honoured; notifications, with the browser's permission", async ({
  page,
}) => {
  const ca = await apiRequest.newContext();
  const cl = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  await signIn(page, ana);
  await page.goto('/messages');

  let settings = await openNotifications(page);

  await test.step('two blocks: the bell and the notifications, everything on', async () => {
    await expect(settings.getByRole('heading', { name: 'En Klang' })).toBeVisible();
    for (const name of [
      'Menciones',
      'Respuestas a tus mensajes',
      'Solicitudes de amistad',
      'Solicitudes aceptadas',
    ]) {
      await expect(bellBlock(settings).getByRole('switch', { name, exact: true })).toBeChecked();
    }
    await expect(settings.getByRole('heading', { name: 'Sonido y avisos' })).toBeVisible();
    for (const name of [
      'Sonido al recibir mensajes',
      'Notificaciones de escritorio',
      'Mensajes directos',
    ]) {
      await expect(settings.getByRole('switch', { name, exact: true })).toBeChecked();
    }
    // The permission belongs to the browser; bringing the window to front, only to desktop.
    await expect(settings.getByText('Avisos del navegador', { exact: true })).toBeVisible();
    await expect(
      settings.getByRole('switch', { name: 'Traer Klang al frente con una llamada' }),
    ).toHaveCount(0);
  });

  await test.step('requests are turned off and stay that way after reloading', async () => {
    await toggle(page, bellBlock(settings), 'Solicitudes de amistad');
    await page.reload();
    settings = await openNotifications(page);
    await expect(
      bellBlock(settings).getByRole('switch', { name: 'Solicitudes de amistad', exact: true }),
    ).not.toBeChecked();
    await expect(
      bellBlock(settings).getByRole('switch', { name: 'Menciones', exact: true }),
    ).toBeChecked();
  });

  await test.step("and it's honoured: Luis's request doesn't go into the bell", async () => {
    await cl.post(`${API}/api/v1/users/@me/relationships`, {
      headers: { ...ORIGIN, cookie: luis.cookie },
      data: { username: ana.username },
    });
    await expect
      .poll(async () => {
        const r = await ca.get(`${API}/api/v1/users/@me/relationships`, {
          headers: { cookie: ana.cookie },
        });
        return ((await r.json()) as unknown[]).length;
      })
      .toBe(1);
    const bell = await ca.get(`${API}/api/v1/users/@me/notifications`, {
      headers: { cookie: ana.cookie },
    });
    expect(await bell.json()).toEqual([]);
  });
});

test('on desktop: what and whom it notifies about, and a call brings the window up', async ({
  page,
}) => {
  test.setTimeout(60_000);
  const ca = await apiRequest.newContext();
  const cl = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  // Luis isn't her friend: with message requests on (the default since 0.0.28, docs/02, R2) his
  // first DM would wait in her Requests, never in the list nor notified. This test is about the
  // notification settings, so Ana turns requests off; message-requests.spec.ts covers them.
  const requestsOff = await ca.patch(`${API}/api/v1/users/@me/settings`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { messageRequests: false },
  });
  expect(requestsOff.ok()).toBe(true);
  await likeOnDesktop(page);
  await signIn(page, ana);
  await page.goto('/messages');

  let settings = await openNotifications(page);

  await test.step('the notifications block, with everything on as before', async () => {
    await expect(settings.getByRole('heading', { name: 'Sonido y avisos' })).toBeVisible();
    // On desktop there's no browser permission to grant.
    await expect(settings.getByText('Avisos del navegador', { exact: true })).toHaveCount(0);
    for (const name of [
      'Notificaciones de escritorio',
      'Sonido al recibir mensajes',
      'Mensajes directos',
      'Grupos',
      'Menciones en servidores',
      '@everyone y roles',
      'Llamadas entrantes',
      'Traer Klang al frente con una llamada',
    ]) {
      await expect(settings.getByRole('switch', { name, exact: true })).toBeChecked();
    }
    await expect(settings.getByRole('radio', { name: 'Cualquiera' })).toBeChecked();
  });

  await test.step('turning off notifications and sound freezes the ones below, but not the window', async () => {
    await toggle(page, settings, 'Notificaciones de escritorio');
    // Without notifications, the message settings stay: they also apply to the sound.
    await expect(
      settings.getByRole('switch', { name: 'Mensajes directos', exact: true }),
    ).toBeEnabled();
    await expect(
      settings.getByRole('switch', { name: 'Llamadas entrantes', exact: true }),
    ).toBeDisabled();
    await toggle(page, settings, 'Sonido al recibir mensajes');
    await expect(
      settings.getByRole('switch', { name: 'Mensajes directos', exact: true }),
    ).toBeDisabled();
    await expect(settings.getByRole('radio', { name: 'Solo amigos' })).toBeDisabled();
    await expect(
      settings.getByRole('switch', { name: 'Traer Klang al frente con una llamada' }),
    ).toBeEnabled();
    await toggle(page, settings, 'Notificaciones de escritorio');
    await toggle(page, settings, 'Sonido al recibir mensajes');
  });

  await test.step('"Friends only" is saved and stays after reloading', async () => {
    const saved = page.waitForResponse(
      (r) => r.url().endsWith('/api/v1/users/@me/settings') && r.request().method() === 'PATCH',
    );
    await settings.getByText('Solo amigos').click();
    await saved;
    await page.reload();
    settings = await openNotifications(page);
    await expect(settings.getByRole('radio', { name: 'Solo amigos' })).toBeChecked();
    await settings.getByRole('button', { name: 'Cerrar', exact: true }).click();
  });

  // The window, behind: from here on it would notify.
  await page.evaluate(() => {
    (window as unknown as { __focused: boolean }).__focused = false;
  });
  const { channelId, guildId } = await openDm(cl, luis, [ana.id]);
  const write = (content: string) =>
    cl.post(`${API}/api/v1/channels/${channelId}/messages`, {
      headers: { ...ORIGIN, cookie: luis.cookie },
      data: { content },
    });

  await test.step("Luis isn't her friend: his DM doesn't notify", async () => {
    await write('¿Me oyes?');
    await expect(page.getByRole('link', { name: /Luis Sin leer/ })).toBeVisible({
      timeout: 15_000,
    });
    // Give it time to notify, if it were going to.
    await page.waitForTimeout(500);
    expect(await systemNotifications(page)).toEqual([]);
  });

  await test.step('with "Anyone", it does, and silently: the sound is Klang\'s', async () => {
    await page.evaluate(() => {
      (window as unknown as { __focused: boolean }).__focused = true;
    });
    settings = await openNotifications(page);
    await settings.getByText('Cualquiera').click();
    await expect(settings.getByRole('radio', { name: 'Cualquiera' })).toBeChecked();
    await settings.getByRole('button', { name: 'Cerrar', exact: true }).click();
    await page.evaluate(() => {
      (window as unknown as { __focused: boolean }).__focused = false;
    });
    await write('¿Y ahora?');
    await expect
      .poll(() => systemNotifications(page))
      .toEqual([{ title: 'Luis', body: '¿Y ahora?', silent: true }]);
  });

  await test.step('Luis calls: the window is brought to front and notifies, silently', async () => {
    const socket = await call(cl, luis, guildId, channelId);
    try {
      await expect
        .poll(() =>
          page.evaluate(() => (window as unknown as { __broughtToFront: number }).__broughtToFront),
        )
        .toBe(1);
      await expect
        .poll(async () => (await systemNotifications(page)).at(-1))
        .toEqual({ title: 'Luis', body: 'Te está llamando', silent: true });
      // And inside the app, the usual alert.
      await expect(page.getByRole('alertdialog', { name: 'Llamada de Luis' })).toBeVisible();
    } finally {
      socket.close();
    }
  });
});
