import { expect, request as apiRequest, test, type APIRequestContext } from './utils/test.js';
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
 * The old addresses, in Spanish, still work: they lead to the new ones, in English, with their
 * query and their hash (apps/web/src/lib/old-routes.ts). There are invites pasted out there
 * and emails already sent with them.
 */

/** Creating servers requires a registered account (docs/00). */
async function register(ctx: APIRequestContext, user: TestUser): Promise<void> {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const response = await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: {
      username: `e2e${suffix}`,
      displayName: 'Ana',
      email: `e2e${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  expect(response.ok()).toBe(true);
}

test('without a session: sign in, sign up, reset and the legal texts', async ({ page }) => {
  await page.goto('/entrar?desde=correo#arriba');
  await expect(page).toHaveURL(/\/auth\/login\?desde=correo#arriba$/);
  await expect(page.getByRole('heading', { name: 'Entrar' })).toBeVisible();

  await page.goto('/registro');
  await expect(page).toHaveURL(/\/auth\/register$/);

  // The reset email's link: the token travels in the query.
  await page.goto('/restablecer?token=abc123');
  await expect(page).toHaveURL(/\/auth\/reset-password\?token=abc123$/);
  await expect(page.getByRole('heading', { name: 'Nueva contraseña' })).toBeVisible();

  await page.goto('/terminos');
  await expect(page).toHaveURL(/\/legal\/terms$/);
  await page.goto('/privacidad');
  await expect(page).toHaveURL(/\/legal\/privacy$/);
});

test('with a session: an old invite, an old DM and the settings', async ({ page }) => {
  const ca = await apiRequest.newContext();
  const cl = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  await register(ca, ana);
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  const dm = await openDm(cl, luis, [ana.id]);

  const server = (await (
    await ca.post(`${API}/api/v1/guilds`, {
      headers: { ...ORIGIN, cookie: ana.cookie },
      data: { name: 'La terraza vieja' },
    })
  ).json()) as { id: string; channels: { id: string; type: string }[] };
  const general = server.channels.find((c) => c.type === 'text');
  if (!general) throw new Error('The server has no text channel.');
  const { code } = (await (
    await ca.post(`${API}/api/v1/channels/${general.id}/invites`, {
      headers: { ...ORIGIN, cookie: ana.cookie },
      data: {},
    })
  ).json()) as { code: string };

  await signIn(page, luis);

  await test.step('an invite with the old link', async () => {
    await page.goto(`/invitacion/${code}`);
    await expect(page).toHaveURL(new RegExp(`/invite/${code}$`));
    await expect(page.getByRole('heading', { level: 1, name: 'La terraza vieja' })).toBeVisible();
  });

  await test.step('a DM with the old address', async () => {
    await page.goto(`/mensajes/${dm.channelId}`);
    await expect(page).toHaveURL(new RegExp(`/messages/${dm.channelId}$`));
    await expect(page.getByRole('heading', { level: 1, name: 'Ana' })).toBeVisible();
  });

  await test.step('`/perfil` and `/settings/…` open Settings at their section', async () => {
    await page.goto('/perfil');
    await expect(page).toHaveURL(/\/messages$/);
    const settings = page.getByRole('dialog', { name: 'Ajustes' });
    await expect(settings.getByRole('tab', { name: 'Perfil', selected: true })).toBeVisible();

    await page.goto('/settings/security');
    await expect(page).toHaveURL(/\/messages$/);
    await expect(settings.getByRole('tab', { name: 'Seguridad', selected: true })).toBeVisible();
  });

  await test.step('an old link in a message also leads to the new one', async () => {
    // It's sent before opening the conversation: it arrives with the history, without waiting
    // for the gateway.
    const origin = new URL(page.url()).origin;
    await ca.post(`${API}/api/v1/channels/${dm.channelId}/messages`, {
      headers: { ...ORIGIN, cookie: ana.cookie },
      data: { content: `${origin}/terminos` },
    });
    await page.goto(`/messages/${dm.channelId}`);
    await page.getByRole('link', { name: `${origin}/terminos` }).click();
    await expect(page).toHaveURL(/\/legal\/terms$/);
  });

  await ca.dispose();
  await cl.dispose();
});
