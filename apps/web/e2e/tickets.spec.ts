import { expect, request as apiRequest, test, type Page } from './utils/test.js';
import { API, ORIGIN, createUser, signIn } from './utils/users.js';

/**
 * Tickets (docs/02, tickets; docs/08): Ana publishes a panel from Server settings › Tickets,
 * with a question; Luis clicks it, answers and ends up in his new channel, with the welcome
 * and his answer. Ana claims it and closes it: Luis stops seeing it. Ana reopens it (Luis sees
 * it again) and deletes it.
 */
test('a ticket is opened from its panel, claimed, closed, reopened and deleted', async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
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
    await ctx.post(`${API}/api/v1/guilds`, { ...asAna, data: { name: 'Mesa de ayuda' } })
  ).json()) as { id: string; systemChannelId: string };
  await ctx.post(`${API}/api/v1/guilds/${server.id}/channels`, {
    ...asAna,
    data: { type: 'category', name: 'Tickets' },
  });
  const { code } = (await (
    await ctx.post(`${API}/api/v1/channels/${server.systemChannelId}/invites`, {
      ...asAna,
      data: {},
    })
  ).json()) as { code: string };

  // Ana publishes the panel from Settings, with a question.
  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${server.systemChannelId}`);
  const anaChannels = page.getByRole('navigation', { name: 'Canales de Mesa de ayuda' });
  await expect(anaChannels).toBeVisible();
  await page.getByRole('button', { name: 'Mesa de ayuda', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Ajustes del servidor' }).click();
  const settings = page.getByRole('dialog');
  await settings.getByRole('tab', { name: 'Tickets' }).click();
  await expect(settings.getByText('0 / 1')).toBeVisible();
  await settings.getByRole('button', { name: 'Crear un panel' }).click();
  await settings.getByLabel('Título').fill('¿Necesitas ayuda?');
  await settings.getByLabel('Descripción').fill('Abre un ticket y te atendemos.');
  await settings.getByLabel('Texto del botón').fill('Pedir ayuda');
  await settings.getByLabel('Categoría de los tickets').selectOption({ label: 'Tickets' });
  await settings.getByRole('button', { name: 'Añadir una pregunta' }).click();
  await settings.getByLabel('Pregunta', { exact: true }).fill('¿Qué ha pasado?');
  // The preview looks the way it will look in the channel.
  const preview = settings.locator('[data-ticket-preview]');
  await expect(preview.getByRole('heading', { name: '¿Necesitas ayuda?' })).toBeVisible();
  await expect(preview.getByRole('button', { name: 'Pedir ayuda' })).toBeVisible();
  await settings.getByRole('button', { name: 'Publicar el panel' }).click();
  await expect(settings.locator('[data-settings-ticket-panel="¿Necesitas ayuda?"]')).toBeVisible();
  await expect(settings.getByText('En #general. 1 tipo de ticket.')).toBeVisible();
  // The free plan allows one: creating another is no longer offered.
  await expect(settings.getByText('1 / 1')).toBeVisible();
  await expect(settings.getByRole('button', { name: 'Crear un panel' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-ticket-panel="¿Necesitas ayuda?"]')).toBeVisible();

  // Luis joins, clicks the button, answers and ends up in his channel.
  const luisCtx = await apiRequest.newContext();
  const luis = await createUser(luisCtx, 'Luis');
  await luisCtx.post(`${API}/api/v1/invites/${code}`, {
    headers: { ...ORIGIN, cookie: luis.cookie },
  });
  const luisPage: Page = await (await browser.newContext({ locale: 'es-ES' })).newPage();
  await signIn(luisPage, luis);
  await luisPage.goto(`/servers/${server.id}/${server.systemChannelId}`);
  const luisChannels = luisPage.getByRole('navigation', { name: 'Canales de Mesa de ayuda' });
  await expect(luisChannels).toBeVisible();
  await expect(luisChannels.getByText('ticket-0001')).toHaveCount(0);
  const panel = luisPage.locator('[data-ticket-panel="¿Necesitas ayuda?"]');
  await panel.getByRole('button', { name: 'Pedir ayuda' }).click();
  const form = luisPage.getByRole('dialog', { name: 'Pedir ayuda' });
  await expect(form).toBeVisible();
  const open = form.getByRole('button', { name: 'Abrir el ticket' });
  // Without answering the required one it doesn't open.
  await expect(open).toBeDisabled();
  await form.getByLabel('¿Qué ha pasado?').fill('No me funciona el micro en el canal de voz.');
  await open.click();
  await expect(form).toBeHidden();

  // His channel, inside the category, with the welcome and his answer.
  await expect(luisPage).toHaveURL(new RegExp(`/servers/${server.id}/\\d+$`));
  const luisTicket = luisPage.locator('[data-ticket="0001"]');
  await expect(luisTicket).toBeVisible();
  await expect(luisTicket.getByText('No me funciona el micro en el canal de voz.')).toBeVisible();
  await expect(luisTicket.getByText('Nadie todavía')).toBeVisible();
  await expect(luisChannels.getByText('ticket-0001')).toBeVisible();
  // Whoever opened it can only close it.
  await expect(luisTicket.getByRole('button', { name: 'Cerrar el ticket' })).toBeVisible();
  await expect(luisTicket.getByRole('button', { name: 'Reclamar' })).toHaveCount(0);
  await expect(luisTicket.getByRole('button', { name: 'Borrar el ticket' })).toHaveCount(0);

  // Ana (the owner, staff) enters the ticket and claims it.
  await anaChannels.getByText('ticket-0001').click();
  const anaTicket = page.locator('[data-ticket="0001"]');
  await expect(anaTicket).toBeVisible();
  await anaTicket.getByRole('button', { name: 'Reclamar' }).click();
  await expect(anaTicket.locator('[data-handler]')).toHaveText('Ana');
  await expect(page.getByText('Ana ha reclamado el ticket')).toBeVisible();
  // Luis sees it right away.
  await expect(luisTicket.locator('[data-handler]')).toHaveText('Ana');

  // Ana closes it: it asks for confirmation.
  await anaTicket.getByRole('button', { name: 'Cerrar el ticket' }).click();
  const confirm = page.getByRole('dialog', { name: 'Cerrar el ticket 0001' });
  await confirm.getByRole('button', { name: 'Cerrar el ticket' }).click();
  await expect(confirm).toBeHidden();
  await expect(anaTicket).toHaveAttribute('data-status', 'closed');
  await expect(anaTicket.getByRole('button', { name: 'Reabrir' })).toBeVisible();

  // Luis stops seeing it: the channel disappears from his list and he's taken out of it.
  await expect(luisChannels.getByText('ticket-0001')).toHaveCount(0);
  await expect(luisTicket).toBeHidden();

  // Ana reopens it: Luis sees it again.
  await anaTicket.getByRole('button', { name: 'Reabrir' }).click();
  await expect(anaTicket).toHaveAttribute('data-status', 'open');
  await expect(luisChannels.getByText('ticket-0001')).toBeVisible();

  // And deletes it, also with confirmation: the channel goes away for both.
  await anaTicket.getByRole('button', { name: 'Borrar el ticket' }).click();
  const deleteDialog = page.getByRole('dialog', { name: 'Borrar el ticket 0001' });
  await deleteDialog.getByRole('button', { name: 'Borrar el ticket' }).click();
  await expect(anaChannels.getByText('ticket-0001')).toHaveCount(0);
  await expect(luisChannels.getByText('ticket-0001')).toHaveCount(0);
});

/**
 * Tickets in the channel list and handing them over (docs/08, tickets): Luis opens two; each
 * shows with the ticket icon, the newest at the top of its category. Ana claims it and her row
 * carries her avatar with the "you" ring; Bea, from staff, sees Ana's. Ana hands it to Bea (the
 * picker only brings staff): it reaches Bea like a mention and her row becomes hers. Ana closes
 * it: dimmed and with the padlock, for staff.
 */
test('tickets in the list: their icon, who handles it, handing it over and closed with a padlock', async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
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
    await ctx.post(`${API}/api/v1/guilds`, { ...asAna, data: { name: 'Mesa de turnos' } })
  ).json()) as { id: string; systemChannelId: string };
  const category = (await (
    await ctx.post(`${API}/api/v1/guilds/${server.id}/channels`, {
      ...asAna,
      data: { type: 'category', name: 'Tickets' },
    })
  ).json()) as { id: string };
  const support = (await (
    await ctx.post(`${API}/api/v1/guilds/${server.id}/roles`, {
      ...asAna,
      data: { name: 'Soporte', permissions: '0' },
    })
  ).json()) as { id: string };
  const { code } = (await (
    await ctx.post(`${API}/api/v1/channels/${server.systemChannelId}/invites`, {
      ...asAna,
      data: {},
    })
  ).json()) as { code: string };

  const beaCtx = await apiRequest.newContext();
  const bea = await createUser(beaCtx, 'Bea');
  const luisCtx = await apiRequest.newContext();
  const luis = await createUser(luisCtx, 'Luis');
  for (const [requests, who] of [
    [beaCtx, bea],
    [luisCtx, luis],
  ] as const) {
    await requests.post(`${API}/api/v1/invites/${code}`, {
      headers: { ...ORIGIN, cookie: who.cookie },
    });
  }
  await ctx.put(`${API}/api/v1/guilds/${server.id}/members/${bea.id}/roles/${support.id}`, asAna);

  // A panel without questions, with the category and the support role.
  const panel = (await (
    await ctx.post(`${API}/api/v1/guilds/${server.id}/ticket-panels`, {
      ...asAna,
      data: {
        channelId: server.systemChannelId,
        title: 'Turnos',
        options: [
          {
            id: 'turno',
            label: 'Pedir turno',
            categoryId: category.id,
            supportRoleIds: [support.id],
            maxOpenPerUser: 3,
          },
        ],
      },
    })
  ).json()) as { messageId: string };
  const openOne = async () => {
    const r = await luisCtx.post(
      `${API}/api/v1/channels/${server.systemChannelId}/ticket-panels/${panel.messageId}/open`,
      { headers: { ...ORIGIN, cookie: luis.cookie }, data: { optionId: 'turno' } },
    );
    expect(r.status()).toBe(201);
  };
  await openOne();

  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${server.systemChannelId}`);
  const anaChannels = page.getByRole('navigation', { name: 'Canales de Mesa de turnos' });
  const anaRow = (number: string) => anaChannels.locator('a', { hasText: `ticket-${number}` });
  await expect(anaRow('0001')).toBeVisible();
  // The ticket icon and not the hash; with nobody handling it, no avatar.
  await expect(anaRow('0001').locator('[data-ticket-icon]')).toBeVisible();
  await expect(anaRow('0001').locator('[data-ticket-handler]')).toHaveCount(0);
  await expect(
    anaChannels.locator('a', { hasText: 'general' }).locator('[data-ticket-icon]'),
  ).toHaveCount(0);

  // Bea, from staff, in the general channel.
  const beaPage: Page = await (await browser.newContext({ locale: 'es-ES' })).newPage();
  await signIn(beaPage, bea);
  await beaPage.goto(`/servers/${server.id}/${server.systemChannelId}`);
  const beaChannels = beaPage.getByRole('navigation', { name: 'Canales de Mesa de turnos' });
  const beaRow = (number: string) => beaChannels.locator('a', { hasText: `ticket-${number}` });
  await expect(beaRow('0001').locator('[data-ticket-icon]')).toBeVisible();

  // Ana claims it: her row carries her avatar, with the "you" ring; Bea's, Ana's.
  await anaRow('0001').click();
  const anaTicket = page.locator('[data-ticket="0001"]');
  await anaTicket.getByRole('button', { name: 'Reclamar' }).click();
  await expect(anaRow('0001').locator('[data-ticket-handler="me"]')).toBeVisible();
  await expect(beaRow('0001').locator(`[data-ticket-handler="${ana.id}"]`)).toBeVisible();

  // Ana hands it to Bea: in the picker there's only staff (Bea), not Luis.
  await anaTicket.getByRole('button', { name: 'Pasar a…' }).click();
  const handOver = page.getByRole('dialog', { name: 'Pasar el ticket 0001' });
  await expect(handOver.getByRole('button', { name: 'Pasárselo a Bea' })).toBeVisible();
  await expect(handOver.getByRole('button', { name: 'Pasárselo a Luis' })).toHaveCount(0);
  await expect(handOver.getByRole('button', { name: 'Pasárselo a Ana' })).toHaveCount(0);
  await handOver.getByRole('button', { name: 'Pasárselo a Bea' }).click();
  await expect(handOver).toBeHidden();
  await expect(page.getByText('Ana le ha pasado el ticket a Bea')).toBeVisible();
  await expect(anaTicket.locator('[data-handler]')).toHaveText('Bea');
  await expect(anaRow('0001').locator(`[data-ticket-handler="${bea.id}"]`)).toBeVisible();

  // It reaches Bea like a mention: the number on the row, which is now hers.
  await expect(beaRow('0001').getByLabel('1 mención')).toBeVisible();
  await expect(beaRow('0001').locator('[data-ticket-handler="me"]')).toBeVisible();
  await beaRow('0001').click();
  await expect(beaPage.locator('[data-ticket-line="transferred"] [data-mention]')).toBeVisible();

  // The newest, at the top of its category.
  await openOne();
  await expect(anaRow('0002')).toBeVisible();
  const order = await anaChannels
    .locator('a', { hasText: /ticket-000/ })
    .evaluateAll((rows) => rows.map((row) => /ticket-\d+/.exec(row.textContent)?.[0]));
  expect(order).toEqual(['ticket-0002', 'ticket-0001']);

  // Ana closes 0001: for staff it stays in the list, dimmed and with the padlock.
  await anaRow('0001').click();
  await anaTicket.getByRole('button', { name: 'Cerrar el ticket' }).click();
  const confirm = page.getByRole('dialog', { name: 'Cerrar el ticket 0001' });
  await confirm.getByRole('button', { name: 'Cerrar el ticket' }).click();
  await expect(anaRow('0001').locator('[data-ticket-closed]')).toBeVisible();
  await expect(anaRow('0001').locator('[data-ticket-handler]')).toHaveCount(0);
  await expect(beaRow('0001').locator('[data-ticket-closed]')).toBeVisible();
  await expect(anaRow('0002').locator('[data-ticket-closed]')).toHaveCount(0);
});

/**
 * A server of Ana's with a panel without questions (`Apelar`) in #general, and Luis inside.
 * The two tests below use it.
 */
async function serverWithPanel(name: string) {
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
    await ctx.post(`${API}/api/v1/guilds`, { ...asAna, data: { name } })
  ).json()) as { id: string; systemChannelId: string };
  const { code } = (await (
    await ctx.post(`${API}/api/v1/channels/${server.systemChannelId}/invites`, {
      ...asAna,
      data: {},
    })
  ).json()) as { code: string };
  const panel = (await (
    await ctx.post(`${API}/api/v1/guilds/${server.id}/ticket-panels`, {
      ...asAna,
      data: {
        channelId: server.systemChannelId,
        title: 'Apelaciones',
        options: [{ id: 'apelar', label: 'Apelar' }],
      },
    })
  ).json()) as { messageId: string };

  const luisCtx = await apiRequest.newContext();
  const luis = await createUser(luisCtx, 'Luis');
  await luisCtx.post(`${API}/api/v1/invites/${code}`, {
    headers: { ...ORIGIN, cookie: luis.cookie },
  });
  return { ctx, ana, asAna, server, panel, luisCtx, luis };
}

/**
 * Someone timed out can appeal (docs/04, timeouts): Luis, timed out, has no field in #general
 * (the timeout notice in its place); he clicks `Apelar`, the button opens his ticket and there
 * he does have the field, with the notice that in his ticket he can write to staff. He writes
 * and his message goes out; and he can close it.
 */
test('someone timed out opens a ticket and writes in it', async ({ page }) => {
  test.setTimeout(90_000);
  const { ctx, asAna, server, luis } = await serverWithPanel('Mesa de apelaciones');
  const timedOut = await ctx.put(`${API}/api/v1/guilds/${server.id}/members/${luis.id}/timeout`, {
    ...asAna,
    data: { seconds: 600 },
  });
  expect(timedOut.status()).toBe(200);

  await signIn(page, luis);
  await page.goto(`/servers/${server.id}/${server.systemChannelId}`);
  const field = page.getByRole('textbox', { name: 'Escribe un mensaje' });
  // In #general he only reads: the notice instead of the field.
  await expect(page.locator('[data-timed-out]')).toBeVisible();
  await expect(field).toHaveCount(0);

  // The panel's button doesn't show disabled, and it opens his ticket.
  const button = page
    .locator('[data-ticket-panel="Apelaciones"]')
    .getByRole('button', { name: 'Apelar' });
  await expect(button).not.toHaveAttribute('aria-disabled', 'true');
  await button.click();
  const ticket = page.locator('[data-ticket="0001"]');
  await expect(ticket).toBeVisible();

  // In his ticket, the field and the notice of why here it's allowed.
  await expect(field).toBeVisible();
  await expect(page.locator('[data-timed-out-in-ticket]')).toContainText(
    'en tu ticket puedes escribir al equipo',
  );
  await expect(page.locator('[data-timed-out]')).toHaveCount(0);
  await field.fill('Creo que el aislamiento ha sido un error.');
  await field.press('Enter');
  await expect(page.getByText('Creo que el aislamiento ha sido un error.')).toBeVisible();
  // And he can close it, as whoever opens it.
  await expect(ticket.getByRole('button', { name: 'Cerrar el ticket' })).toBeVisible();
});

/**
 * If whoever opened a ticket leaves the server, it's closed on its own (docs/02, tickets):
 * Ana, with Luis's ticket in front of her, sees it turn closed, with the line saying why and
 * the padlock in the list; and reopening it with Luis gone says it can't be done.
 */
test('whoever opened a ticket leaves the server and staff see it closed', async ({ page }) => {
  test.setTimeout(90_000);
  const { ana, server, panel, luisCtx, luis } = await serverWithPanel('Mesa de salidas');
  const opened = await luisCtx.post(
    `${API}/api/v1/channels/${server.systemChannelId}/ticket-panels/${panel.messageId}/open`,
    { headers: { ...ORIGIN, cookie: luis.cookie }, data: { optionId: 'apelar' } },
  );
  expect(opened.status()).toBe(201);
  const { channelId } = (await opened.json()) as { channelId: string };

  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${channelId}`);
  const ticket = page.locator('[data-ticket="0001"]');
  await expect(ticket).toHaveAttribute('data-status', 'open');

  const left = await luisCtx.delete(`${API}/api/v1/guilds/${server.id}/members/@me`, {
    headers: { ...ORIGIN, cookie: luis.cookie },
  });
  expect(left.status()).toBe(204);

  await expect(ticket).toHaveAttribute('data-status', 'closed');
  await expect(
    page.getByText('Se ha cerrado el ticket porque Luis ya no está en el servidor'),
  ).toBeVisible();
  const channels = page.getByRole('navigation', { name: 'Canales de Mesa de salidas' });
  await expect(
    channels.locator('a', { hasText: 'ticket-0001' }).locator('[data-ticket-closed]'),
  ).toBeVisible();

  await ticket.getByRole('button', { name: 'Reabrir' }).click();
  await expect(
    page.getByText('Este ticket no se puede reabrir: quien lo abrió ya no está en el servidor.'),
  ).toBeVisible();
  await expect(ticket).toHaveAttribute('data-status', 'closed');
});
