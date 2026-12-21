import { expect, request as apiRequest, test } from './utils/test.js';
import { API, ORIGIN, createUser, signIn } from './utils/users.js';

/**
 * A channel's permissions for one person, not only for roles (Klang 0.0.32, U1; docs/08, the
 * Permissions list). Asked for in the official server: whoever manages roles opens a closed
 * channel to someone without giving them a role.
 *
 * Ana (registered, owner) closes #secreto to @everyone; Luis joins without a role and doesn't
 * see it. From Channel settings › Permissions, Ana adds Luis with the "+" (searching him) and
 * allows him to view channels: #secreto shows up for Luis without reloading. Removing him takes
 * it away again. The API decides (docs/04); here, that what the list does reaches it.
 */

const VIEW_CHANNEL = '1';

test('a member’s overwrite opens a closed channel to them, and removing it closes it', async ({
  browser,
}) => {
  test.setTimeout(90_000);

  const ctx = await apiRequest.newContext();
  const ana = await createUser(ctx, 'Ana');
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const claim = await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: {
      username: `e2e${suffix}`,
      displayName: 'Ana',
      email: `e2e${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  expect(claim.ok()).toBe(true);

  const asAna = async (method: 'POST' | 'PUT', path: string, data: object) => {
    const response = await ctx.fetch(`${API}${path}`, {
      method,
      headers: { ...ORIGIN, cookie: ana.cookie },
      data,
    });
    expect(response.ok(), `${method} ${path}`).toBe(true);
    return (await response.json().catch(() => ({}))) as {
      id: string;
      code?: string;
      channels?: { id: string; type: string }[];
      roles?: { id: string; isEveryone: boolean }[];
    };
  };

  const server = await asAna('POST', '/api/v1/guilds', { name: 'Por persona' });
  const general = server.channels?.find((c) => c.type === 'text')?.id ?? '';
  const everyone = server.roles?.find((r) => r.isEveryone)?.id ?? '';
  const secret = await asAna('POST', `/api/v1/guilds/${server.id}/channels`, {
    type: 'text',
    name: 'secreto',
  });
  await asAna('PUT', `/api/v1/channels/${secret.id}/permissions/${everyone}`, {
    targetType: 'role',
    allow: '0',
    deny: VIEW_CHANNEL,
  });

  const luisCtx = await apiRequest.newContext();
  const luis = await createUser(luisCtx, 'Luis Pérez');
  const { code } = await asAna('POST', `/api/v1/channels/${general}/invites`, {});
  const join = await luisCtx.post(`${API}/api/v1/invites/${String(code)}`, {
    headers: { ...ORIGIN, cookie: luis.cookie },
  });
  expect(join.ok()).toBe(true);

  const anaPage = await browser.newPage();
  const luisPage = await browser.newPage();
  await signIn(anaPage, ana);
  await signIn(luisPage, luis);
  await luisPage.goto(`/servers/${server.id}/${general}`);
  const luisSecret = luisPage.getByRole('link', { name: /secreto/ });
  await expect(luisPage.getByRole('link', { name: /general/ })).toBeVisible();
  await expect(luisSecret).toBeHidden();

  await anaPage.goto(`/servers/${server.id}/${general}`);
  await anaPage.getByRole('link', { name: /secreto/ }).hover();
  await anaPage.getByRole('button', { name: 'Editar #secreto' }).click();
  await anaPage.getByRole('tab', { name: 'Permisos' }).click();

  const settings = anaPage.getByRole('dialog', { name: '#secreto' });
  const view = settings.getByRole('radiogroup', { name: 'Ver canales' });
  const luisRow = settings.getByRole('button', { name: 'Luis Pérez' });

  await test.step('the "+" offers members, found by searching', async () => {
    await settings.getByRole('button', { name: 'Añadir un rol o un miembro' }).click();
    const picker = anaPage.getByRole('dialog', { name: 'Añadir un rol o un miembro' });
    await expect(picker.getByRole('heading', { name: 'Miembros' })).toBeVisible();
    const search = picker.getByRole('searchbox', { name: 'Buscar miembros' });
    await expect(search).toBeFocused();
    await search.fill('pérez');
    await picker.getByRole('button', { name: /Luis Pérez/ }).click();
    await expect(picker).toBeHidden();

    // His row, selected and blank: what his roles say until a permission changes.
    await expect(luisRow).toHaveAttribute('aria-pressed', 'true');
    await expect(view.getByRole('radio', { name: 'Lo que diga el rol' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    // Already there: the "+" no longer offers him.
    await settings.getByRole('button', { name: 'Añadir un rol o un miembro' }).click();
    await picker.getByRole('searchbox', { name: 'Buscar miembros' }).fill('pérez');
    await expect(picker.getByText('Nadie con ese nombre.')).toBeVisible();
    await anaPage.keyboard.press('Escape');
    await expect(picker).toBeHidden();
  });

  await test.step('allowing him to view it opens it for him, live', async () => {
    await view.getByRole('radio', { name: 'Permitir' }).click();
    await expect(luisSecret).toBeVisible({ timeout: 10_000 });
    await luisSecret.click();
    await expect(luisPage.getByRole('heading', { level: 1, name: 'secreto' })).toBeVisible();
  });

  await test.step('removing him closes it again', async () => {
    await settings.getByRole('button', { name: 'Quitar a este miembro del canal' }).click();
    await expect(luisRow).toBeHidden();
    await expect(luisSecret).toBeHidden({ timeout: 10_000 });
  });
});

/**
 * The API still decides (docs/04): a moderator with `MANAGE_ROLES` can add the owner's row,
 * but not deny her anything. The usual error shows and the row goes back to what it had.
 */
test('someone above in the hierarchy: the API refuses and the row goes back', async ({ page }) => {
  test.setTimeout(60_000);

  const ctx = await apiRequest.newContext();
  const ana = await createUser(ctx, 'Ana Dueña');
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const claim = await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: {
      username: `e2e${suffix}`,
      displayName: 'Ana Dueña',
      email: `e2e${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  expect(claim.ok()).toBe(true);
  const asAna = async (method: 'POST' | 'PUT', path: string, data: object = {}) => {
    const response = await ctx.fetch(`${API}${path}`, {
      method,
      headers: { ...ORIGIN, cookie: ana.cookie },
      data,
    });
    expect(response.ok(), `${method} ${path}`).toBe(true);
    return (await response.json().catch(() => ({}))) as {
      id: string;
      code?: string;
      channels?: { id: string; type: string }[];
    };
  };

  const server = await asAna('POST', '/api/v1/guilds', { name: 'Jerarquía por persona' });
  const general = server.channels?.find((c) => c.type === 'text')?.id ?? '';
  // MANAGE_CHANNELS (to open the channel's settings) and MANAGE_ROLES (its Permissions).
  const mods = await asAna('POST', `/api/v1/guilds/${server.id}/roles`, {
    name: 'Mods',
    permissions: String((1n << 23n) | (1n << 24n)),
  });
  const luisCtx = await apiRequest.newContext();
  const luis = await createUser(luisCtx, 'Luis Mod');
  const { code } = await asAna('POST', `/api/v1/channels/${general}/invites`);
  const join = await luisCtx.post(`${API}/api/v1/invites/${String(code)}`, {
    headers: { ...ORIGIN, cookie: luis.cookie },
  });
  expect(join.ok()).toBe(true);
  await asAna('PUT', `/api/v1/guilds/${server.id}/members/${luis.id}/roles/${mods.id}`);

  await signIn(page, luis);
  await page.goto(`/servers/${server.id}/${general}`);
  await page.getByRole('link', { name: /general/ }).hover();
  await page.getByRole('button', { name: 'Editar #general' }).click();
  await page.getByRole('tab', { name: 'Permisos' }).click();
  const settings = page.getByRole('dialog', { name: '#general' });

  await settings.getByRole('button', { name: 'Añadir un rol o un miembro' }).click();
  const picker = page.getByRole('dialog', { name: 'Añadir un rol o un miembro' });
  await picker.getByRole('searchbox', { name: 'Buscar miembros' }).fill('dueña');
  await picker.getByRole('button', { name: /Ana Dueña/ }).click();
  await expect(settings.getByRole('button', { name: 'Ana Dueña' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );

  const write = settings.getByRole('radiogroup', { name: 'Escribir' });
  await write.getByRole('radio', { name: 'Denegar' }).click();
  await expect(settings.getByRole('alert')).toHaveText(
    'No se ha podido guardar. Puede que estés tocando un permiso que tú no tienes.',
  );
  await expect(write.getByRole('radio', { name: 'Lo que diga el rol' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
});
