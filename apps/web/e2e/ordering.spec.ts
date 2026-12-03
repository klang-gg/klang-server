import { expect, request as apiRequest, test, type Locator, type Page } from './utils/test.js';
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
 * The two orders on the left:
 *
 * - each person orders the rail, dragging with the mouse or with the keyboard, and it's saved
 *   in the account: it stays the same after reloading and shows right away in your other
 *   sessions;
 * - nobody orders the direct messages list: at the top the conversation with the latest
 *   message, and it reorders itself when one arrives (except with the pointer over it).
 */

/** Creating servers requires a registered account (docs/00). */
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

async function createServer(user: TestUser, name: string): Promise<void> {
  const ctx = await apiRequest.newContext();
  const created = await ctx.post(`${API}/api/v1/guilds`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: { name },
  });
  expect(created.ok()).toBe(true);
}

async function write(user: TestUser, channelId: string, content: string): Promise<void> {
  const ctx = await apiRequest.newContext();
  const sent = await ctx.post(`${API}/api/v1/channels/${channelId}/messages`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: { content },
  });
  expect(sent.ok()).toBe(true);
}

const SERVERS = ['Huerto', 'Taller', 'Cocina'];

async function railOrder(page: Page): Promise<string[]> {
  const names = await page
    .getByRole('navigation', { name: 'Servidores' })
    .getByRole('link')
    .evaluateAll((links) => links.map((link) => link.getAttribute('aria-label') ?? ''));
  return names.filter((name) => SERVERS.includes(name));
}

/**
 * Picks up with the keyboard the server that has the focus. @dnd-kit starts listening to the
 * arrows on the tick after picking it up: a hand doesn't get there earlier, Playwright does.
 */
async function pickUp(page: Page, name: string): Promise<void> {
  await icon(page, name).focus();
  await page.keyboard.press('Space');
  await expect(page.getByText(`Has cogido ${name}.`)).toBeAttached();
  await page.waitForTimeout(50);
}

function icon(page: Page, name: string): Locator {
  return page
    .getByRole('navigation', { name: 'Servidores' })
    .getByRole('link', { name, exact: true });
}

/** Grabs an icon with the mouse and drops it on another (on its top half). */
async function drag(page: Page, from: string, onto: string): Promise<void> {
  const source = await icon(page, from).boundingBox();
  const target = await icon(page, onto).boundingBox();
  if (!source || !target) throw new Error('No icons to drag.');
  await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
  await page.mouse.down();
  // In steps, like a hand: the drag starts at 6 px.
  await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2 - 10, {
    steps: 4,
  });
  await page.mouse.move(target.x + target.width / 2, target.y + 6, { steps: 12 });
  await expect(page.getByText(new RegExp(`${from} irá antes de ${onto}`))).toBeAttached();
  await page.mouse.up();
}

test('reorder the rail with the mouse and the keyboard, saved in the account', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const ana = await registered('Ana');
  // Each new one goes in at the top: the last created, the first.
  for (const name of [...SERVERS].reverse()) await createServer(ana, name);

  const here = await browser.newPage();
  const there = await browser.newPage();
  await signIn(here, ana);
  await signIn(there, ana);
  await here.goto('/messages');
  await there.goto('/messages');
  await expect.poll(() => railOrder(here)).toEqual(['Huerto', 'Taller', 'Cocina']);
  await expect.poll(() => railOrder(there)).toEqual(['Huerto', 'Taller', 'Cocina']);
  // The drag chunk arrives afterwards: until it's there, the rail looks the same and still.
  await expect(icon(here, 'Huerto')).toHaveAttribute('aria-describedby', /.+/);

  await test.step('with the mouse: Cocina, at the very top', async () => {
    await drag(here, 'Cocina', 'Huerto');
    await expect.poll(() => railOrder(here)).toEqual(['Cocina', 'Huerto', 'Taller']);
    // Dropping isn't clicking: it stays in direct messages.
    await expect(here).toHaveURL(/\/messages$/);
    // And in the other session, right away and without reloading.
    await expect.poll(() => railOrder(there)).toEqual(['Cocina', 'Huerto', 'Taller']);
  });

  await test.step('with the keyboard: Taller goes up two slots', async () => {
    await pickUp(here, 'Taller');
    await here.keyboard.press('ArrowUp');
    await expect(here.getByText('Taller irá antes de Huerto.')).toBeAttached();
    await here.keyboard.press('ArrowUp');
    await expect(here.getByText('Taller irá antes de Cocina.')).toBeAttached();
    await here.keyboard.press('Space');
    await expect.poll(() => railOrder(here)).toEqual(['Taller', 'Cocina', 'Huerto']);
    await expect(here).toHaveURL(/\/messages$/);
    await expect.poll(() => railOrder(there)).toEqual(['Taller', 'Cocina', 'Huerto']);
  });

  await test.step('with the keyboard, Escape leaves it where it was and Enter still enters', async () => {
    await pickUp(here, 'Huerto');
    await here.keyboard.press('ArrowUp');
    await expect(here.getByText('Huerto irá antes de Cocina.')).toBeAttached();
    await here.keyboard.press('Escape');
    await expect(here.getByText('Se cancela: Huerto vuelve a su sitio.')).toBeAttached();
    await expect.poll(() => railOrder(here)).toEqual(['Taller', 'Cocina', 'Huerto']);
    await icon(here, 'Huerto').focus();
    await here.keyboard.press('Enter');
    await expect(here.getByRole('navigation', { name: 'Canales de Huerto' })).toBeVisible();
  });

  await test.step("it's saved in the account: after reloading, the same", async () => {
    await here.reload();
    await expect.poll(() => railOrder(here)).toEqual(['Taller', 'Cocina', 'Huerto']);
  });

  await test.step('a new one goes in at the top without moving the others', async () => {
    SERVERS.push('Banda');
    await createServer(ana, 'Banda');
    await expect.poll(() => railOrder(there)).toEqual(['Banda', 'Taller', 'Cocina', 'Huerto']);
    await there.reload();
    await expect.poll(() => railOrder(there)).toEqual(['Banda', 'Taller', 'Cocina', 'Huerto']);
  });
});

const IN_THE_LIST = ['Luis', 'Eva', 'Leo'];

function list(page: Page): Locator {
  return page.getByRole('navigation', { name: 'Conversaciones' }).getByRole('list');
}

/** The direct messages list's conversations, top to bottom. */
async function listOrder(page: Page): Promise<string[]> {
  const rows = await Promise.all(
    IN_THE_LIST.map(async (name) => {
      const box = await list(page).getByRole('link', { name, exact: false }).boundingBox();
      return { name, y: box?.y ?? Number.POSITIVE_INFINITY };
    }),
  );
  return rows.sort((a, b) => a.y - b.y).map((row) => row.name);
}

test('the conversation with the latest message goes to the top, also with your own', async ({
  page,
}) => {
  test.setTimeout(60_000);
  const context = await apiRequest.newContext();
  const ana = await createUser(context, 'Ana');
  const luis = await createUser(await apiRequest.newContext(), 'Luis');
  const eva = await createUser(await apiRequest.newContext(), 'Eva');
  const leo = await createUser(await apiRequest.newContext(), 'Leo');
  await makeFriends({ context, user: luis }, { context, user: ana });
  await makeFriends({ context, user: eva }, { context, user: ana });
  await makeFriends({ context, user: leo }, { context, user: ana });
  // With Luis there's talking; with Eva and Leo it's only opened, Leo the last.
  const withLuis = await openDm(context, ana, [luis.id]);
  await write(luis, withLuis.channelId, 'hola');
  const withEva = await openDm(context, ana, [eva.id]);
  await openDm(context, ana, [leo.id]);

  await signIn(page, ana);
  await page.goto('/messages');
  // Without messages, it counts from when it was opened: Leo and Eva are newer than the `hola`.
  await expect.poll(() => listOrder(page)).toEqual(['Leo', 'Eva', 'Luis']);

  await test.step('someone writes to Ana and that conversation goes up', async () => {
    await write(luis, withLuis.channelId, '¿estás?');
    await expect.poll(() => listOrder(page)).toEqual(['Luis', 'Leo', 'Eva']);
  });

  await test.step('with the pointer over it nothing moves; when leaving, it does', async () => {
    await list(page).getByRole('listitem').last().hover();
    await write(eva, withEva.channelId, 'buenas');
    // It arrives (shows unread) but doesn't change place under the pointer.
    await expect(list(page).getByRole('listitem').last().getByLabel('Sin leer')).toBeVisible();
    expect(await listOrder(page)).toEqual(['Luis', 'Leo', 'Eva']);
    await page.mouse.move(900, 400);
    await expect.poll(() => listOrder(page)).toEqual(['Eva', 'Luis', 'Leo']);
  });

  await test.step('what Ana writes also moves it up', async () => {
    await list(page).getByRole('link', { name: /Leo/ }).click();
    await page.getByLabel('Escribe un mensaje').fill('¿Qué tal, Leo?');
    await page.keyboard.press('Enter');
    await page.mouse.move(900, 400);
    await expect.poll(() => listOrder(page)).toEqual(['Leo', 'Eva', 'Luis']);
  });

  await test.step('and after reloading, the same order', async () => {
    await page.reload();
    await expect.poll(() => listOrder(page)).toEqual(['Leo', 'Eva', 'Luis']);
  });
});
