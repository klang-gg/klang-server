import { expect, test, type APIRequestContext, type Locator, type Page } from './utils/test.js';
import { API, ORIGIN, WEB, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * Streamer mode (docs/00) and the mute and deafen shortcuts in the browser (docs/05), through
 * the interface and against the real stack. The desktop side (the automatic mode with OBS open
 * and the shortcuts with the window behind) goes in apps/desktop's e2e.
 */

/** Having an email and creating servers requires a registered account (docs/00). */
async function register(
  ctx: APIRequestContext,
  user: TestUser,
): Promise<{ email: string; username: string }> {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const email = `e2e${suffix}@ejemplo.com`;
  const response = await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: {
      username: `e2e${suffix}`,
      displayName: 'Vera',
      email,
      password: 'una-contraseña-larga',
    },
  });
  if (!response.ok()) {
    throw new Error(`Could not register (HTTP ${String(response.status())}).`);
  }
  return { email, username: `e2e${suffix}` };
}

/** What's read over something covered (`::after`), or null if it isn't covered. */
function coveredWith(element: Locator): Promise<string | null> {
  return element.evaluate((node) => {
    const over = getComputedStyle(node, '::after').content;
    if (over === 'none' || over === 'normal' || over === '') return null;
    return over.replace(/^"|"$/g, '');
  });
}

/** Whether the text is visible: covered, it goes transparent. */
function textVisible(element: Locator): Promise<boolean> {
  return element.evaluate((node) => getComputedStyle(node).color !== 'rgba(0, 0, 0, 0)');
}

function openSettingsAt(page: Page, section: string): Promise<Locator> {
  return (async () => {
    await page.getByRole('button', { name: 'Ajustes' }).click();
    const settings = page.getByRole('dialog', { name: 'Ajustes' });
    await settings.getByRole('tab', { name: section }).click();
    return settings;
  })();
}

test('streamer mode: covers the email and the invites, and is left with one click', async ({
  page,
  playwright,
}) => {
  test.setTimeout(90_000);
  const context = await playwright.request.newContext();
  const me = await createUser(context, 'Vera');
  const { email, username } = await register(context, me);
  const server = (await (
    await context.post(`${API}/api/v1/guilds`, {
      headers: { ...ORIGIN, cookie: me.cookie },
      data: { name: 'El plató' },
    })
  ).json()) as { id: string; channels: { id: string; type: string }[] };
  const general = server.channels.find((c) => c.type === 'text')?.id ?? '';
  const { code } = (await (
    await context.post(`${API}/api/v1/channels/${general}/invites`, {
      headers: { ...ORIGIN, cookie: me.cookie },
      data: {},
    })
  ).json()) as { code: string };

  const origin = new URL(WEB).origin;
  const written = await context.post(`${API}/api/v1/channels/${general}/messages`, {
    headers: { ...ORIGIN, cookie: me.cookie },
    data: { content: `pasaos por aquí ${origin}/invite/${code}` },
  });
  expect(written.ok(), await written.text()).toBe(true);
  await signIn(page, me);
  await page.goto(`/servers/${server.id}/${general}`);
  const link = page.locator(`a[href="${origin}/invite/${code}"]`);
  await expect(link).toBeVisible();

  const banner = page.locator('[data-streamer-banner]');
  await test.step('off, nothing covered and no banner', async () => {
    await expect(banner).toHaveCount(0);
    expect(await coveredWith(link)).toBeNull();
  });

  await test.step('it is turned on from your card, and the banner shows up', async () => {
    await page.getByRole('button', { name: 'Tu estado y tu perfil' }).click();
    await page.getByRole('menuitem', { name: 'Activar el modo streamer' }).click();
    await expect(banner).toContainText('Modo streamer');
  });

  await test.step("the message's invite, covered", async () => {
    expect(await coveredWith(link)).toBe('Invitación oculta');
    expect(await textVisible(link)).toBe(false);
  });

  await test.step('the email and the username in Settings › Account, covered', async () => {
    const settings = await openSettingsAt(page, 'Cuenta');
    const emailText = settings.getByText(email);
    await expect(emailText).toBeAttached();
    expect(await coveredWith(emailText)).toBe('Oculto');
    expect(await textVisible(emailText)).toBe(false);
    expect(await coveredWith(settings.getByText(`@${username}`))).toBe('Oculto');
    await page.keyboard.press('Escape');
  });

  await test.step("the invite dialog's link, covered and copied all the same", async () => {
    await page
      .getByRole('button', { name: /El plató/ })
      .first()
      .click();
    await page.getByRole('menuitem', { name: 'Invitar gente' }).click();
    const field = page.getByLabel('Enlace de invitación');
    await expect(field).toHaveValue(/\/invite\/\w{8}$/);
    expect(await coveredWith(field.locator('xpath=..'))).toBe('Invitación oculta');
    expect(await textVisible(field)).toBe(false);
    await page.keyboard.press('Escape');
  });

  await test.step("it stays after reloading: it's this device's", async () => {
    await page.reload();
    await expect(banner).toBeVisible();
  });

  await test.step('"Turn off" on the banner turns it all off', async () => {
    await banner.getByRole('button', { name: 'Desactivar' }).click();
    await expect(banner).toHaveCount(0);
    await expect(link).toBeVisible();
    expect(await coveredWith(link)).toBeNull();
    expect(await textVisible(link)).toBe(true);
  });

  await test.step('in Settings › Streamer mode, turn it on and drop the invites part', async () => {
    const settings = await openSettingsAt(page, 'Modo streamer');
    // In the browser the automatic one doesn't exist: it's said.
    await expect(settings.getByText(/es cosa de la app de escritorio/)).toBeVisible();
    await settings.getByRole('switch', { name: 'Modo streamer' }).click();
    await expect(banner).toBeVisible();
    await settings.getByRole('switch', { name: 'Ocultar los enlaces de invitación' }).click();
    await page.keyboard.press('Escape');
    expect(await coveredWith(link)).toBeNull();
    await banner.getByRole('button', { name: 'Desactivar' }).click();
    await expect(banner).toHaveCount(0);
  });
});

test('voice shortcuts in the browser: with the tab in front, without clashing and without getting in the way of typing', async ({
  page,
  playwright,
}) => {
  test.setTimeout(60_000);
  const context = await playwright.request.newContext();
  const me = await createUser(context, 'Iker');
  await context.patch(`${API}/api/v1/users/@me/settings`, {
    headers: { ...ORIGIN, cookie: me.cookie },
    data: { pttEnabled: true, pttKeybind: 'KeyV' },
  });
  await signIn(page, me);
  await page.goto('/messages');
  const microphone = page.getByRole('button', { name: /^(Silenciar|Activar) el micrófono$/ });
  const sound = page.getByRole('button', { name: /^(Ensordecer|Volver a oír)$/ });
  await expect(microphone).toHaveAttribute('aria-pressed', 'false');

  const settings = await openSettingsAt(page, 'Voz');
  const mute = settings.locator('[data-shortcut="mute"]');
  const deafen = settings.locator('[data-shortcut="deafen"]');

  await test.step('a combination with modifiers is picked', async () => {
    await expect(mute.getByRole('button', { name: /Sin atajo/ })).toBeVisible();
    await mute.getByRole('button', { name: /Sin atajo/ }).click();
    await expect(mute.getByRole('button', { name: /Pulsa una combinación/ })).toBeVisible();
    // A lone modifier isn't the shortcut yet.
    await page.keyboard.down('Control');
    await page.keyboard.down('Shift');
    await expect(mute.getByRole('button', { name: /Pulsa una combinación/ })).toBeVisible();
    await page.keyboard.press('KeyK');
    await page.keyboard.up('Shift');
    await page.keyboard.up('Control');
    await expect(mute.getByRole('button', { name: /Ctrl \+ Mayús \+ K/ })).toBeVisible();
  });

  await test.step("what clashes isn't saved: with the other shortcut and with the push-to-talk key", async () => {
    await deafen.getByRole('button', { name: /Sin atajo/ }).click();
    await page.keyboard.press('Control+Shift+KeyK');
    await expect(deafen.getByRole('alert')).toHaveText(
      'Choca con el atajo de silenciar. Elige otro.',
    );
    await expect(deafen.getByRole('button', { name: /Sin atajo/ })).toBeVisible();
    await deafen.getByRole('button', { name: /Sin atajo/ }).click();
    await page.keyboard.press('Control+KeyV');
    await expect(deafen.getByRole('alert')).toHaveText(
      'Choca con la tecla de pulsar para hablar. Elige otro.',
    );
    await deafen.getByRole('button', { name: /Sin atajo/ }).click();
    await page.keyboard.press('KeyJ');
    await expect(
      deafen.getByRole('button', { name: /^Ensordecer o volver a oír: J$/ }),
    ).toBeVisible();
    await expect(deafen.getByRole('alert')).toHaveCount(0);
    await page.keyboard.press('Escape');
  });

  await test.step('with the tab in front, they mute and deafen', async () => {
    await page.keyboard.press('Control+Shift+KeyK');
    await expect(microphone).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Control+Shift+KeyK');
    await expect(microphone).toHaveAttribute('aria-pressed', 'false');
    await page.keyboard.press('KeyJ');
    await expect(sound).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('KeyJ');
    await expect(sound).toHaveAttribute('aria-pressed', 'false');
  });

  await test.step('while typing, a letter is a letter; Ctrl + Shift + K still works', async () => {
    // The Settings search box, which is a text field like any other.
    const settingsAgain = await openSettingsAt(page, 'Voz');
    const field = settingsAgain.getByRole('combobox', { name: 'Buscar en los ajustes' });
    await field.click();
    await page.keyboard.type('juanjo');
    await expect(field).toHaveValue('juanjo');
    await page.keyboard.press('Control+Shift+KeyK');
    // With Settings closed your card's buttons are visible (under the dialog they don't count).
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(sound).toHaveAttribute('aria-pressed', 'false');
    await expect(microphone).toHaveAttribute('aria-pressed', 'true');
  });

  await test.step('they stay on this device and are removed with the bin', async () => {
    await page.reload();
    const other = await openSettingsAt(page, 'Voz');
    const row = other.locator('[data-shortcut="mute"]');
    await expect(row.getByRole('button', { name: /Ctrl \+ Mayús \+ K/ })).toBeVisible();
    await row.getByRole('button', { name: 'Quitar el atajo de silenciar' }).click();
    await expect(row.getByRole('button', { name: /Sin atajo/ })).toBeVisible();
  });
});
