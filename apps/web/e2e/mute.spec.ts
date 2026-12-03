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
 * Muting (docs/03, muting; 18 October 2026), in the real app: a server from the rail's
 * right click and a conversation from the direct messages list.
 *
 * - Muted, a normal message doesn't put the server's pill in the rail, an `@everyone` doesn't
 *   sound or add to the title, and a mention of you does sound and add.
 * - A muted conversation doesn't sound, doesn't show in the rail or add to the title, and
 *   looks dimmed with the bell crossed out.
 * - It looks the same in another session (another tab with its own session), right away.
 * - Unmuting brings everything back.
 *
 * Nothing is heard: what's played in Web Audio is recorded, as in message-sound.spec. A
 * message's sound is recognised by its buffer's duration (0.9 s).
 */

const MESSAGE = 0.9;
/** What has to pass between two message sounds (sounds.ts), with margin. */
const QUIET_MS = 2_300;

async function spy(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { __sounds: number[] };
    w.__sounds = [];
    type Method = (this: AudioBufferSourceNode, ...args: number[]) => void;
    const proto = AudioBufferSourceNode.prototype;
    const start = Object.getOwnPropertyDescriptor(proto, 'start')?.value as Method;
    Object.defineProperty(proto, 'start', {
      value: function (this: AudioBufferSourceNode, ...args: number[]) {
        w.__sounds.push(Math.round((this.buffer?.duration ?? 0) * 10) / 10);
        start.apply(this, args);
      },
    });
  });
}

const messageSounds = (page: Page) =>
  page.evaluate(
    (duration) =>
      (window as unknown as { __sounds: number[] }).__sounds.filter((d) => d === duration).length,
    MESSAGE,
  );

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

/** A tab with someone's session and the sound spy set. */
async function tab(browser: Browser, who: TestUser, path: string): Promise<Page> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await spy(page);
  await signIn(page, who);
  await page.goto(path);
  return page;
}

/** The pill on the left of a rail icon: the one that says there's something unread. */
const pill = (page: Page, name: string) =>
  page.getByRole('link', { name, exact: true }).locator('span').first();

test('a server muted from the rail: normal messages and @everyone stay quiet, your mention sounds', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const bea = await registered('Bea');
  const ana = await createUser(await apiRequest.newContext(), 'Ana');
  const server = await fetchApi<{
    id: string;
    name: string;
    channels: { id: string; type: string }[];
  }>(bea, 'POST', '/api/v1/guilds', { name: 'Ruido' });
  const general = server.channels.find((c) => c.type === 'text')?.id ?? '';
  // Where Ana's other session looks: if it opened #general it would read it, and since 20
  // October 2026 that marks it read here too (`MESSAGE_ACK`).
  const other = await fetchApi<{ id: string }>(
    bea,
    'POST',
    `/api/v1/guilds/${server.id}/channels`,
    {
      name: 'otro',
      type: 'text',
    },
  );
  const { code } = await fetchApi<{ code: string }>(
    bea,
    'POST',
    `/api/v1/channels/${general}/invites`,
    {},
  );
  await fetchApi(ana, 'POST', `/api/v1/invites/${code}`);

  const page = await tab(browser, ana, '/messages');
  await expect(page.getByRole('link', { name: 'Ruido', exact: true })).toBeVisible();
  await expect(page).toHaveTitle('Klang');

  await test.step("without muting, a message puts the server's pill", async () => {
    await write(bea, general, 'hola a todos');
    await expect(pill(page, 'Ruido')).toHaveCSS('opacity', '1');
  });

  await test.step("it's muted from the rail's right click, and the pill goes off", async () => {
    await page.getByRole('link', { name: 'Ruido', exact: true }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Silenciar el servidor' }).hover();
    const saved = page.waitForResponse(
      (r) =>
        r.url().endsWith(`/users/@me/guilds/${server.id}/mute`) && r.request().method() === 'PUT',
    );
    await page.getByRole('menuitem', { name: 'Durante 1 hora' }).click();
    expect((await saved).ok()).toBe(true);
    await expect(pill(page, 'Ruido')).toHaveCSS('opacity', '0');
  });

  await test.step('a normal message and an @everyone: no pill, no sound, no title', async () => {
    await write(bea, general, 'otra cosa');
    await write(bea, general, '@everyone atención');
    await page.waitForTimeout(1_500);
    await expect(pill(page, 'Ruido')).toHaveCSS('opacity', '0');
    expect(await messageSounds(page)).toBe(0);
    await expect(page).toHaveTitle('Klang');
  });

  await test.step('a mention of you does sound and add, with its number in the rail', async () => {
    await write(bea, general, `<@${ana.id}> mira esto`);
    await expect.poll(() => messageSounds(page), { timeout: 10_000 }).toBe(1);
    await expect(page).toHaveTitle('(1) Klang');
    await expect(page.getByLabel('1 mención', { exact: true })).toBeVisible();
  });

  await test.step('in another session it looks the same: the menu says until when', async () => {
    const otherPage = await tab(browser, ana, `/servers/${server.id}/${other.id}`);
    await expect(
      otherPage.getByRole('img', { name: /^En silencio hasta (mañana, )?\d/ }),
    ).toBeVisible();
    await otherPage.getByRole('link', { name: 'Ruido', exact: true }).click({ button: 'right' });
    await expect(
      otherPage.getByRole('menuitem', {
        name: /Quitar el silencio del servidor.*En silencio hasta (mañana, )?\d/,
      }),
    ).toBeVisible();
    await otherPage.keyboard.press('Escape');

    await test.step('and unmuting here unmutes there right away', async () => {
      await page.getByRole('link', { name: 'Ruido', exact: true }).click({ button: 'right' });
      await page.getByRole('menuitem', { name: /Quitar el silencio del servidor/ }).click();
      await expect(pill(page, 'Ruido')).toHaveCSS('opacity', '1');
      await expect(otherPage.getByRole('img', { name: /^En silencio hasta/ })).toHaveCount(0);
    });
    await otherPage.context().close();
  });

  await test.step('without muting, @everyone sounds again', async () => {
    await page.waitForTimeout(QUIET_MS);
    await write(bea, general, '@everyone ya sin silencio');
    await expect.poll(() => messageSounds(page), { timeout: 10_000 }).toBe(2);
  });

  await page.context().close();
});

test("a muted conversation doesn't sound, doesn't show in the rail and looks dimmed", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const ca = await apiRequest.newContext();
  const cb = await apiRequest.newContext();
  const cc = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  const bea = await createUser(cb, 'Bea');
  const carla = await createUser(cc, 'Carla');
  await makeFriends({ context: ca, user: ana }, { context: cb, user: bea });
  await makeFriends({ context: ca, user: ana }, { context: cc, user: carla });
  const { channelId: withBea } = await openDm(cb, bea, [ana.id]);
  const { channelId: withCarla } = await openDm(ca, ana, [carla.id]);
  await write(bea, withBea, 'primero');

  // Ana is with Carla: Bea's arrives in another conversation.
  const page = await tab(browser, ana, `/messages/${withCarla}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Carla' })).toBeVisible();
  const list = page.getByRole('navigation', { name: 'Conversaciones' });
  const row = list.getByRole('link', { name: /Bea/ });
  const inRail = page
    .getByRole('navigation', { name: 'Servidores' })
    .getByRole('link', { name: 'Bea', exact: true });
  await expect(inRail).toBeVisible();
  await expect(page).toHaveTitle('(1) Klang');

  await test.step("it's muted from its right click, until it's turned back on", async () => {
    await row.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Silenciar la conversación' }).hover();
    await page.getByRole('menuitem', { name: 'Hasta que lo vuelva a activar' }).click();
    // It leaves the rail and stops counting right away, without waiting for the network.
    await expect(inRail).toHaveCount(0);
    await expect(page).toHaveTitle('Klang');
    await expect(
      row.getByRole('img', { name: 'En silencio hasta que lo vuelvas a activar' }),
    ).toBeVisible();
  });

  await test.step("what Bea writes doesn't sound or add", async () => {
    await write(bea, withBea, '¿estás?');
    await page.waitForTimeout(1_500);
    expect(await messageSounds(page)).toBe(0);
    await expect(page).toHaveTitle('Klang');
    await expect(inRail).toHaveCount(0);
  });

  await test.step('after reloading it stays muted (it comes in the READY)', async () => {
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: 'Carla' })).toBeVisible();
    await expect(
      row.getByRole('img', { name: 'En silencio hasta que lo vuelvas a activar' }),
    ).toBeVisible();
    await expect(page).toHaveTitle('Klang');
  });

  await test.step('unmuting brings it back: it counts, shows in the rail and sounds', async () => {
    await row.click({ button: 'right' });
    await page.getByRole('menuitem', { name: /Quitar el silencio de la conversación/ }).click();
    await expect(inRail).toBeVisible();
    await expect(page).toHaveTitle('(2) Klang');
    await write(bea, withBea, 'ahora sí');
    await expect.poll(() => messageSounds(page), { timeout: 10_000 }).toBe(1);
    await expect(page).toHaveTitle('(3) Klang');
  });

  await page.context().close();
});
