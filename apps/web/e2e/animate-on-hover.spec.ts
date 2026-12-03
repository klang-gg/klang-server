import { GIF } from './utils/images.js';
import { giftPlan, giftTier } from './utils/plans.js';
import {
  expect,
  request as apiRequest,
  test,
  type APIRequestContext,
  type Locator,
  type Page,
} from './utils/test.js';
import { API, ORIGIN, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * Animated things only move on hover (docs/08, animated media): in the lists, the rail and the
 * conversation, a GIF avatar or icon shows its first frame (a PNG in a `blob:`, extracted in
 * the client) and the real GIF comes out with the pointer over its row. In the profile it
 * always moves, except with "reduce motion".
 *
 * The GIF is really uploaded: Plus for the avatar and Tier 1 for the icon, gifted by an admin
 * (`utils/plans.ts`), as in banners.spec.ts.
 */

async function registered(ctx: APIRequestContext, name: string): Promise<TestUser> {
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

/** The app's three steps: ask for the signed URL, upload directly and confirm. */
async function uploadGif(ctx: APIRequestContext, cookie: string, path: string): Promise<void> {
  const ask = () =>
    ctx.post(`${API}${path}`, {
      headers: { ...ORIGIN, cookie },
      data: { format: 'gif', size: GIF.length },
    });
  let asked = await ask();
  // No rush: uploading has a limit of 10 per minute.
  for (let attempt = 0; asked.status() === 403 && attempt < 6; attempt++) {
    await new Promise((done) => setTimeout(done, 1000));
    asked = await ask();
  }
  expect(asked.ok(), await asked.text()).toBe(true);
  const { uploadUrl, key } = (await asked.json()) as { uploadUrl: string; key: string };
  const upload = await ctx.put(uploadUrl, {
    headers: { 'content-type': 'image/gif' },
    data: GIF,
  });
  expect(upload.ok()).toBe(true);
  const confirmed = await ctx.put(`${API}${path}`, {
    headers: { ...ORIGIN, cookie },
    data: { key },
  });
  expect(confirmed.ok()).toBe(true);
}

/** Still: the frame is shown (a `blob:`) and the GIF is hidden on top. */
async function still(where: Locator): Promise<void> {
  const frame = where.locator('img[data-still-image]').first();
  const gif = where.locator('img[data-animated-image]').first();
  await expect(frame).toHaveAttribute('src', /^blob:/);
  await expect(frame).toBeVisible();
  await expect(gif).toHaveAttribute('src', /\.gif$/);
  await expect(gif).toBeHidden();
}

async function animated(where: Locator): Promise<void> {
  await expect(where.locator('img[data-animated-image]').first()).toBeVisible();
}

/** The pointer, away from everything that animates: in the middle of the conversation. */
async function movePointerAway(page: Page): Promise<void> {
  const size = page.viewportSize() ?? { width: 1280, height: 720 };
  await page.mouse.move(size.width / 2, 8);
}

test('animated things move on hover in the lists and always in the profile', async ({ page }) => {
  test.setTimeout(90_000);
  const ctx = await apiRequest.newContext();
  const ana = await registered(ctx, 'Ana');
  await giftPlan(ana.id, 'plus');
  await uploadGif(ctx, ana.cookie, '/api/v1/users/@me/avatar');

  const created = await ctx.post(`${API}/api/v1/guilds`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { name: 'Taller' },
  });
  const server = (await created.json()) as {
    id: string;
    channels: { id: string; type: string }[];
  };
  const general = server.channels.find((c) => c.type === 'text')?.id ?? '';
  await giftTier(server.id, 1);
  await uploadGif(ctx, ana.cookie, `/api/v1/guilds/${server.id}/icon`);
  const sent = await ctx.post(`${API}/api/v1/channels/${general}/messages`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { content: 'Hola, taller', nonce: Date.now().toString() },
  });
  expect(sent.ok()).toBe(true);

  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${general}`);
  await movePointerAway(page);

  // The member list: still, and when hovering the row (not just the avatar), the GIF.
  const members = page.locator('aside[aria-label="Miembros del servidor"]');
  const row = members.locator('li', { hasText: 'Ana' });
  await still(row);
  await row.getByText('Ana', { exact: true }).hover();
  await animated(row);
  await movePointerAway(page);
  await expect(row.locator('img[data-animated-image]')).toBeHidden();

  // The server icon in the rail.
  const inRail = page.getByRole('link', { name: 'Taller', exact: true });
  await still(inRail);
  await inRail.hover();
  await animated(inRail);
  await movePointerAway(page);

  // A message's author, as in Discord: when hovering the message.
  const message = page.locator('article', { hasText: 'Hola, taller' });
  await still(message);
  await message.getByText('Hola, taller').hover();
  await animated(message);
  await movePointerAway(page);

  // Your card at the bottom left.
  await still(page.getByRole('button', { name: 'Tu estado y tu perfil' }));

  // In the profile it always moves: the GIF as is, with no frame or hovering.
  await row.getByRole('button').first().click();
  const profile = page.getByRole('dialog', { name: 'Ana' });
  await expect(profile).toBeVisible();
  await movePointerAway(page);
  const inProfile = profile.locator('img[src$=".gif"]').first();
  await expect(inProfile).toBeVisible();
  await expect(inProfile).not.toHaveAttribute('data-animated-image', '');
  await page.keyboard.press('Escape');

  // With "reduce motion", still in the profile too… until hovered.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.reload();
  await movePointerAway(page);
  await page
    .locator('aside[aria-label="Miembros del servidor"] li', { hasText: 'Ana' })
    .getByRole('button')
    .first()
    .click();
  const stillProfile = page.getByRole('dialog', { name: 'Ana' });
  await expect(stillProfile).toBeVisible();
  await movePointerAway(page);
  const face = stillProfile.locator('[data-animate="always"]').first();
  await still(face);
  await face.hover();
  await animated(face);

  // Anywhere on the open profile counts, not only the image (docs/08): its name, say.
  await movePointerAway(page);
  await still(face);
  await stillProfile.getByRole('heading', { name: 'Ana' }).hover();
  await animated(face);
});
