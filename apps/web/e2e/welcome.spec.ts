import { expect, request as apiRequest, test } from './utils/test.js';
import { API, ORIGIN, createUser, signIn } from './utils/users.js';

/**
 * Welcome messages (docs/02, welcome messages): whoever is in the channel sees the
 * newcomer's one arrive, without reloading, with their name, which leads to their profile.
 * And in Server settings › Overview they're turned off, and then none show up.
 */
test('whoever joins gets their welcome in the channel, and it is turned off in the settings', async ({
  page,
}) => {
  test.setTimeout(60_000);
  const ctx = await apiRequest.newContext();
  const ana = await createUser(ctx, 'Ana');
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: {
      username: `e2e${suffix}`,
      displayName: 'Ana',
      email: `e2e${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  const created = await ctx.post(`${API}/api/v1/guilds`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { name: 'Recibidor' },
  });
  const server = (await created.json()) as { id: string; systemChannelId: string };
  const invite = await ctx.post(`${API}/api/v1/channels/${server.systemChannelId}/invites`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: {},
  });
  const { code } = (await invite.json()) as { code: string };

  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${server.systemChannelId}`);
  await expect(page.getByRole('navigation', { name: 'Canales de Recibidor' })).toBeVisible();

  // Luis joins with the invite: Ana sees him arrive right away.
  const luisCtx = await apiRequest.newContext();
  const luis = await createUser(luisCtx, 'Luis');
  await luisCtx.post(`${API}/api/v1/invites/${code}`, {
    headers: { ...ORIGIN, cookie: luis.cookie },
  });
  const welcome = page.locator('[data-welcome]');
  await expect(welcome).toHaveCount(1);
  await expect(welcome).toContainText('Luis');
  await welcome.getByRole('button', { name: 'Luis' }).click();
  await expect(page.getByRole('dialog').getByText('Luis').first()).toBeVisible();
  await page.keyboard.press('Escape');

  // It's turned off in Server settings › Overview.
  await page.getByRole('button', { name: 'Recibidor', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Ajustes del servidor' }).click();
  const settings = page.getByRole('dialog');
  const toggle = settings.getByRole('switch', { name: 'Dar la bienvenida a quien entra' });
  await expect(toggle).toBeChecked();
  await toggle.click();
  await settings.getByRole('button', { name: 'Guardar cambios' }).click();
  await expect(settings.getByText('Guardado')).toBeVisible();
  await page.keyboard.press('Escape');

  // Eva joins and no other one shows up.
  const evaCtx = await apiRequest.newContext();
  const eva = await createUser(evaCtx, 'Eva');
  const join = await evaCtx.post(`${API}/api/v1/invites/${code}`, {
    headers: { ...ORIGIN, cookie: eva.cookie },
  });
  expect(join.ok()).toBe(true);
  await page.waitForTimeout(1000);
  await expect(page.locator('[data-welcome]')).toHaveCount(1);
});
