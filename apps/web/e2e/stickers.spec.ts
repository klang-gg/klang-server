import { expect, request as apiRequest, test, type Page } from './utils/test.js';
import { API, ORIGIN, openDm, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * Server stickers end to end (docs/02, server stickers): they're uploaded in Server
 * settings › Stickers (an image over 320 px is shrunk on its own), sent from their picker in
 * the composer, shown large and with their alt text, they work in a DM with someone who isn't
 * in the server, who also sees them, and on deleting one the "Sticker deleted" placeholder
 * remains.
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

/** A 480 px cat as a PNG with a transparent background, painted in the browser. */
async function cat(page: Page): Promise<Buffer> {
  const dataUrl = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 480;
    canvas.height = 480;
    const g = canvas.getContext('2d');
    if (!g) throw new Error('No 2D canvas.');
    g.fillStyle = '#f29b38';
    // The ears and the head.
    g.beginPath();
    g.moveTo(110, 200);
    g.lineTo(150, 70);
    g.lineTo(220, 150);
    g.lineTo(260, 150);
    g.lineTo(330, 70);
    g.lineTo(370, 200);
    g.fill();
    g.beginPath();
    g.arc(240, 270, 150, 0, Math.PI * 2);
    g.fill();
    // The eyes and the smile.
    g.fillStyle = '#2b1a0a';
    g.beginPath();
    g.arc(185, 250, 18, 0, Math.PI * 2);
    g.arc(295, 250, 18, 0, Math.PI * 2);
    g.fill();
    g.lineWidth = 12;
    g.strokeStyle = '#2b1a0a';
    g.beginPath();
    g.arc(240, 300, 55, 0.15 * Math.PI, 0.85 * Math.PI);
    g.stroke();
    return canvas.toDataURL('image/png');
  });
  return Buffer.from(dataUrl.split(',')[1] ?? '', 'base64');
}

test('create a sticker in settings, send it from the picker and another person sees it', async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  const ana = await registered('Ana');
  const ctx = await apiRequest.newContext();
  const eva = await createUser(ctx, 'Eva');

  const created = await ctx.post(`${API}/api/v1/guilds`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { name: 'Gatera' },
  });
  const server = (await created.json()) as {
    id: string;
    channels: { id: string; type: string }[];
  };
  const general = server.channels.find((c) => c.type === 'text')?.id ?? '';

  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${general}`);

  await test.step('Ana creates a sticker in Server settings › Stickers', async () => {
    await page.getByRole('button', { name: 'Gatera', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Ajustes del servidor' }).click();
    const settings = page.getByRole('dialog');
    await settings.getByRole('tab', { name: 'Stickers' }).click();
    await expect(
      settings.getByText('Este servidor aún no tiene stickers. Sube el primero.'),
    ).toBeVisible();
    await expect(settings.locator('[data-sticker-count]')).toHaveText('0 / 5');

    await settings.locator('input[name="server-sticker"]').setInputFiles({
      name: 'gato-contento.png',
      mimeType: 'image/png',
      buffer: await cat(page),
    });

    // The new one's card: the name comes from the file, and the 480 px image has been shrunk.
    const fresh = settings.locator('[data-new-sticker]');
    await expect(fresh).toBeVisible();
    await expect(fresh.getByLabel('Nombre', { exact: true })).toHaveValue('gato contento');
    await expect(fresh.getByText('Se ha reducido a 320 × 320 para que quepa.')).toBeVisible();

    // Without an emoji it isn't uploaded.
    await fresh.getByRole('button', { name: 'Subir el sticker' }).click();
    await expect(fresh.getByText('Elige un emoji para el sticker.')).toBeVisible();

    await fresh.getByLabel('Nombre', { exact: true }).fill('Gato contento');
    await fresh.getByRole('button', { name: 'Elegir el emoji relacionado' }).click();
    const search = page.getByLabel('Busca un emoji');
    await expect(search).toBeFocused();
    // Only the standard ones: no server tabs.
    await expect(page.getByRole('tablist', { name: 'Emojis por servidor' })).toHaveCount(0);
    await search.fill('gato');
    await page.getByRole('gridcell', { name: /gato/i }).first().click();
    await fresh.getByLabel('Descripción').fill('Un gato naranja que sonríe');
    await fresh.getByRole('button', { name: 'Subir el sticker' }).click();

    const row = settings.locator('[data-sticker-row="Gato contento"]');
    await expect(row).toBeVisible();
    await expect(row.locator('img[data-sticker]')).toHaveJSProperty('complete', true);
    expect(
      await row.locator('img[data-sticker]').evaluate((img: HTMLImageElement) => img.naturalWidth),
    ).toBe(320);
    await expect(settings.locator('[data-sticker-count]')).toHaveText('1 / 5');
    await expect(row.getByLabel('Descripción de Gato contento')).toHaveValue(
      'Un gato naranja que sonríe',
    );

    await page.keyboard.press('Escape');
  });

  await test.step('she sends it from the picker, and it shows large with its alt text', async () => {
    await page.getByRole('button', { name: 'Stickers', exact: true }).click();
    const search = page.getByLabel('Busca un sticker');
    await expect(search).toBeFocused();
    // It's searched by name (without accents or capitals).
    await search.fill('contento');
    await page.getByRole('tab', { name: 'Gatera' }).click();
    await page.getByRole('button', { name: 'Enviar Gato contento' }).click();

    const image = page.locator('[data-message-sticker="Gato contento"] img').last();
    await expect(image).toBeVisible();
    await expect(image).toHaveAttribute('alt', 'Un gato naranja que sonríe');
    await expect(image).toHaveJSProperty('complete', true);
    const box = await image.boundingBox();
    expect(box?.width).toBe(160);
  });

  await test.step("in a DM with Eva, who isn't in the server, and she sees it", async () => {
    const dm = await openDm(ctx, ana, [eva.id]);
    await page.goto(`/messages/${dm.channelId}`);
    await expect(page.getByRole('link', { name: 'Gatera' })).toBeVisible();
    // What's typed stays in the composer, as when sending a GIF.
    const field = page.getByLabel('Escribe un mensaje');
    await field.fill('esto se queda');
    await page.getByRole('button', { name: 'Stickers', exact: true }).click();
    await page.getByRole('button', { name: 'Enviar Gato contento' }).click();
    await expect(page.locator('[data-message-sticker="Gato contento"] img')).toBeVisible();
    await expect(field).toHaveValue('esto se queda');

    const evaPage = await (await browser.newContext()).newPage();
    await signIn(evaPage, eva);
    await evaPage.goto(`/messages/${dm.channelId}`);
    const hers = evaPage.locator('[data-message-sticker="Gato contento"] img');
    await expect(hers).toBeVisible();
    await expect(hers).toHaveJSProperty('complete', true);
    // Eva isn't in any server with stickers: her picker tells her so.
    await evaPage.getByRole('button', { name: 'Stickers', exact: true }).click();
    await expect(evaPage.getByText('Tus servidores aún no tienen stickers')).toBeVisible();
    await evaPage.keyboard.press('Escape');

    await test.step('Ana deletes it and Eva sees the placeholder', async () => {
      await page.goto(`/servers/${server.id}/${general}`);
      await page.getByRole('button', { name: 'Gatera', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Ajustes del servidor' }).click();
      const settings = page.getByRole('dialog');
      await settings.getByRole('tab', { name: 'Stickers' }).click();
      await settings.getByRole('button', { name: 'Borrar Gato contento' }).click();
      await page.getByRole('button', { name: 'Borrar el sticker' }).click();
      await expect(settings.locator('[data-sticker-count]')).toHaveText('0 / 5');

      await evaPage.reload();
      await expect(evaPage.locator('[data-sticker-deleted]')).toBeVisible();
      await expect(evaPage.locator('[data-sticker-deleted]')).toContainText('Sticker borrado');
    });
  });
});
