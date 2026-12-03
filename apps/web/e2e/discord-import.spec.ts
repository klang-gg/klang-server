import { expect, request as apiRequest, test, type APIRequestContext } from './utils/test.js';
import { API, ORIGIN, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * Importing a Discord server's structure (docs/00), end to end and through the interface:
 * paste the template link, see the preview, create, and the server having its channels, its
 * roles and its **effective** permissions (someone who joins without a role doesn't see the
 * staff stuff; with the role, they do, right away).
 *
 * It needs the API pointing to a simulated Discord (`pnpm --filter @klang/api
 * fake-discord`, with `DISCORD_API_URL`), which is how it runs in CI: it never depends on
 * live Discord. The templates are invented with the shape of Discord's responses
 * (packages/shared/fixtures/discord); the bot support one has a forum, private channels,
 * age-restricted, slowmode and 29 roles.
 */
const SUPPORT = 'FakeTidewell';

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

test("paste a Discord template's link, see what it brings and create the server", async ({
  browser,
}) => {
  test.setTimeout(120_000);

  const ca = await apiRequest.newContext();
  const cb = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  await register(ca, ana, 'Ana');
  const luis = await createUser(cb, 'Luis');

  const anaPage = await browser.newPage();
  await signIn(anaPage, ana);
  const dialog = anaPage.getByRole('dialog');

  await test.step('from "Create server", to pasting the link', async () => {
    await anaPage.goto('/messages');
    await anaPage.getByRole('button', { name: 'Añadir un servidor' }).click();
    await dialog.getByRole('button', { name: /Importar desde Discord/ }).click();
    await expect(
      dialog.getByRole('heading', { name: 'Trae tu servidor de Discord' }),
    ).toBeVisible();
  });

  await test.step("a link that isn't a template's is reported in the field", async () => {
    const field = dialog.getByLabel('Enlace de la plantilla');
    await field.fill('https://discord.gg/abcdef');
    await dialog.getByRole('button', { name: 'Ver qué se trae' }).click();
    await expect(
      dialog.getByText('Ese enlace no es de una plantilla de Discord.', { exact: false }),
    ).toBeVisible();

    // One that doesn't exist: Discord says so (the simulated one answers 404).
    await field.fill('https://discord.new/NoExisteEsta1');
    await dialog.getByRole('button', { name: 'Ver qué se trae' }).click();
    await expect(dialog.getByText(/no existe o se ha borrado/)).toBeVisible();
  });

  await test.step("the preview says what it brings and what it doesn't", async () => {
    await dialog.getByLabel('Enlace de la plantilla').fill(`https://discord.new/${SUPPORT}`);
    await dialog.getByRole('button', { name: 'Ver qué se trae' }).click();
    await expect(dialog.getByRole('heading', { name: 'Esto es lo que se trae' })).toBeVisible();
    await expect(
      dialog.getByText('De la plantilla «Tidewell Support».', { exact: false }),
    ).toBeVisible();
    await expect(dialog.getByLabel('Nombre del servidor')).toHaveValue('Tidewell');

    const channels = dialog.getByRole('list', { name: 'Canales que se crean' });
    await expect(channels.getByRole('listitem').filter({ hasText: 'feedback' })).toContainText(
      'era un foro',
    );
    await expect(channels.getByRole('listitem').filter({ hasText: 'spam-logs' })).toContainText(
      'Para adultos',
    );
    await expect(
      channels
        .getByRole('listitem')
        .filter({ hasText: 'admin' })
        .getByRole('img', { name: 'Privado' }),
    ).toBeVisible();
    const roles = dialog.getByRole('list', { name: 'Roles que se crean' });
    await expect(roles.getByRole('listitem')).toHaveCount(29);
    await expect(roles.getByRole('listitem').first()).toHaveText('Founder');
    await expect(dialog.getByText('Lo que no se trae')).toBeVisible();
    await expect(dialog.getByText(/Algunos permisos de Discord no existen aquí/)).toBeVisible();
  });

  let guildId = '';
  await test.step('create: you enter the server with its structure', async () => {
    await dialog.getByLabel('Nombre del servidor').fill('Tidewell en Klang');
    await dialog.getByRole('button', { name: 'Crear servidor' }).click();
    await expect(anaPage.getByRole('heading', { level: 1, name: 'general' })).toBeVisible();
    guildId = /\/servers\/(\d+)/.exec(anaPage.url())?.[1] ?? '';
    expect(guildId).not.toBe('');

    const sidebar = anaPage.getByRole('navigation', { name: 'Canales de Tidewell en Klang' });
    await expect(sidebar.getByText('🔨 Staff')).toBeVisible();
    await expect(sidebar.getByRole('link', { name: /admin/ })).toBeVisible();
    await expect(sidebar.getByRole('link', { name: /feedback/ })).toBeVisible();
  });

  await test.step("the server's audit log says it was imported", async () => {
    await anaPage
      .getByRole('button', { name: /Tidewell en Klang/ })
      .first()
      .click();
    await anaPage.getByRole('menuitem', { name: 'Ajustes del servidor' }).click();
    await anaPage.getByRole('tab', { name: 'Registro' }).click();
    await expect(anaPage.getByText('importó el servidor desde Discord')).toBeVisible();
    await anaPage.keyboard.press('Escape');
  });

  await test.step("the permissions hold: without a role they don't see the staff stuff; with the role, they do", async () => {
    const view = (await (
      await ca.get(`${API}/api/v1/guilds/${guildId}`, { headers: { cookie: ana.cookie } })
    ).json()) as {
      channels: { id: string; name: string; parentId: string | null }[];
      roles: { id: string; name: string }[];
    };
    const chat = view.channels.find((c) => c.name === '💬 General');
    const general = view.channels.find((c) => c.name === 'general' && c.parentId === chat?.id);
    const invite = (await (
      await ca.post(`${API}/api/v1/channels/${general?.id ?? ''}/invites`, {
        headers: { ...ORIGIN, cookie: ana.cookie },
        data: {},
      })
    ).json()) as { code: string };

    const luisPage = await browser.newPage();
    await signIn(luisPage, luis);
    await luisPage.goto(`/invite/${invite.code}`);
    await luisPage.getByRole('button', { name: 'Aceptar la invitación' }).click();
    const sidebar = luisPage.getByRole('navigation', { name: 'Canales de Tidewell en Klang' });
    // What @everyone had in Discord: the rules and the chat, nothing of the staff.
    await expect(sidebar.getByRole('link', { name: 'rules-and-info' })).toBeVisible();
    await expect(sidebar.getByRole('link', { name: 'general' })).toBeVisible();
    await expect(sidebar.getByRole('link', { name: /^admin/ })).toHaveCount(0);
    await expect(sidebar.getByText('🔨 Staff')).toHaveCount(0);

    // Ana gives him the `Staff` roles (there are two with that name, as in Discord).
    for (const role of view.roles.filter((r) => r.name === 'Staff')) {
      const assigned = await ca.put(
        `${API}/api/v1/guilds/${guildId}/members/${luis.id}/roles/${role.id}`,
        { headers: { ...ORIGIN, cookie: ana.cookie } },
      );
      expect(assigned.status()).toBe(204);
    }
    // It reaches him without reloading.
    await expect(sidebar.getByText('🔨 Staff')).toBeVisible();
    await expect(sidebar.getByRole('link', { name: /staff_bot/ })).toBeVisible();
  });
});
