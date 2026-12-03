import { expect, request as apiRequest, test, type Page } from './utils/test.js';
import { API, ORIGIN, createUser, signIn } from './utils/users.js';

/**
 * Role panels (docs/02, role panels; docs/08): Ana publishes one from Server settings ›
 * Role panels, with "One" picked, and Luis clicks it in the channel: he sees his role set
 * right away, and on picking another the first one is removed. On coming back in it stays the
 * same (what's shown comes from his real roles, not from the click).
 */
test('a role panel is published in Settings and another person gets their role right away', async ({
  page,
  browser,
}) => {
  test.setTimeout(90_000);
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
  const asAna = { headers: { ...ORIGIN, cookie: ana.cookie } };
  const server = (await (
    await ctx.post(`${API}/api/v1/guilds`, { ...asAna, data: { name: 'Plataformas' } })
  ).json()) as { id: string; systemChannelId: string };
  for (const name of ['PC', 'PlayStation', 'Xbox']) {
    await ctx.post(`${API}/api/v1/guilds/${server.id}/roles`, { ...asAna, data: { name } });
  }
  const { code } = (await (
    await ctx.post(`${API}/api/v1/channels/${server.systemChannelId}/invites`, {
      ...asAna,
      data: {},
    })
  ).json()) as { code: string };

  // Ana publishes the panel from Settings.
  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${server.systemChannelId}`);
  await expect(page.getByRole('navigation', { name: 'Canales de Plataformas' })).toBeVisible();
  await page.getByRole('button', { name: 'Plataformas', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Ajustes del servidor' }).click();
  const settings = page.getByRole('dialog');
  await settings.getByRole('tab', { name: 'Paneles de roles' }).click();
  await settings.getByRole('button', { name: 'Crear un panel' }).click();
  await settings.getByLabel('Título').fill('¿Dónde juegas?');
  await settings.getByLabel('Descripción').fill('Elige tu **plataforma** principal');
  await settings.getByText('Uno', { exact: true }).click();
  for (const role of ['PC', 'PlayStation']) {
    await settings.getByRole('button', { name: 'Añadir un rol' }).click();
    await page.getByRole('menuitem', { name: role }).click();
  }
  await settings.getByLabel('Texto del botón de PlayStation').fill('PS5');
  // The button's emoji, from the editor (which is a dialog): it's searched, the list moves
  // with the wheel and it's picked.
  await settings.getByRole('button', { name: 'Emoji del botón de PC' }).click();
  const search = page.getByLabel('Busca un emoji');
  await expect(search).toBeFocused();
  const list = page.locator('[frimousse-viewport]');
  await list.hover();
  await page.mouse.wheel(0, 600);
  await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await search.fill('ordenador');
  await page
    .getByRole('gridcell', { name: /ordenador/i })
    .first()
    .click();
  await expect(search).toBeHidden();
  // The preview looks the way it will look in the channel.
  const preview = settings.locator('[data-role-panel-preview]');
  await expect(preview.getByRole('heading', { name: '¿Dónde juegas?' })).toBeVisible();
  await expect(preview.getByRole('button', { name: 'PS5' })).toBeVisible();
  await settings.getByRole('button', { name: 'Publicar el panel' }).click();
  await expect(settings.locator('[data-settings-role-panel="¿Dónde juegas?"]')).toBeVisible();
  await expect(settings.getByText('En #general. 2 roles. Se elige uno.')).toBeVisible();
  await page.keyboard.press('Escape');

  // In Ana's channel it's already there, with its title and its buttons.
  const anaPanel = page.locator('[data-role-panel="¿Dónde juegas?"]');
  await expect(anaPanel).toBeVisible();

  // Luis joins and clicks it.
  const luisCtx = await apiRequest.newContext();
  const luis = await createUser(luisCtx, 'Luis');
  await luisCtx.post(`${API}/api/v1/invites/${code}`, {
    headers: { ...ORIGIN, cookie: luis.cookie },
  });
  const luisPage: Page = await (await browser.newContext({ locale: 'es-ES' })).newPage();
  await signIn(luisPage, luis);
  await luisPage.goto(`/servers/${server.id}/${server.systemChannelId}`);
  const panel = luisPage.locator('[data-role-panel="¿Dónde juegas?"]');
  await expect(panel).toBeVisible();
  await expect(panel.getByText('Elige uno')).toBeVisible();
  const pc = panel.getByRole('button', { name: 'PC' });
  const ps = panel.getByRole('button', { name: 'PS5' });
  await expect(pc).toHaveAttribute('aria-pressed', 'false');

  await pc.click();
  await expect(pc).toHaveAttribute('aria-pressed', 'true');

  // In "One", picking another removes the first.
  await ps.click();
  await expect(ps).toHaveAttribute('aria-pressed', 'true');
  await expect(pc).toHaveAttribute('aria-pressed', 'false');

  // His roles are real: on coming back in, he still has PS5 and not PC.
  await luisPage.reload();
  await expect(panel.getByRole('button', { name: 'PS5' })).toHaveAttribute('aria-pressed', 'true');
  await expect(panel.getByRole('button', { name: 'PC' })).toHaveAttribute('aria-pressed', 'false');

  // The server's audit log says the role came from the panel.
  await page.getByRole('button', { name: 'Plataformas', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Ajustes del servidor' }).click();
  await settings.getByRole('tab', { name: 'Registro' }).click();
  await expect(
    settings.locator('li').filter({ hasText: 'Luis se puso @PlayStation con un panel de roles' }),
  ).toHaveCount(1);
});

/**
 * Clicking a button changes it once, without flickering. The `GUILD_MEMBER_UPDATE` usually
 * arrives before the API's response, and what's painted while it answers was computed over
 * the current state: with the role already set it flipped it again (it showed on, off and on
 * in about 60 ms).
 */
test("clicking a panel's button changes it only once", async ({ page }) => {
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
  const asAna = { headers: { ...ORIGIN, cookie: ana.cookie } };
  const server = (await (
    await ctx.post(`${API}/api/v1/guilds`, { ...asAna, data: { name: 'Plataformas' } })
  ).json()) as { id: string; systemChannelId: string };
  const role = (await (
    await ctx.post(`${API}/api/v1/guilds/${server.id}/roles`, { ...asAna, data: { name: 'PC' } })
  ).json()) as { id: string };
  await ctx.post(`${API}/api/v1/guilds/${server.id}/role-panels`, {
    ...asAna,
    data: {
      channelId: server.systemChannelId,
      title: 'Plataforma',
      mode: 'multiple',
      options: [{ roleId: role.id }],
    },
  });
  const { code } = (await (
    await ctx.post(`${API}/api/v1/channels/${server.systemChannelId}/invites`, {
      ...asAna,
      data: {},
    })
  ).json()) as { code: string };
  const luisCtx = await apiRequest.newContext();
  const luis = await createUser(luisCtx, 'Luis');
  await luisCtx.post(`${API}/api/v1/invites/${code}`, {
    headers: { ...ORIGIN, cookie: luis.cookie },
  });
  await signIn(page, luis);
  await page.goto(`/servers/${server.id}/${server.systemChannelId}`);
  const button = page.locator('[data-role-panel="Plataforma"]').getByRole('button', { name: 'PC' });
  await expect(button).toHaveAttribute('aria-pressed', 'false');

  for (const ends of ['true', 'false']) {
    // Each change of the button's `aria-pressed`, while it's clicked and answers.
    await button.evaluate((el) => {
      const w = window as unknown as { changes: string[]; observer?: MutationObserver };
      w.observer?.disconnect();
      w.changes = [];
      w.observer = new MutationObserver(() => {
        w.changes.push(el.getAttribute('aria-pressed') ?? '');
      });
      w.observer.observe(el, { attributes: true, attributeFilter: ['aria-pressed'] });
    });
    await button.click();
    await expect(button).toHaveAttribute('aria-pressed', ends);
    // How long everything takes to arrive (the response and the event): not one more change.
    await page.waitForTimeout(1000);
    const changes = await page.evaluate(() => (window as unknown as { changes: string[] }).changes);
    expect(changes).toEqual([ends]);
  }
});
