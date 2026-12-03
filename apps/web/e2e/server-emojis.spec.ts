import { expect, request as apiRequest, test, type Page } from './utils/test.js';
import { API, ORIGIN, openDm, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * Server emojis end to end (docs/02, server emojis): they're uploaded in Server
 * settings › Emojis, used in a message with autocomplete and with the picker, shown as an
 * image (large if the message only has emojis), and they work in a DM with someone who isn't
 * in the server, who also sees them.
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

/** A 96 px yellow face as a PNG, painted in the browser: what people upload. */
async function face(page: Page): Promise<Buffer> {
  const dataUrl = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 96;
    canvas.height = 96;
    const g = canvas.getContext('2d');
    if (!g) throw new Error('No 2D canvas.');
    g.fillStyle = '#f5c542';
    g.beginPath();
    g.arc(48, 48, 44, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = '#3a2a10';
    g.beginPath();
    g.arc(33, 40, 6, 0, Math.PI * 2);
    g.arc(63, 40, 6, 0, Math.PI * 2);
    g.fill();
    g.lineWidth = 6;
    g.strokeStyle = '#3a2a10';
    g.beginPath();
    g.arc(48, 52, 22, 0.15 * Math.PI, 0.85 * Math.PI);
    g.stroke();
    return canvas.toDataURL('image/png');
  });
  return Buffer.from(dataUrl.split(',')[1] ?? '', 'base64');
}

test('upload an emoji in settings, use it in the server and in a DM, and see it as an image', async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  const ana = await registered('Ana');
  const ctx = await apiRequest.newContext();
  const eva = await createUser(ctx, 'Eva');

  const created = await ctx.post(`${API}/api/v1/guilds`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { name: 'Fiesta' },
  });
  const server = (await created.json()) as {
    id: string;
    channels: { id: string; type: string }[];
  };
  const general = server.channels.find((c) => c.type === 'text')?.id ?? '';

  await signIn(page, ana);
  await page.goto(`/servers/${server.id}/${general}`);

  await test.step('Ana uploads an emoji in Server settings › Emojis', async () => {
    await page.getByRole('button', { name: 'Fiesta', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Ajustes del servidor' }).click();
    const settings = page.getByRole('dialog');
    await settings.getByRole('tab', { name: 'Emojis' }).click();
    await expect(
      settings.getByText('Este servidor aún no tiene emojis. Sube el primero.'),
    ).toBeVisible();
    await expect(settings.locator('[data-emoji-count]')).toHaveText('0 / 25');

    await settings.locator('input[name="server-emojis"]').setInputFiles({
      name: 'gato feliz.png',
      mimeType: 'image/png',
      buffer: await face(page),
    });

    // The name comes from the file; the row, with its image, and the counter goes up.
    const row = settings.locator('[data-emoji-row="gato_feliz"]');
    await expect(row).toBeVisible();
    await expect(row.locator('img[data-custom-emoji]')).toHaveJSProperty('complete', true);
    await expect(settings.locator('[data-emoji-count]')).toHaveText('1 / 25');

    // The name is changed in place.
    const name = row.getByRole('textbox');
    await name.fill('gatito');
    await name.press('Enter');
    await expect(settings.locator('[data-emoji-row="gatito"]')).toBeVisible();

    await page.keyboard.press('Escape');
  });

  await test.step('she uses it with autocomplete: :gat and it suggests it', async () => {
    const field = page.getByLabel('Escribe un mensaje');
    await field.fill('hola :gat');
    await expect(page.getByRole('option', { name: /:gatito:/ })).toBeVisible();
    await field.press('Enter');
    await expect(field).toHaveValue('hola :gatito: ');
    await field.press('Enter');

    const message = page.getByRole('article').filter({ hasText: 'hola' }).last();
    const image = message.locator('img[data-custom-emoji]');
    await expect(image).toBeVisible();
    await expect(image).toHaveAttribute('alt', ':gatito:');
    await expect(image).toHaveJSProperty('complete', true);
    expect(await image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(96);

    // And as a reaction, from the message bar's picker.
    await message.hover();
    await page.getByRole('button', { name: 'Reaccionar con otro emoji' }).click();
    await page.getByRole('tab', { name: 'Fiesta' }).click();
    await page.getByRole('button', { name: ':gatito:', exact: true }).click();
    const reaction = message.getByRole('button', { name: /:gatito:/ });
    await expect(reaction).toHaveAttribute('aria-pressed', 'true');
    await expect(reaction.locator('img[data-custom-emoji]')).toBeVisible();
    await page.keyboard.press('Escape');
  });

  await test.step('and with the picker, in a message with only the emoji: large', async () => {
    await page.getByRole('button', { name: 'Emojis', exact: true }).click();
    await page.getByRole('tab', { name: 'Fiesta' }).click();
    await page.getByRole('button', { name: ':gatito:', exact: true }).click();
    const field = page.getByLabel('Escribe un mensaje');
    await expect(field).toHaveValue(':gatito:');
    await field.press('Enter');

    const large = page.locator('[data-jumbo-emojis] img[data-custom-emoji]').last();
    await expect(large).toBeVisible();
    const box = await large.boundingBox();
    expect(box?.width).toBe(48);
  });

  await test.step("in a DM with Eva, who isn't in the server, and she sees it", async () => {
    const dm = await openDm(ctx, ana, [eva.id]);
    await page.goto(`/messages/${dm.channelId}`);
    const field = page.getByLabel('Escribe un mensaje');
    // Typed by hand works too: :name: from one of your servers is converted on sending.
    // First, your servers must have arrived (the READY: the rail shows them); then the
    // suggestion shows up, and typing carries on without picking it.
    await expect(page.getByRole('link', { name: 'Fiesta' })).toBeVisible();
    await field.fill('para ti :gati');
    await expect(page.getByRole('option', { name: /:gatito:/ })).toBeVisible();
    await field.pressSequentially('to:');
    await expect(page.getByRole('option', { name: /:gatito:/ })).toHaveCount(0);
    await field.press('Enter');
    await expect(
      page
        .getByRole('article')
        .filter({ hasText: 'para ti' })
        .last()
        .locator('img[data-custom-emoji]'),
    ).toBeVisible();

    const evaPage = await (await browser.newContext()).newPage();
    await signIn(evaPage, eva);
    await evaPage.goto(`/messages/${dm.channelId}`);
    const theirs = evaPage
      .getByRole('article')
      .filter({ hasText: 'para ti' })
      .last()
      .locator('img[data-custom-emoji]');
    await expect(theirs).toBeVisible();
    await expect(theirs).toHaveJSProperty('complete', true);

    // Eva isn't in the server: that same emoji, written by her, stays as text.
    const evaField = evaPage.getByLabel('Escribe un mensaje');
    const id = await theirs.getAttribute('data-custom-emoji');
    await evaField.fill(`yo no puedo <:gatito:${id ?? ''}>`);
    await evaField.press('Enter');
    const hersAsText = evaPage.getByRole('article').filter({ hasText: 'yo no puedo' }).last();
    await expect(hersAsText).toContainText('yo no puedo :gatito:');
    await expect(hersAsText.locator('img[data-custom-emoji]')).toHaveCount(0);
  });
});
