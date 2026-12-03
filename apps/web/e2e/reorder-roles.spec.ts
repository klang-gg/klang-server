import { Permission } from '@klang/shared';

import { expect, request as apiRequest, test, type Page } from './utils/test.js';
import { API, ORIGIN, createUser, signIn } from './utils/users.js';

/**
 * Dragging a role in Server settings › Roles: the one in hand follows the pointer.
 *
 * The settings are a dialog centred with `translate`, and with an ancestor like that the
 * `fixed` of the role in hand was measured from the dialog: it came out displaced, outside the
 * modal (seen in October 2026). Now it goes in a portal (sortable.tsx, `SortableRoles`).
 */
test('the role dragged in the settings goes under the pointer', async ({ page }) => {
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
    await ctx.post(`${API}/api/v1/guilds`, { ...asAna, data: { name: 'Ordenar' } })
  ).json()) as { id: string; systemChannelId: string };
  for (const name of ['Arriba', 'En medio', 'Abajo']) {
    await ctx.post(`${API}/api/v1/guilds/${server.id}/roles`, { ...asAna, data: { name } });
  }

  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${server.systemChannelId}`);
  await page.getByRole('button', { name: 'Ordenar', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Ajustes del servidor' }).click();
  const settings = page.getByRole('dialog');
  await settings.getByRole('tab', { name: 'Roles', exact: true }).click();

  // The draggable list arrives in its own chunk (React.lazy): until then there's a still one.
  await expect(settings.getByRole('button', { name: 'Mover En medio' })).toBeAttached();
  const row = settings.getByRole('listitem').filter({ hasText: 'En medio' }).first();
  await expect(row).toBeVisible();
  const box = await row.boundingBox();
  if (!box) throw new Error("The role's row is missing.");
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;

  await page.mouse.move(x, y);
  await page.mouse.down();
  // A few steps, to pass the sensor's threshold and really pick it up.
  await page.mouse.move(x, y + 6, { steps: 3 });
  await page.mouse.move(x, y + 30, { steps: 6 });

  const inHand = page.locator('[data-role-in-hand]');
  await expect(inHand).toBeVisible();
  const hand = await inHand.boundingBox();
  if (!hand) throw new Error('The role in hand is missing.');
  // The pointer falls inside what's carried (or very close), not halfway across the screen.
  expect(Math.abs(hand.y + hand.height / 2 - (y + 30))).toBeLessThan(hand.height);
  const dialog = await settings.first().boundingBox();
  if (!dialog) throw new Error('The dialog is missing.');
  expect(hand.x).toBeGreaterThanOrEqual(dialog.x - 1);
  expect(hand.y).toBeGreaterThanOrEqual(dialog.y - 1);

  await page.mouse.up();
});

/** The order of the Settings › Roles list, top to bottom (without @everyone). */
async function roleOrder(page: Page): Promise<string[]> {
  return page
    .getByRole('dialog')
    .getByRole('list')
    .first()
    .getByRole('listitem')
    .evaluateAll((rows) => rows.map((row) => row.textContent.trim()));
}

/** Grabs a row and drops it on another, with the mouse. */
async function dropOnto(page: Page, from: string, to: string): Promise<void> {
  const list = page.getByRole('dialog').getByRole('list').first();
  const source = await list.getByRole('listitem').filter({ hasText: from }).first().boundingBox();
  const target = await list.getByRole('listitem').filter({ hasText: to }).first().boundingBox();
  if (!source || !target) throw new Error('The rows are missing.');
  const x = source.x + source.width / 2;
  await page.mouse.move(x, source.y + source.height / 2);
  await page.mouse.down();
  await page.mouse.move(x, source.y + source.height / 2 + 8, { steps: 3 });
  await page.mouse.move(x, target.y + target.height / 2 - 4, { steps: 12 });
  await page.mouse.up();
}

/**
 * Whoever manages roles without being the owner (reported after 0.0.15, "the roles go back when
 * I drop them"): what's at their level or above shows at the top and still, with no handle;
 * theirs moves, and what they drop stays where it's dropped, also after reloading. A role they
 * create is born at the bottom and they can move it (docs/02, roles).
 */
test("without being the owner, yours move and stay, and what's above can't be grabbed", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const ctx = await apiRequest.newContext();
  const ana = await createUser(ctx, 'Ana');
  const beaCtx = await apiRequest.newContext();
  const bea = await createUser(beaCtx, 'Bea');
  for (const [who, name] of [
    [ana, 'Ana'],
    [bea, 'Bea'],
  ] as const) {
    const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    await (who === bea ? beaCtx : ctx).post(`${API}/api/v1/users/@me/claim`, {
      headers: { ...ORIGIN, cookie: who.cookie },
      data: {
        username: `e2e${suffix}`,
        displayName: name,
        email: `e2e${suffix}@ejemplo.com`,
        password: 'una-contraseña-larga',
      },
    });
  }
  const asAna = { headers: { ...ORIGIN, cookie: ana.cookie } };
  const server = (await (
    await ctx.post(`${API}/api/v1/guilds`, { ...asAna, data: { name: 'Gestionado' } })
  ).json()) as { id: string; systemChannelId: string };
  // They're born at the bottom: top to bottom it ends up `Gestión` > `Alto` > `Bajo`.
  const managers = (await (
    await ctx.post(`${API}/api/v1/guilds/${server.id}/roles`, {
      ...asAna,
      data: { name: 'Gestión', permissions: Permission.MANAGE_ROLES.toString() },
    })
  ).json()) as { id: string };
  for (const name of ['Alto', 'Bajo']) {
    await ctx.post(`${API}/api/v1/guilds/${server.id}/roles`, { ...asAna, data: { name } });
  }
  const { code } = (await (
    await ctx.post(`${API}/api/v1/channels/${server.systemChannelId}/invites`, {
      ...asAna,
      data: {},
    })
  ).json()) as { code: string };
  await beaCtx.post(`${API}/api/v1/invites/${code}`, {
    headers: { ...ORIGIN, cookie: bea.cookie },
  });
  await ctx.put(`${API}/api/v1/guilds/${server.id}/members/${bea.id}/roles/${managers.id}`, asAna);

  const open = async (): Promise<void> => {
    await page.goto(`/servers/${server.id}/${server.systemChannelId}`);
    await page.getByRole('button', { name: 'Gestionado', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Ajustes del servidor' }).click();
    await page.getByRole('dialog').getByRole('tab', { name: 'Roles', exact: true }).click();
    await expect(
      page.getByRole('dialog').getByRole('button', { name: 'Mover Bajo' }),
    ).toBeAttached();
  };
  await signIn(page, bea);
  await open();

  const settings = page.getByRole('dialog');
  // Her own role, at the top and with no handle.
  await expect(settings.getByRole('button', { name: 'Mover Gestión' })).toHaveCount(0);
  expect(await roleOrder(page)).toEqual(['Gestión', 'Alto', 'Bajo']);

  // Bajo onto Alto: it stays there.
  await dropOnto(page, 'Bajo', 'Alto');
  await expect.poll(() => roleOrder(page)).toEqual(['Gestión', 'Bajo', 'Alto']);
  // `Alto` onto `Gestión`, which can't be touched: it goes up as far as it can, and doesn't go
  // back.
  await dropOnto(page, 'Alto', 'Gestión');
  await expect.poll(() => roleOrder(page)).toEqual(['Gestión', 'Alto', 'Bajo']);
  await page.waitForTimeout(1000);
  expect(await roleOrder(page)).toEqual(['Gestión', 'Alto', 'Bajo']);

  // A role she creates is born at the bottom, and she can move it.
  await settings.getByRole('button', { name: 'Crear rol' }).click();
  await expect(settings.getByRole('button', { name: /^Mover / })).toHaveCount(3);

  await page.reload();
  await open();
  expect((await roleOrder(page)).slice(0, 3)).toEqual(['Gestión', 'Alto', 'Bajo']);
});
