import { expect, request as apiRequest, test } from './utils/test.js';
import { API, ORIGIN, createUser, signIn } from './utils/users.js';

/**
 * Mentioning a channel with # (docs/00) and editing a category from its header.
 */
test('# mentions a channel and leads to it; a category is renamed from its header', async ({
  page,
}) => {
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
  const asAna = async (path: string, data: object) =>
    (await (
      await ctx.post(`${API}${path}`, { headers: { ...ORIGIN, cookie: ana.cookie }, data })
    ).json()) as { id: string; channels?: { id: string; type: string }[] };

  const server = await asAna('/api/v1/guilds', { name: 'Con normas' });
  const general = server.channels?.find((c) => c.type === 'text')?.id ?? '';
  const info = await asAna(`/api/v1/guilds/${server.id}/channels`, {
    type: 'category',
    name: 'Info',
  });
  await asAna(`/api/v1/guilds/${server.id}/channels`, {
    type: 'text',
    name: 'normas',
    parentId: info.id,
  });

  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${general}`);

  await test.step('# suggests the channels and the message leads to the chosen one', async () => {
    const field = page.getByLabel('Escribe un mensaje');
    await field.fill('Lee ');
    await field.pressSequentially('#nor');
    await page.getByRole('option', { name: /normas/ }).click();
    await expect(field).toHaveValue('Lee #normas ');
    await field.pressSequentially('antes de nada');
    await page.getByRole('button', { name: 'Enviar' }).click();

    const message = page.locator('article').filter({ hasText: 'antes de nada' });
    const pill = message.getByRole('button', { name: 'normas' });
    await expect(pill).toBeVisible();
    await pill.click();
    await expect(page).toHaveURL(new RegExp(`/servers/${server.id}/[0-9]+$`));
    await expect(page).not.toHaveURL(new RegExp(`/${general}$`));
  });

  await test.step('on going back to the server, to the last channel you were in', async () => {
    const rulesUrl = page.url();
    await page.getByRole('link', { name: 'Mensajes directos' }).first().click();
    await expect(page).toHaveURL(/\/messages/);
    await page.getByRole('link', { name: 'Con normas', exact: true }).click();
    await expect(page).toHaveURL(rulesUrl);
  });

  await test.step('#normas typed by hand, without picking it, is also the channel', async () => {
    await page.goto(`/servers/${server.id}/${general}`);
    await page.getByLabel('Escribe un mensaje').fill('Escrito a mano: #normas y #nada');
    await page.getByRole('button', { name: 'Enviar' }).click();
    const message = page.locator('article').filter({ hasText: 'Escrito a mano' });
    await expect(message.getByRole('button', { name: 'normas' })).toBeVisible();
    await expect(message).toContainText('#nada');
  });

  await test.step('the category is edited from the gear on its header', async () => {
    const nav = page.getByRole('navigation', { name: 'Canales de Con normas' });
    await nav.getByText('Info', { exact: true }).hover();
    await nav.getByRole('button', { name: 'Editar la categoría Info' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('heading', { name: 'Info' })).toBeVisible();
    const name = dialog.getByLabel('Nombre');
    await name.fill('Información');
    await dialog.getByRole('button', { name: 'Guardar' }).click();
    await page.keyboard.press('Escape');
    await expect(nav.getByText('Información', { exact: true })).toBeVisible();
  });
});

/**
 * Channels inherit their category's permissions (docs/04): closing the category closes what's
 * inside, live, and an overwrite on the channel opens it again.
 */
test("closing a category hides its channels; a channel's overwrite opens it", async ({
  page,
  browser,
}) => {
  // One request context per person: they share the cookie jar (e2e/utils).
  const ctx = await apiRequest.newContext();
  const luisCtx = await apiRequest.newContext();
  const ana = await createUser(ctx, 'Ana');
  const luis = await createUser(luisCtx, 'Luis');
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
  const asAna = async (method: 'POST' | 'PUT', path: string, data: object) =>
    (await (
      await ctx.fetch(`${API}${path}`, {
        method,
        headers: { ...ORIGIN, cookie: ana.cookie },
        data,
      })
    )
      .json()
      .catch(() => ({}))) as {
      id: string;
      code?: string;
      channels?: { id: string; type: string }[];
      roles?: { id: string; isEveryone: boolean }[];
    };

  const server = await asAna('POST', '/api/v1/guilds', { name: 'Con staff' });
  const general = server.channels?.find((c) => c.type === 'text')?.id ?? '';
  const everyone = server.roles?.find((r) => r.isEveryone)?.id ?? '';
  const staff = await asAna('POST', `/api/v1/guilds/${server.id}/channels`, {
    type: 'category',
    name: 'Staff',
  });
  const chat = await asAna('POST', `/api/v1/guilds/${server.id}/channels`, {
    type: 'text',
    name: 'charla',
    parentId: staff.id,
  });
  const { code } = await asAna('POST', `/api/v1/channels/${general}/invites`, {});
  await luisCtx.post(`${API}/api/v1/invites/${String(code)}`, {
    headers: { ...ORIGIN, cookie: luis.cookie },
  });
  const overwrite = (channel: string, allow: bigint, deny: bigint) =>
    asAna('PUT', `/api/v1/channels/${channel}/permissions/${everyone}`, {
      targetType: 'role',
      allow: allow.toString(),
      deny: deny.toString(),
    });
  const VIEW_CHANNEL = 1n;

  await signIn(page, luis);
  await page.goto(`/servers/${server.id}/${general}`);
  const nav = page.getByRole('navigation', { name: 'Canales de Con staff' });
  await expect(nav.getByText('charla', { exact: true })).toBeVisible();

  await test.step('closing the category takes its channel away, without reloading', async () => {
    await overwrite(staff.id, 0n, VIEW_CHANNEL);
    await expect(nav.getByText('charla', { exact: true })).toBeHidden();
    await expect(nav.getByText('Staff', { exact: true })).toBeHidden();
  });

  await test.step('an overwrite on the channel brings it back, with its category', async () => {
    await overwrite(chat.id, VIEW_CHANNEL, 0n);
    await expect(nav.getByText('charla', { exact: true })).toBeVisible();
    await expect(nav.getByText('Staff', { exact: true })).toBeVisible();
  });

  await test.step('the channel settings say whom it inherits from', async () => {
    const context = await browser.newContext();
    const ownerPage = await context.newPage();
    await signIn(ownerPage, ana);
    await ownerPage.goto(`/servers/${server.id}/${chat.id}`);
    const ownerNav = ownerPage.getByRole('navigation', { name: 'Canales de Con staff' });
    await ownerNav.getByText('charla', { exact: true }).hover();
    await ownerNav.getByRole('button', { name: 'Editar #charla' }).click();
    const dialog = ownerPage.getByRole('dialog');
    await dialog.getByRole('tab', { name: 'Permisos' }).click();
    await expect(
      dialog.getByText('Este canal hereda los permisos de la categoría Staff.', { exact: false }),
    ).toBeVisible();
    await context.close();
  });
});

/**
 * Editing a message suggests the same as the composer: `#` the channels and `@` the people.
 * With the list open, Enter picks and Escape closes it without leaving the edit.
 */
test('when editing a message, # suggests the channels and @ the people', async ({ page }) => {
  const ctx = await apiRequest.newContext();
  const luisCtx = await apiRequest.newContext();
  const ana = await createUser(ctx, 'Ana');
  const luis = await createUser(luisCtx, 'Luis');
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
  const asAna = async (path: string, data: object) =>
    (await (
      await ctx.post(`${API}${path}`, { headers: { ...ORIGIN, cookie: ana.cookie }, data })
    ).json()) as {
      id: string;
      code?: string;
      channels?: { id: string; type: string; name: string }[];
    };

  const server = await asAna('/api/v1/guilds', { name: 'Para editar' });
  const channel = server.channels?.find((c) => c.type === 'text');
  const general = channel?.id ?? '';
  expect(channel?.name).toBe('general');
  const { code } = await asAna(`/api/v1/channels/${general}/invites`, {});
  await luisCtx.post(`${API}/api/v1/invites/${String(code)}`, {
    headers: { ...ORIGIN, cookie: luis.cookie },
  });
  const messagesUrl = `${API}/api/v1/channels/${general}/messages`;
  const { id } = await asAna(`/api/v1/channels/${general}/messages`, { content: 'Leed' });

  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${general}`);
  const message = page.locator('article').filter({ hasText: 'Leed' });
  await expect(message).toBeVisible();
  // Luis already loaded in the member list: `@` first suggests the loaded ones and then asks
  // the gateway, which with the machine under load can take longer than the second it's
  // waited for. If typing happened before the list arrived, nobody showed up.
  await expect(
    page
      .getByRole('complementary', { name: 'Miembros del servidor' })
      .getByRole('button', { name: /Luis/ }),
  ).toBeVisible();
  await message.hover();
  await message.getByRole('button', { name: 'Más acciones' }).click();
  await page.getByRole('menuitem', { name: 'Editar mensaje' }).click();
  const editor = page.getByLabel('Editar el mensaje');
  await expect(editor).toHaveValue('Leed');

  await test.step('#gen suggests #general and Enter picks it without saving', async () => {
    await editor.press('End');
    await editor.pressSequentially(' #gen');
    await expect(page.getByRole('listbox', { name: 'A quién mencionar' })).toBeVisible();
    await expect(page.getByRole('option', { name: /general/ })).toBeVisible();
    await editor.press('Enter');
    await expect(editor).toHaveValue('Leed #general ');
    await expect(page.getByRole('listbox')).toHaveCount(0);
  });

  await test.step('@ suggests people; Escape closes the list and editing goes on', async () => {
    await editor.pressSequentially('y @Lu');
    await expect(page.getByRole('option', { name: /Luis/ })).toBeVisible();
    await editor.press('Escape');
    await expect(page.getByRole('listbox')).toHaveCount(0);
    await expect(editor).toBeVisible();
    await editor.pressSequentially('i');
    await expect(page.getByRole('option', { name: /Luis/ })).toBeVisible();
    await editor.press('Tab');
    await expect(editor).toHaveValue('Leed #general y @Luis ');
  });

  await test.step('on saving, the channel and the person go with their ID', async () => {
    await editor.press('Enter');
    await expect(editor).toBeHidden();
    await expect(message.getByRole('button', { name: 'general' })).toBeVisible();
    const history = (await (
      await ctx.get(`${messagesUrl}?limit=10`, { headers: { ...ORIGIN, cookie: ana.cookie } })
    ).json()) as { id: string; content: string }[];
    expect(history.find((m) => m.id === id)?.content).toBe(`Leed <#${general}> y <@${luis.id}>`);
  });
});
