import { confirmDecision, fillDecision } from './utils/decisions.js';
import { landscape } from './utils/images.js';
import { ADMIN_PANEL, totpCode, createStaffMember, sql, type StaffMember } from './utils/staff.js';
import { expect, request as apiRequest, test, type Page } from './utils/test.js';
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
 * Removing banners from the staff admin panel, end to end (docs/09, moderating public content): a
 * moderator removes a profile's banner from its user page and a server's from the report that
 * points at it, with its reason, and whoever was looking at it in the app sees it disappear
 * without reloading.
 */

const ADMIN_ORIGIN = { origin: ADMIN_PANEL, 'content-type': 'application/json' };

async function openAdminPanel(page: Page, member: StaffMember): Promise<void> {
  await page.goto(`${ADMIN_PANEL}/sign-in`);
  await page.getByLabel('Usuario o correo').fill(member.email);
  await page.getByLabel('Contraseña').fill(member.password);
  await page.getByRole('button', { name: 'Continuar' }).click();
  await page.getByLabel('Código de verificación').fill(totpCode(member.secret ?? ''));
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('navigation', { name: 'Secciones' })).toBeVisible();
}

/** A registered account: the profile banner and creating servers are for registered ones. */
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

/** Uploads an image the app's way: ask for the URL, upload to it and confirm. */
async function uploadImage(user: TestUser, path: string, png: Buffer): Promise<string> {
  const ctx = await apiRequest.newContext();
  const requested = await ctx.post(`${API}${path}`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: { format: 'png', size: png.length },
  });
  expect(requested.ok()).toBe(true);
  const { uploadUrl, key } = (await requested.json()) as { uploadUrl: string; key: string };
  expect(
    (await ctx.put(uploadUrl, { headers: { 'content-type': 'image/png' }, data: png })).ok(),
  ).toBe(true);
  const set = await ctx.put(`${API}${path}`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: { key },
  });
  expect(set.ok()).toBe(true);
  const body = (await set.json()) as { bannerUrl: string | null };
  return body.bannerUrl ?? '';
}

test("a profile's banner: removed from its user page and it disappears in the app without reloading", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const ana = await registered('Ana');
  const context = await apiRequest.newContext();
  const luis = await createUser(context, 'Luis');
  await makeFriends({ context, user: luis }, { context, user: ana });
  const dm = await openDm(context, luis, [ana.id]);

  const luisPage = await (await browser.newContext()).newPage();
  const url = await uploadImage(
    ana,
    '/api/v1/users/@me/banner',
    await landscape(luisPage, 1500, 600),
  );

  await test.step("Luis has Ana's profile open, with her banner", async () => {
    await signIn(luisPage, luis);
    await luisPage.goto(`/messages/${dm.channelId}`);
    await luisPage.getByRole('button', { name: 'Ver el perfil de Ana' }).click();
    await expect(
      luisPage.getByRole('dialog', { name: 'Ana' }).locator('[data-banner] img'),
    ).toHaveAttribute('src', url);
  });

  const mod = await createStaffMember(await apiRequest.newContext(), 'moderator', true);
  const panel = await (await browser.newContext()).newPage();
  await openAdminPanel(panel, mod);

  await test.step('the moderator sees it on the user page and removes it with its reason', async () => {
    await panel.goto(`${ADMIN_PANEL}/users/${ana.id}`);
    await expect(panel.locator('img[data-banner]')).toHaveAttribute('src', url);
    await panel.getByRole('button', { name: 'Quitar del perfil…' }).click();
    await panel.getByRole('menuitem', { name: 'El banner' }).click();

    const dialog = panel.getByRole('dialog', { name: 'Quitar el banner de Ana' });
    await expect(dialog.getByRole('img')).toHaveAttribute('src', url);
    await expect(dialog.getByText('En su lugar, la franja de su color.')).toBeVisible();
    // Without a reason from the catalog and the internal note it can't be done.
    await expect(dialog.locator('[data-decide]')).toBeDisabled();
    await expect(dialog.locator('[data-decide]')).toHaveText('Quitar el banner');
    await fillDecision(dialog, {
      reason: 'Incitar al odio',
      internalNote: 'Símbolos de odio en el banner.',
    });
    // The notice Ana will get, composed by the API before deciding, in her language (English:
    // she never chose another one).
    await expect(dialog.locator('[data-decision-notice]')).toContainText(
      'We’ve removed your banner',
    );
    await confirmDecision(dialog);
    await expect(panel.locator('img[data-banner]')).toHaveCount(0);
  });

  await test.step('Luis sees it disappear without reloading: the colour strip comes back', async () => {
    await expect(
      luisPage.getByRole('dialog', { name: 'Ana' }).locator('[data-banner]'),
    ).toHaveCount(0);
  });

  await test.step("it stays in the staff log and it's no longer served", async () => {
    expect(
      sql(
        `select reason from staff_audit_logs where action = 'banner_remove' and target_id = ${ana.id} order by id desc limit 1`,
      ),
    ).toBe('Símbolos de odio en el banner.');
    expect((await context.get(url)).status()).toBe(404);
  });
});

test("a server's banner: removed from the report and it disappears above the channels", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const ana = await registered('Ana');
  const ctx = await apiRequest.newContext();
  const created = await ctx.post(`${API}/api/v1/guilds`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { name: 'Plaza' },
  });
  const server = (await created.json()) as {
    id: string;
    channels: { id: string; type: string }[];
  };
  const general = server.channels.find((c) => c.type === 'text')?.id ?? '';

  // The banner is Tier 1's: an admin gifts it from the panel, as for real.
  const adminCtx = await apiRequest.newContext();
  await createStaffMember(adminCtx, 'admin', true);
  const grant = await adminCtx.post(`${API}/api/admin/v1/grants`, {
    headers: ADMIN_ORIGIN,
    data: { guildId: server.id, tier: 1, until: null, reason: 'Prueba de moderar banners' },
  });
  expect(grant.status()).toBe(201);

  const luisPage = await (await browser.newContext()).newPage();
  const png = await landscape(luisPage, 960, 540, ['#bfe3f5', '#8cc7e8', '#4d7fa6']);
  const url = await uploadImage(ana, `/api/v1/guilds/${server.id}/banner`, png);

  // Luis joins the server and reports it.
  const luis = await createUser(ctx, 'Luis');
  const { code } = (await (
    await ctx.post(`${API}/api/v1/channels/${general}/invites`, {
      headers: { ...ORIGIN, cookie: ana.cookie },
      data: {},
    })
  ).json()) as { code: string };
  expect(
    (
      await ctx.post(`${API}/api/v1/invites/${code}`, {
        headers: { ...ORIGIN, cookie: luis.cookie },
        data: {},
      })
    ).ok(),
  ).toBe(true);
  const report = (await (
    await ctx.post(`${API}/api/v1/reports`, {
      headers: { ...ORIGIN, cookie: luis.cookie },
      data: { targetType: 'guild', guildId: server.id, reason: 'harassment' },
    })
  ).json()) as { id: string };

  await test.step('Luis has the server open, with the banner above the channels', async () => {
    await signIn(luisPage, luis);
    await luisPage.goto(`/servers/${server.id}/${general}`);
    await expect(luisPage.locator('[data-server-banner] img')).toHaveAttribute('src', url);
  });

  const mod = await createStaffMember(await apiRequest.newContext(), 'moderator', true);
  const panel = await (await browser.newContext()).newPage();
  await openAdminPanel(panel, mod);

  await test.step('the moderator opens the report and removes it from there', async () => {
    await panel.goto(`${ADMIN_PANEL}/reports/${report.id}`);
    const article = panel.getByRole('article', { name: 'Reporte' });
    // The snapshot from when it was reported shows the banner.
    await expect(article.getByRole('img', { name: 'Su banner' })).toHaveAttribute('src', url);
    await article.getByRole('button', { name: 'Quitar del servidor…' }).click();
    await panel.getByRole('menuitem', { name: 'El banner' }).click();
    const dialog = panel.getByRole('dialog', { name: 'Quitar el banner de Plaza' });
    await fillDecision(dialog, {
      reason: 'Incitar al odio',
      internalNote: 'Banner con símbolos de odio',
    });
    await confirmDecision(dialog);

    // There's nothing left to remove, and the proposed resolution says so.
    await expect(article.getByRole('button', { name: 'Quitar del servidor…' })).toHaveCount(0);
    // Closing proposes what was done: the content was removed (docs/02, the outcome).
    await panel.getByRole('button', { name: 'Cerrar el reporte', exact: true }).click();
    await expect(panel.getByRole('button', { name: 'Actuado', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(
      panel.getByRole('button', { name: 'Contenido quitado', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');
    // The snapshot points to the image, which has been deleted: on going back to the report
    // it's said, instead of showing it broken.
    await panel.reload();
    await expect(article.getByText('El banner ya no está.')).toBeVisible();
  });

  await test.step('Luis sees it disappear without reloading', async () => {
    await expect(luisPage.locator('[data-server-banner]')).toHaveCount(0);
    // The name is still there, in its usual place.
    await expect(luisPage.getByRole('button', { name: 'Plaza', exact: true })).toBeVisible();
  });

  await test.step("it stays in the log, with the report, and it's no longer served", async () => {
    expect(
      sql(
        `select reason || ' · ' || (details->>'report') from staff_audit_logs where action = 'guild_banner_remove' and target_id = ${server.id} order by id desc limit 1`,
      ),
    ).toBe(`Banner con símbolos de odio · ${report.id}`);
    expect((await ctx.get(url)).status()).toBe(404);
  });
});
