import { GIF, landscape } from './utils/images.js';
import { endGift, giftPlan, giftTier } from './utils/plans.js';
import { expect, request as apiRequest, test, type Page } from './utils/test.js';
import {
  API,
  ORIGIN,
  openDm,
  openOwnProfile,
  createUser,
  makeFriends,
  signIn,
  type TestUser,
} from './utils/users.js';

/**
 * Banners end to end (docs/06): the profile one, which anyone registered can set, and
 * animated only with Plus or Pro; and the server one, which is from Tier 1 up, shows right
 * away for everyone and, if the server drops a tier, stops showing without being deleted.
 *
 * The plans arrive through the gateway as a purchase's would: an admin gifts them
 * (`utils/plans.ts`).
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

/** What a box measures on screen, as width / height. */
async function aspectRatio(page: Page, selector: string): Promise<number> {
  const box = await page.locator(selector).first().boundingBox();
  if (!box) throw new Error(`${selector} is not on screen.`);
  return box.width / box.height;
}

test('profile banner: it is set, others see it, animated only with Plus, and it is removed', async ({
  page,
  browser,
}) => {
  test.setTimeout(90_000);
  const ana = await registered('Ana');
  const context = await apiRequest.newContext();
  const luis = await createUser(context, 'Luis');
  await makeFriends({ context, user: luis }, { context, user: ana });
  const dm = await openDm(context, luis, [ana.id]);

  await signIn(page, ana);
  await page.goto('/messages');
  await openOwnProfile(page);
  const profile = page.getByRole('dialog', { name: 'Ajustes' });

  // Without a banner, the strip in her colour: no image.
  await expect(profile.locator('[data-banner]')).toHaveCount(0);
  await profile.locator('#banner').setInputFiles({
    name: 'montes.png',
    mimeType: 'image/png',
    buffer: await landscape(page, 1500, 600),
  });

  // The preview shows it in 5:2, instead of the strip.
  const inPreview = profile.locator('[data-banner] img');
  await expect(inPreview).toHaveAttribute('src', /\/banners\/\d+\/\d+\.png$/);
  await expect(inPreview).toHaveCSS('opacity', '1');
  expect(await aspectRatio(page, '[role="dialog"] [data-banner]')).toBeCloseTo(2.5, 1);
  await expect(profile.getByText('Cambiar el banner')).toBeVisible();

  // A GIF without Plus: the API says so, and the interface tells it as is.
  await profile.locator('#banner').setInputFiles({
    name: 'animado.gif',
    mimeType: 'image/gif',
    buffer: GIF,
  });
  await expect(profile.getByRole('alert')).toHaveText('Los banners animados son de Plus y Pro.');
  await expect(inPreview).toHaveAttribute('src', /\.png$/);

  // Luis sees it on her profile, with the same banner.
  const luisPage = await (await browser.newContext()).newPage();
  await signIn(luisPage, luis);
  await luisPage.goto(`/messages/${dm.channelId}`);
  await luisPage.getByRole('button', { name: 'Ver el perfil de Ana' }).click();
  const herProfile = luisPage.getByRole('dialog', { name: 'Ana' });
  await expect(herProfile.locator('[data-banner] img')).toHaveAttribute('src', /\/banners\//);
  expect(await aspectRatio(luisPage, '[role="dialog"] [data-banner]')).toBeCloseTo(2.5, 1);

  // With Plus, animated is allowed.
  await giftPlan(ana.id, 'plus');
  // One line with the formats of the avatar and the banner (docs/08, Settings › Profile).
  await expect(profile.getByText(/^PNG, JPEG, WebP o GIF animado\./)).toBeVisible();
  await profile.locator('#banner').setInputFiles({
    name: 'animado.gif',
    mimeType: 'image/gif',
    buffer: GIF,
  });
  await expect(inPreview).toHaveAttribute('src', /\.gif$/);
  await expect(profile.getByRole('alert')).toHaveCount(0);

  // Removing it brings back the colour strip.
  await profile.getByRole('button', { name: 'Quitar' }).click();
  await expect(profile.locator('[data-banner]')).toHaveCount(0);
  await expect(profile.getByText('Poner un banner')).toBeVisible();
});

test("an anonymous account has no banner: it's told it will have one when it registers", async ({
  page,
}) => {
  const anonymous = await createUser(await apiRequest.newContext(), 'Eva');
  await signIn(page, anonymous);
  await page.goto('/messages');
  await openOwnProfile(page);
  const profile = page.getByRole('dialog', { name: 'Ajustes' });
  await expect(profile.getByText(/Con la cuenta registrada puedes poner una imagen/)).toBeVisible();
  await expect(profile.locator('#banner')).toHaveCount(0);
});

test('server banner: with Tier 1, above the channels for everyone; without a tier, it is kept and not shown', async ({
  page,
  browser,
}) => {
  test.setTimeout(90_000);
  const ana = await registered('Ana');
  const ctx = await apiRequest.newContext();
  const created = await ctx.post(`${API}/api/v1/guilds`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { name: 'Taller' },
  });
  const server = (await created.json()) as {
    id: string;
    channels: { id: string; type: string }[];
  };
  const general = server.channels.find((c) => c.type === 'text')?.id ?? '';
  const invite = (await (
    await ctx.post(`${API}/api/v1/channels/${general}/invites`, {
      headers: { ...ORIGIN, cookie: ana.cookie },
      data: {},
    })
  ).json()) as { code: string };
  const luis = await createUser(ctx, 'Luis');
  expect(
    (
      await ctx.post(`${API}/api/v1/invites/${invite.code}`, {
        headers: { ...ORIGIN, cookie: luis.cookie },
        data: {},
      })
    ).ok(),
  ).toBe(true);

  // Luis watches the server from home: whatever happens he must see it without reloading.
  const luisPage = await (await browser.newContext()).newPage();
  await signIn(luisPage, luis);
  await luisPage.goto(`/servers/${server.id}/${general}`);
  await expect(luisPage.getByRole('navigation', { name: 'Canales de Taller' })).toBeVisible();

  // Without a tier, Settings › Overview doesn't offer uploading it: it says what's needed.
  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${general}`);
  await page.getByRole('button', { name: 'Taller', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Ajustes del servidor' }).click();
  const settings = page.getByRole('dialog');
  await expect(settings.getByText(/Es de los servidores con Tier 1 o más\./)).toBeVisible();
  await expect(settings.getByRole('button', { name: 'Poner un banner' })).toHaveCount(0);

  // Tier 1 arrives through the gateway, and now it's possible, without closing the settings.
  const tier1 = await giftTier(server.id, 1);
  await expect(settings.getByRole('button', { name: 'Poner un banner' })).toBeVisible();
  await settings.locator('input[name="server-banner"]').setInputFiles({
    name: 'plaza.png',
    mimeType: 'image/png',
    buffer: await landscape(page, 960, 540, ['#bfe3f5', '#8cc7e8', '#4d7fa6']),
  });
  await expect(settings.locator('[data-banner-preview] img')).toHaveAttribute(
    'src',
    /\/banners-de-servidor\/\d+\/\d+\.png$/,
  );
  await page.keyboard.press('Escape');

  // Above the channels, in 16:9, for her and for Luis (who hasn't reloaded).
  for (const p of [page, luisPage]) {
    const banner = p.locator('[data-server-banner] img');
    await expect(banner).toHaveAttribute('src', /\/banners-de-servidor\//);
    await expect(banner).toHaveCSS('opacity', '1');
    expect(await aspectRatio(p, '[data-server-banner]')).toBeCloseTo(16 / 9, 1);
    // The name and its dropdown are still there, on top of the image.
    await expect(p.getByRole('button', { name: 'Taller', exact: true })).toBeVisible();
  }

  // It drops a tier: it stops showing for everyone, but it's still saved.
  await endGift(tier1);
  await expect(luisPage.locator('[data-server-banner]')).toHaveCount(0);
  await expect(page.locator('[data-server-banner]')).toHaveCount(0);
  const view = (await (
    await ctx.get(`${API}/api/v1/guilds/${server.id}`, { headers: { cookie: ana.cookie } })
  ).json()) as { bannerUrl: string | null; tier: number };
  expect(view.tier).toBe(0);
  expect(view.bannerUrl).toMatch(/\/banners-de-servidor\//);

  // And the settings say it's saved.
  await page.getByRole('button', { name: 'Taller', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Ajustes del servidor' }).click();
  await expect(page.getByRole('dialog').getByText(/El banner sigue guardado/)).toBeVisible();
});
