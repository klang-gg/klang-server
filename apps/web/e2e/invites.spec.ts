import { landscape } from './utils/images.js';
import {
  expect,
  request as apiRequest,
  test,
  type APIRequestContext,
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
 * Creating a server with an icon and a template, invites as a card in a message and sending
 * them to a friend from the invite dialog. Through the interface, with two people at once,
 * against the real stack.
 */

/** Creating servers requires a registered account (docs/00). */
async function register(ctx: APIRequestContext, user: TestUser, name: string): Promise<void> {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const response = await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: {
      username: `e2e${suffix}`,
      displayName: name,
      email: `e2e${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  if (!response.ok()) {
    throw new Error(`Could not register (HTTP ${String(response.status())}).`);
  }
}

interface Server {
  id: string;
  channels: { id: string; name: string; type: string }[];
  roles: { id: string; isEveryone: boolean; permissions: string }[];
}

async function createServer(ctx: APIRequestContext, user: TestUser, name: string): Promise<Server> {
  const response = await ctx.post(`${API}/api/v1/guilds`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: { name },
  });
  return (await response.json()) as Server;
}

async function createInvite(
  ctx: APIRequestContext,
  user: TestUser,
  channelId: string,
): Promise<string> {
  const response = await ctx.post(`${API}/api/v1/channels/${channelId}/invites`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: {},
  });
  return ((await response.json()) as { code: string }).code;
}

async function write(
  ctx: APIRequestContext,
  user: TestUser,
  channelId: string,
  content: string,
): Promise<void> {
  await ctx.post(`${API}/api/v1/channels/${channelId}/messages`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: { content },
  });
}

function card(page: Page, server: string) {
  return page.getByRole('region', { name: `Invitación a ${server}` });
}

test('create a server with a cropped icon and a template', async ({ browser }) => {
  test.setTimeout(60_000);
  const ca = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  await register(ca, ana, 'Ana');

  const page = await browser.newPage();
  await signIn(page, ana);
  await page.goto('/messages');
  await page.getByRole('button', { name: 'Añadir un servidor' }).click();

  // The name comes filled in, and the template says which channels it's born with.
  await expect(page.getByLabel('Nombre del servidor')).toHaveValue('Servidor de Ana');
  await page.getByLabel('Nombre del servidor').fill('Grupo de estudio');
  await page.getByText('Estudio', { exact: true }).click();
  const channels = page.getByRole('list', { name: 'Canales que se crean' });
  await expect(channels).toContainText('apuntes');
  await expect(channels).toContainText('Sala de estudio');

  // The icon goes through the crop before it's kept.
  await page.getByLabel('Elegir la imagen del icono').setInputFiles({
    name: 'paisaje.png',
    mimeType: 'image/png',
    buffer: await landscape(page, 900, 600),
  });
  await expect(page.getByRole('heading', { name: 'Recorta el icono' })).toBeVisible();
  await page.getByRole('slider', { name: 'Acercar' }).fill('1.5');
  await page.getByRole('button', { name: 'Aplicar' }).click();
  await expect(page.getByRole('button', { name: 'Cambiar el icono' })).toBeVisible();

  await page.getByRole('button', { name: 'Crear servidor' }).click();

  // It enters the template's first text channel, with its categories and its voice.
  await expect(page.getByRole('heading', { level: 1, name: 'general' })).toBeVisible();
  await expect(page.getByRole('link', { name: /apuntes/ }).first()).toBeVisible();
  await expect(page.getByText('Sala de estudio')).toBeVisible();

  // And the icon reaches the rail (it uploads afterwards, with GUILD_UPDATE).
  const inRail = page
    .getByRole('navigation', { name: 'Servidores' })
    .getByRole('link', { name: 'Grupo de estudio' })
    .locator('img');
  await expect(inRail).toHaveAttribute('src', /\.webp$/, { timeout: 15_000 });
  const first = await inRail.getAttribute('src');

  // Changing it from the settings goes through the same crop.
  await page.getByRole('button', { name: 'Grupo de estudio', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Ajustes del servidor' }).click();
  await page.locator('input[name="server-icon"]').setInputFiles({
    name: 'otro.png',
    mimeType: 'image/png',
    buffer: await landscape(page, 600, 900, ['#bfe3f5', '#8cc7e8', '#4d7fa6']),
  });
  const crop = page.getByRole('dialog', { name: 'Recorta el icono' });
  await expect(crop).toBeVisible();
  await crop.getByRole('button', { name: 'Aplicar' }).click();
  await expect(crop).toHaveCount(0);
  // With the settings open, the rest of the app is hidden from accessibility.
  await page.keyboard.press('Escape');
  await expect(inRail).not.toHaveAttribute('src', first ?? '', { timeout: 15_000 });
});

test("an invite's card in a DM: join, already in and expired", async ({ browser }) => {
  test.setTimeout(60_000);
  const ca = await apiRequest.newContext();
  const cb = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  await register(ca, ana, 'Ana');
  const luis = await createUser(cb, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cb, user: luis });

  const server = await createServer(ca, ana, 'La terraza');
  const general = server.channels[0]?.id ?? '';
  const valid = await createInvite(ca, ana, general);
  const revoked = await createInvite(ca, ana, general);
  await ca.delete(`${API}/api/v1/invites/${revoked}`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
  });

  const dm = await openDm(ca, ana, [luis.id]);
  const origin = ORIGIN.origin;
  await write(ca, ana, dm.channelId, `${origin}/invite/${valid}`);
  await write(ca, ana, dm.channelId, `y esta ya no vale ${origin}/invite/${revoked}`);

  const page = await browser.newPage();
  await signIn(page, luis);
  await page.goto(`/messages/${dm.channelId}`);

  await test.step("just the link: the card, without the URL's text", async () => {
    const theCard = card(page, 'La terraza');
    await expect(theCard).toBeVisible();
    await expect(theCard).toContainText('Ana te ha invitado a unirte a un servidor');
    await expect(theCard).toContainText('1 miembro');
    await expect(page.getByText(`${origin}/invite/${valid}`)).toHaveCount(0);
  });

  await test.step("with more text: the text and the expired one's card", async () => {
    await expect(page.getByText('y esta ya no vale')).toBeVisible();
    const invalid = page.getByRole('region', { name: 'Invitación no válida' });
    await expect(invalid).toBeVisible();
    await expect(invalid.getByRole('button')).toHaveCount(0);
  });

  await test.step('joining from the card leads to the server', async () => {
    await card(page, 'La terraza').getByRole('button', { name: 'Unirse' }).click();
    await expect(page).toHaveURL(new RegExp(`/servers/${server.id}`));
    await expect(page.getByRole('heading', { level: 1, name: 'general' })).toBeVisible();
  });

  await test.step('once in, the card says "Joined" and leads to the server', async () => {
    await page.goto(`/messages/${dm.channelId}`);
    const joined = card(page, 'La terraza').getByRole('link', {
      name: 'Unido: ir a La terraza',
    });
    await expect(joined).toBeVisible();
    await joined.click();
    await expect(page).toHaveURL(new RegExp(`/servers/${server.id}`));
  });
});

test('invite a friend from the invite dialog', async ({ browser }) => {
  test.setTimeout(60_000);
  const ca = await apiRequest.newContext();
  const cb = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  await register(ca, ana, 'Ana');
  const luis = await createUser(cb, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cb, user: luis });
  const server = await createServer(ca, ana, 'El local');

  const anaPage = await browser.newPage();
  const luisPage = await browser.newPage();
  await signIn(anaPage, ana);
  await signIn(luisPage, luis);
  await luisPage.goto('/messages');

  await anaPage.goto(`/servers/${server.id}`);
  await anaPage
    .getByRole('button', { name: /El local/ })
    .first()
    .click();
  await anaPage.getByRole('menuitem', { name: 'Invitar gente' }).click();
  await expect(anaPage.getByLabel('Enlace de invitación')).toHaveValue(/\/invite\/\w{8}$/);
  const link = await anaPage.getByLabel('Enlace de invitación').inputValue();

  // Searching filters the list.
  await anaPage.getByLabel('Buscar entre tus amigos y grupos').fill('lu');
  await anaPage.getByRole('button', { name: 'Invitar a Luis' }).click();
  await expect(anaPage.getByText('Enviada')).toBeVisible();

  // It reaches Luis by DM, as a card and with the same code as the dialog.
  await luisPage.getByRole('link', { name: /Ana/ }).first().click();
  const theCard = card(luisPage, 'El local');
  await expect(theCard).toBeVisible();
  await expect(theCard).toContainText('Ana te ha invitado a unirte a un servidor');
  const messages = await cb.get(
    `${API}/api/v1/channels/${new URL(luisPage.url()).pathname.split('/').at(-1) ?? ''}/messages`,
    { headers: { cookie: luis.cookie } },
  );
  const [last] = (await messages.json()) as { content: string }[];
  expect(last?.content).toBe(link);
});

test("without permission to invite the option doesn't show and the API refuses it", async ({
  browser,
}) => {
  test.setTimeout(60_000);
  const ca = await apiRequest.newContext();
  const cb = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  await register(ca, ana, 'Ana');
  const luis = await createUser(cb, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cb, user: luis });
  const server = await createServer(ca, ana, 'Cerrado');
  const general = server.channels[0]?.id ?? '';
  const code = await createInvite(ca, ana, general);
  await cb.post(`${API}/api/v1/invites/${code}`, { headers: { ...ORIGIN, cookie: luis.cookie } });

  // Ana takes away @everyone's permission to create invites.
  const everyone = server.roles.find((role) => role.isEveryone);
  const withoutInvite = BigInt(everyone?.permissions ?? '0') & ~(1n << 20n);
  const change = await ca.patch(`${API}/api/v1/guilds/${server.id}/roles/${everyone?.id ?? ''}`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { permissions: withoutInvite.toString() },
  });
  expect(change.ok()).toBe(true);

  const page = await browser.newPage();
  await signIn(page, luis);
  await page.goto(`/servers/${server.id}`);
  await page
    .getByRole('button', { name: /Cerrado/ })
    .first()
    .click();
  await expect(page.getByRole('menu')).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Invitar gente' })).toHaveCount(0);
  await page.keyboard.press('Escape');

  // And the API says no, also to handing out someone else's invite.
  const create = await cb.post(`${API}/api/v1/channels/${general}/invites`, {
    headers: { ...ORIGIN, cookie: luis.cookie },
    data: {},
  });
  expect(create.status()).toBe(403);
  const send = await cb.post(`${API}/api/v1/invites/${code}/messages`, {
    headers: { ...ORIGIN, cookie: luis.cookie },
    data: { userId: ana.id },
  });
  expect(send.status()).toBe(403);
});
