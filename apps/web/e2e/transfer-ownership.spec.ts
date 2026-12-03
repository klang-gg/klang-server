import type { Browser, Page } from '@playwright/test';

import { expect, request as apiRequest, test } from './utils/test.js';
import {
  API,
  ORIGIN,
  createUser,
  openSettings as openUserSettings,
  signIn,
  type TestUser,
} from './utils/users.js';

/**
 * Transferring a server's ownership (docs/02, ownership transfer), as in Discord: from
 * Server settings › Overview or from a member's menu, with the password. Afterwards the new
 * owner sees what only an owner sees (live, without reloading) and the old one no longer.
 */

const PASSWORD = 'una-contraseña-larga';

async function fetchApi<T = unknown>(
  who: TestUser,
  method: string,
  path: string,
  data?: unknown,
): Promise<T> {
  const ctx = await apiRequest.newContext();
  const response = await ctx.fetch(`${API}${path}`, {
    method,
    headers: { ...ORIGIN, cookie: who.cookie },
    ...(data === undefined ? {} : { data }),
  });
  expect(response.ok(), `${method} ${path}: ${String(response.status())}`).toBe(true);
  const text = await response.text();
  return (text === '' ? null : JSON.parse(text)) as T;
}

/** A registered account: anonymous ones can't create servers nor receive one. */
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
      password: PASSWORD,
    },
  });
  expect(claim.ok()).toBe(true);
  return { ...user, username: `e2e${suffix}` };
}

/** A server of `owner`'s with `members` inside, and its text channel. */
async function serverWith(owner: TestUser, name: string, members: readonly TestUser[]) {
  const server = await fetchApi<{ id: string; channels: { id: string; type: string }[] }>(
    owner,
    'POST',
    '/api/v1/guilds',
    { name },
  );
  const general = server.channels.find((c) => c.type === 'text')?.id ?? '';
  const { code } = await fetchApi<{ code: string }>(
    owner,
    'POST',
    `/api/v1/channels/${general}/invites`,
    {},
  );
  for (const member of members) await fetchApi(member, 'POST', `/api/v1/invites/${code}`);
  return { id: server.id, general };
}

async function session(browser: Browser, who: TestUser, path: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await signIn(page, who);
  await page.goto(path);
  return page;
}

/** Server settings, from the server's menu (its name, at the top of the channel list). */
async function openSettings(page: Page, serverName: string) {
  await page.getByRole('button', { name: serverName, exact: true }).click();
  await page.getByRole('menuitem', { name: 'Ajustes del servidor' }).click();
  return page.getByRole('dialog');
}

test('from Server settings: the new owner sees the owner settings and the old one no longer', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const ana = await registered('Ana');
  const bea = await registered('Bea');
  const server = await serverWith(ana, 'Herencia', [bea]);
  // Ana keeps an administrator role: she'll still see Server settings, without the owner's part.
  const role = await fetchApi<{ id: string }>(ana, 'POST', `/api/v1/guilds/${server.id}/roles`, {
    name: 'Admin',
    permissions: (1n << 62n).toString(),
  });
  await fetchApi(ana, 'PUT', `/api/v1/guilds/${server.id}/members/${ana.id}/roles/${role.id}`);

  const anaPage = await session(browser, ana, `/servers/${server.id}/${server.general}`);
  const beaPage = await session(browser, bea, `/servers/${server.id}/${server.general}`);
  const transferSection = (page: Page) =>
    page.getByRole('dialog').getByRole('heading', { name: 'Transferir la propiedad' });
  const deleteSection = (page: Page) =>
    page.getByRole('dialog').getByRole('heading', { name: 'Borrar el servidor' });

  await test.step('Bea, a member, has no Server settings at all', async () => {
    await beaPage.getByRole('button', { name: 'Herencia', exact: true }).click();
    await expect(beaPage.getByRole('menuitem', { name: 'Ajustes del servidor' })).toHaveCount(0);
    await beaPage.keyboard.press('Escape');
  });

  await test.step('Ana chooses Bea and confirms with her password', async () => {
    const settings = await openSettings(anaPage, 'Herencia');
    await expect(transferSection(anaPage)).toBeVisible();
    await settings.getByRole('button', { name: 'Transferir la propiedad' }).click();

    const dialog = anaPage.getByRole('dialog', { name: 'Transferir la propiedad de Herencia' });
    await dialog
      .getByRole('list', { name: 'A quién se lo pasas' })
      .getByRole('button', { name: /Bea/ })
      .click();
    await expect(dialog.getByText('Bea se queda con el servidor', { exact: false })).toBeVisible();

    // A wrong password says so, and nothing changes.
    await dialog.getByLabel('Tu contraseña').fill('no-es-esta');
    await dialog.getByRole('button', { name: 'Transferir la propiedad' }).click();
    await expect(dialog.getByText('Esa no es tu contraseña.')).toBeVisible();

    await dialog.getByLabel('Tu contraseña').fill(PASSWORD);
    await dialog.getByRole('button', { name: 'Transferir la propiedad' }).click();
    await expect(
      anaPage.getByRole('status').filter({ hasText: 'Has transferido Herencia a Bea.' }),
    ).toBeVisible();
    await expect(dialog).toHaveCount(0);
  });

  await test.step('Ana still manages it with her role, without the owner settings', async () => {
    await expect(transferSection(anaPage)).toHaveCount(0);
    await expect(deleteSection(anaPage)).toHaveCount(0);
    await anaPage.keyboard.press('Escape');
  });

  await test.step('Bea, without reloading, now has them; and the audit log says so', async () => {
    const settings = await openSettings(beaPage, 'Herencia');
    await expect(transferSection(beaPage)).toBeVisible();
    await expect(deleteSection(beaPage)).toBeVisible();
    await settings.getByRole('tab', { name: 'Registro' }).click();
    await expect(
      settings.getByText('transfirió la propiedad del servidor a', { exact: false }),
    ).toBeVisible();
  });
});

test('from a member’s menu: only the owner sees it, and a guest isn’t offered', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const ana = await registered('Ana');
  const bea = await registered('Bea');
  const guest = await createUser(await apiRequest.newContext(), 'Invitada');
  const server = await serverWith(ana, 'Menú', [bea, guest]);

  const anaPage = await session(browser, ana, `/servers/${server.id}/${server.general}`);
  const members = anaPage.getByRole('complementary', { name: 'Miembros del servidor' });
  const menu = anaPage.getByRole('menu');

  await members.getByRole('button', { name: /Invitada/ }).click({ button: 'right' });
  await expect(menu.getByRole('menuitem', { name: 'Enviar un mensaje' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Transferir la propiedad' })).toHaveCount(0);
  await anaPage.keyboard.press('Escape');

  await members.getByRole('button', { name: /Bea/ }).click({ button: 'right' });
  await menu.getByRole('menuitem', { name: 'Transferir la propiedad' }).click();
  const dialog = anaPage.getByRole('dialog', { name: 'Transferir la propiedad de Menú' });
  await dialog.getByLabel('Tu contraseña').fill(PASSWORD);
  await dialog.getByRole('button', { name: 'Transferir la propiedad' }).click();
  await expect(
    anaPage.getByRole('status').filter({ hasText: 'Has transferido Menú a Bea.' }),
  ).toBeVisible();

  // Now it's Bea's: Ana, without roles, no longer has Server settings nor that option.
  await anaPage.getByRole('button', { name: 'Menú', exact: true }).click();
  await expect(anaPage.getByRole('menuitem', { name: 'Ajustes del servidor' })).toHaveCount(0);
  await anaPage.keyboard.press('Escape');
  await members.getByRole('button', { name: /Bea/ }).click({ button: 'right' });
  await expect(menu.getByRole('menuitem', { name: 'Transferir la propiedad' })).toHaveCount(0);
});

test('deleting the account: an owner is asked to transfer first, and can from the same dialog', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const ana = await registered('Ana');
  const bea = await registered('Bea');
  await serverWith(ana, 'Legado', [bea]);

  await signIn(page, ana);
  await page.goto('/messages');
  await openUserSettings(page);
  await page.getByRole('tab', { name: 'Privacidad' }).click();
  await page.getByRole('button', { name: 'Borrar mi cuenta' }).click();
  const dialog = page.getByRole('dialog', { name: 'Borrar tu cuenta' });
  await dialog.getByLabel('Tu contraseña').fill(PASSWORD);
  await dialog.getByRole('button', { name: 'Borrar mi cuenta' }).click();

  const blocking = dialog.getByRole('alert');
  await expect(blocking).toContainText('Pásaselo a alguien o bórralo antes de borrar tu cuenta');
  await expect(blocking).toContainText('Legado');
  await blocking.getByRole('button', { name: 'Transferir la propiedad de Legado' }).click();

  const transfer = page.getByRole('dialog', { name: 'Transferir la propiedad de Legado' });
  await transfer
    .getByRole('list', { name: 'A quién se lo pasas' })
    .getByRole('button', { name: /Bea/ })
    .click();
  await transfer.getByLabel('Tu contraseña').fill(PASSWORD);
  await transfer.getByRole('button', { name: 'Transferir la propiedad' }).click();
  await expect(transfer).toHaveCount(0);
  // Nothing blocks it any more: the deletion goes through.
  await expect(blocking).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Borrar mi cuenta' }).click();
  await expect(page.getByRole('dialog', { name: 'Tu cuenta se borrará' })).toBeVisible();
});

test('with nobody to hand it to, the dialog invites to bring someone, and comes back', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const ana = await registered('Ana');
  const guest = await createUser(await apiRequest.newContext(), 'Invitada');
  const server = await serverWith(ana, 'Solo', [guest]);

  const anaPage = await session(browser, ana, `/servers/${server.id}/${server.general}`);
  const settings = await openSettings(anaPage, 'Solo');
  await settings.getByRole('button', { name: 'Transferir la propiedad' }).click();
  const dialog = anaPage.getByRole('dialog', { name: 'Transferir la propiedad de Solo' });
  // A guest can't receive it: the empty state says so and what to do (docs/08).
  await expect(
    dialog.getByText('No hay nadie más en el servidor con la cuenta registrada.'),
  ).toBeVisible();
  await expect(dialog.getByText(/^Invita a quien quieras que lo lleve/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Invitar gente' }).click();

  const invite = anaPage.getByRole('dialog', { name: 'Invitar a Solo' });
  await expect(invite).toBeVisible();
  // Painted isn't listening yet: Radix signs the dialog up for Escape in an effect, and an
  // Escape a few ms after painting (it happened in CI, 4 ms) closes the settings below it.
  // Focus moves in after that sign-up.
  await expect
    .poll(() => invite.evaluate((element) => element.contains(document.activeElement)))
    .toBe(true);
  await anaPage.keyboard.press('Escape');
  await expect(invite).toBeHidden();
  await expect(dialog).toBeVisible();
});
