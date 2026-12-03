import { giftTier } from './utils/plans.js';
import { expect, request as apiRequest, test } from './utils/test.js';
import { API, ORIGIN, WEB, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * The Tier 2 custom invite link (docs/06), end to end: without a tier, Settings › Invites says
 * what it is and what's needed; with Tier 2 (gifted by an admin, `utils/plans.ts`) it's set from
 * there, with its errors, and whoever opens `/invite/<link>` without an account joins the
 * server.
 */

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

async function createServer(owner: TestUser, name: string) {
  const ctx = await apiRequest.newContext();
  const created = await ctx.post(`${API}/api/v1/guilds`, {
    headers: { ...ORIGIN, cookie: owner.cookie },
    data: { name },
  });
  expect(created.ok()).toBe(true);
  return (await created.json()) as { id: string; systemChannelId: string };
}

test('it is set from Settings › Invites and you join through /invite/<link>', async ({
  page,
  browser,
}) => {
  test.setTimeout(90_000);
  const ana = await registered('Ana');
  const server = await createServer(ana, 'Dead by Daylight ES');
  const suffix = Date.now().toString(36);
  const link = `dbd-es-${suffix}`;

  // Another server already has one: it can't be repeated.
  const other = await createServer(ana, 'Vecinos');
  await giftTier(other.id, 2);
  const taken = `vecinos-${suffix}`;
  const ctx = await apiRequest.newContext();
  await expect
    .poll(async () =>
      (
        await ctx.put(`${API}/api/v1/guilds/${other.id}/custom-invite`, {
          headers: { ...ORIGIN, cookie: ana.cookie },
          data: { code: taken },
        })
      ).status(),
    )
    .toBe(200);

  // Without a tier: the padlock, what it is and "Upgrade server", with no field.
  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${server.systemChannelId}`);
  await page.getByRole('button', { name: 'Dead by Daylight ES', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Ajustes del servidor' }).click();
  const settings = page.getByRole('dialog');
  await settings.getByRole('tab', { name: 'Invitaciones' }).click();
  const section = settings.locator('[data-custom-invite]');
  await expect(section.getByText(/Es de los servidores con Tier 2\./)).toBeVisible();
  await expect(section.getByRole('button', { name: 'Mejorar el servidor' })).toBeVisible();
  await expect(section.getByLabel('Enlace personalizado')).toHaveCount(0);

  // Tier 2 arrives through the gateway and the field shows up, without closing the settings.
  await giftTier(server.id, 2);
  const field = section.getByLabel('Enlace personalizado');
  await expect(field).toBeVisible();
  // With the web's domain in front, which is what gets shared.
  await expect(section).toContainText(`${new URL(WEB).host}/invite/`);
  const save = section.getByRole('button', { name: 'Guardar', exact: true });

  // What isn't valid is said while typing, and saving isn't allowed.
  await field.fill('dbd--es');
  await expect(section.getByRole('alert')).toHaveText(
    'Sin guiones al principio ni al final, ni dos seguidos.',
  );
  await expect(save).toBeDisabled();
  await field.fill('admin');
  await expect(section.getByRole('alert')).toHaveText(
    'Ese enlace está reservado. Prueba con otro.',
  );
  await expect(save).toBeDisabled();

  // A taken one is reported by the API on saving.
  await field.fill(taken);
  await save.click();
  await expect(section.getByRole('alert')).toHaveText(
    'Ese enlace ya lo tiene otro servidor. Prueba con otro.',
  );

  // It's typed in upper case and stays in lower case.
  await field.fill(link.toUpperCase());
  await expect(field).toHaveValue(link);
  await save.click();
  await expect(section.getByText('Guardado', { exact: true })).toBeVisible();
  await expect(section.getByRole('button', { name: 'Copiar el enlace' })).toBeVisible();
  await expect(section).toContainText('Nadie ha entrado por él todavía');
  await expect(save).toBeDisabled();

  // Someone without an account opens the link and joins the server.
  const outsider = await (await browser.newContext()).newPage();
  await outsider.goto(`/invite/${link}`);
  const card = outsider.getByRole('article', { name: 'Invitación a Dead by Daylight ES' });
  await expect(card.getByRole('heading', { level: 1, name: 'Dead by Daylight ES' })).toBeVisible();
  await expect(card).toContainText('Te han invitado a unirte a');
  await card.getByRole('button', { name: 'Entrar sin registrarme y unirme' }).click();
  await expect(outsider).toHaveURL(new RegExp(`/servers/${server.id}`));
  await expect(outsider.getByRole('heading', { level: 1, name: 'general' })).toBeVisible();

  // Ana sees it counted when she opens the section again.
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Dead by Daylight ES', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Ajustes del servidor' }).click();
  await page.getByRole('dialog').getByRole('tab', { name: 'Invitaciones' }).click();
  await expect(page.locator('[data-custom-invite]')).toContainText('1 persona ha entrado por él');

  // And it's removed: the link stops leading to the server.
  await page
    .locator('[data-custom-invite]')
    .getByRole('button', { name: 'Quitar', exact: true })
    .click();
  await expect(page.locator('[data-custom-invite]').getByLabel('Enlace personalizado')).toHaveValue(
    '',
  );
  const after = await ctx.get(`${API}/api/v1/public/invites/${link}`);
  expect(after.status()).toBe(404);
});

test('"Invite people" offers the server\'s link first, and lets you create a normal one', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const ana = await registered('Ana');
  const server = await createServer(ana, 'La cripta');
  await giftTier(server.id, 2);
  const link = `cripta-${Date.now().toString(36)}`;
  const ctx = await apiRequest.newContext();
  await expect
    .poll(async () =>
      (
        await ctx.put(`${API}/api/v1/guilds/${server.id}/custom-invite`, {
          headers: { ...ORIGIN, cookie: ana.cookie },
          data: { code: link },
        })
      ).status(),
    )
    .toBe(200);

  // Luis joins through the link: he can invite (@everyone's CREATE_INVITE), not manage.
  const luis = await createUser(ctx, 'Luis');
  expect(
    (
      await ctx.post(`${API}/api/v1/invites/${link}`, {
        headers: { ...ORIGIN, cookie: luis.cookie },
        data: {},
      })
    ).ok(),
  ).toBe(true);
  const serverInvites = async () =>
    (await (
      await ctx.get(`${API}/api/v1/guilds/${server.id}/invites`, {
        headers: { cookie: ana.cookie },
      })
    ).json()) as { code: string }[];

  await signIn(page, luis);
  await page.goto(`/servers/${server.id}/${server.systemChannelId}`);
  await page.getByRole('button', { name: 'La cripta', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Invitar gente' }).click();
  const dialog = page.getByRole('dialog');
  const field = dialog.getByLabel('Enlace de invitación');
  await expect(field).toHaveValue(`${WEB}/invite/${link}`);
  await expect(dialog).toContainText('Es el enlace del servidor: no caduca, sin límite de usos.');
  // Opening the dialog hasn't used up any invite.
  expect(await serverInvites()).toEqual([]);

  // One with an expiry, for whoever wants it.
  await dialog.getByRole('button', { name: 'Crear una con caducidad o usos' }).click();
  await dialog.getByRole('button', { name: 'Crear un enlace con esto' }).click();
  await expect(field).toHaveValue(/\/invite\/[a-z0-9]{8}$/);
  await expect(dialog).toContainText('Caduca en 7 días, sin límite de usos.');
  expect(await serverInvites()).toHaveLength(1);

  // And back to the server's one.
  await dialog.getByRole('button', { name: 'Usar el enlace del servidor' }).click();
  await expect(field).toHaveValue(`${WEB}/invite/${link}`);
});
