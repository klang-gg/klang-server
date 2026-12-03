import { expect, test, type APIRequestContext, type Page } from './utils/test.js';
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
 * Saving messages (docs/02, `saved_messages`; Klang 0.0.19), end to end: save from a
 * message's menu (the right-click one and the three-dot one), see it behind the inbox's "Saved" tab
 * with where it is, jump to it from another conversation and remove it; and another session of
 * yours seeing it right away, without reloading.
 */

/** Creating servers requires a registered account (docs/00). */
async function register(ctx: APIRequestContext, user: TestUser, name: string): Promise<TestUser> {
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
  if (!response.ok()) throw new Error(`Could not register (HTTP ${String(response.status())}).`);
  return { ...user, username: `e2e${suffix}` };
}

/** Send through the API, waiting if the channel's 5-every-5-s limit kicks in. */
async function send(
  ctx: APIRequestContext,
  user: TestUser,
  channel: string,
  content: string,
): Promise<string> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const response = await ctx.post(`${API}/api/v1/channels/${channel}/messages`, {
      headers: { ...ORIGIN, cookie: user.cookie },
      data: { content },
    });
    if (response.status() !== 429) return ((await response.json()) as { id: string }).id;
    await new Promise((done) => setTimeout(done, 1_000));
  }
  throw new Error('The message limit did not clear.');
}

/** The inbox (docs/08, the top bar and the inbox), on its "Saved" tab. */
const panel = (page: Page) => page.getByRole('dialog', { name: 'Bandeja de entrada' });
const savedTab = (page: Page) => ({
  click: async (): Promise<void> => {
    await page.getByRole('button', { name: /^Bandeja de entrada/ }).click();
    await panel(page).getByRole('tab', { name: 'Guardados' }).click();
  },
});

test('save a message, see it in the inbox, jump to it and remove it, also in another session', async ({
  browser,
  playwright,
}) => {
  test.setTimeout(120_000);
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await register(ca, await createUser(ca, 'Ana'), 'Ana');
  const luis = await createUser(cl, 'Luis');
  const headers = { ...ORIGIN, cookie: ana.cookie };

  const server = (await (
    await ca.post(`${API}/api/v1/guilds`, { headers, data: { name: 'Club' } })
  ).json()) as { id: string; channels: { id: string; type: string; name: string }[] };
  const general = server.channels.find((channel) => channel.type === 'text');
  if (!general) throw new Error('The server has no text channel.');
  const { code } = (await (
    await ca.post(`${API}/api/v1/channels/${general.id}/invites`, { headers, data: {} })
  ).json()) as { code: string };
  await cl.post(`${API}/api/v1/invites/${code}`, { headers: { ...ORIGIN, cookie: luis.cookie } });
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  const dm = await openDm(ca, ana, [luis.id]);

  await send(ca, ana, general.id, 'Normas: sed amables');
  await send(ca, ana, general.id, 'Y nada de spam');
  await send(ca, ana, dm.channelId, 'La dirección es calle Mayor 5');

  // Luis, in two sessions at once (the laptop and the phone).
  const here = await (await browser.newContext()).newPage();
  const there = await (await browser.newContext()).newPage();
  await signIn(here, luis);
  await signIn(there, luis);
  await here.goto(`/servers/${server.id}/${general.id}`);
  await there.goto(`/messages/${dm.channelId}`);
  const rules = here.locator('article', { hasText: 'Normas: sed amables' });
  await expect(rules).toBeVisible();
  await expect(there.locator('article', { hasText: 'calle Mayor 5' })).toBeVisible();

  await test.step('with nothing saved, the tab invites to save', async () => {
    await savedTab(there).click();
    await expect(
      panel(there).getByText('Guarda los mensajes que quieras tener a mano.'),
    ).toBeVisible();
  });

  await test.step('the right click saves, and the other session sees it right away', async () => {
    await rules.click({ button: 'right' });
    await here.getByRole('menuitem', { name: 'Guardar mensaje' }).click();
    await expect(here.getByText('Mensaje guardado')).toBeVisible();

    // In the other session, with the list open, it shows up without reloading, with where it
    // is.
    const row = panel(there).locator('[data-saved-message]', { hasText: 'Normas: sed amables' });
    await expect(row).toBeVisible();
    await expect(row).toContainText(`#${general.name} en Club`);

    // And the menu already knows: now it offers removing it.
    await rules.click({ button: 'right' });
    await expect(here.getByRole('menuitem', { name: 'Quitar de guardados' })).toBeVisible();
    await expect(here.getByRole('menuitem', { name: 'Guardar mensaje' })).toHaveCount(0);
    await here.keyboard.press('Escape');
  });

  await test.step("from a direct message's three dots, too", async () => {
    await there.keyboard.press('Escape');
    const address = there.locator('article', { hasText: 'calle Mayor 5' });
    await address.hover();
    await address.getByRole('button', { name: 'Más acciones' }).click();
    await there.getByRole('menuitem', { name: 'Guardar mensaje' }).click();
    await expect(there.getByText('Mensaje guardado')).toBeVisible();
  });

  await test.step('the list, from last saved to first, with where each one is', async () => {
    await savedTab(here).click();
    const rows = panel(here).locator('[data-saved-message]');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText('calle Mayor 5');
    await expect(rows.nth(0)).toContainText('Mensaje directo con Ana');
    await expect(rows.nth(1)).toContainText('Normas: sed amables');
  });

  await test.step('clicking one leads to its conversation and to the message', async () => {
    await panel(here)
      .locator('[data-saved-message]', { hasText: 'calle Mayor 5' })
      .getByRole('button', { name: 'Ir al mensaje de Ana' })
      .click();
    await expect(panel(here)).toBeHidden();
    await expect(here).toHaveURL(new RegExp(`/messages/${dm.channelId}$`));
    const row = here.locator('article', { hasText: 'calle Mayor 5' });
    await expect(row).toBeVisible();
    await expect(row).toHaveClass(/flash/);
  });

  await test.step('removing it from the list removes it in every session', async () => {
    await savedTab(here).click();
    const row = panel(here).locator('[data-saved-message]', { hasText: 'Normas: sed amables' });
    await row.hover();
    await row.getByRole('button', { name: 'Quitar de guardados' }).click();
    await expect(row).toBeHidden();
    await expect(panel(here).locator('[data-saved-message]')).toHaveCount(1);
    await expect(here.getByText('Quitado de guardados')).toBeVisible();

    // The other session, without reloading: its list no longer has it.
    await savedTab(there).click();
    await expect(panel(there).locator('[data-saved-message]')).toHaveCount(1);
    await expect(panel(there).locator('[data-saved-message]')).toContainText('calle Mayor 5');
    await there.keyboard.press('Escape');
  });

  await test.step('removing it from its menu, and the other session offers saving it again', async () => {
    await here.keyboard.press('Escape');
    const address = here.locator('article', { hasText: 'calle Mayor 5' });
    await address.click({ button: 'right' });
    await here.getByRole('menuitem', { name: 'Quitar de guardados' }).click();

    const addressThere = there.locator('article', { hasText: 'calle Mayor 5' });
    await expect(async () => {
      await addressThere.click({ button: 'right' });
      await expect(there.getByRole('menuitem', { name: 'Guardar mensaje' })).toBeVisible({
        timeout: 1_000,
      });
    }).toPass();
    await there.keyboard.press('Escape');
    await savedTab(there).click();
    await expect(
      panel(there).getByText('Guarda los mensajes que quieras tener a mano.'),
    ).toBeVisible();
  });
});
