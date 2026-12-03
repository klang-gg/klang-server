import { expect, request as apiRequest, test, type Page } from './utils/test.js';
import { API, createUser, signIn } from './utils/users.js';

/**
 * Settings (October 2026): your profile is one more section, and
 * "Edit profile" on your card leads to it; the bio is written over several lines; and a
 * search box above the menu takes you to what you're looking for even if you don't know
 * which section it's in.
 */
test('the Settings search leads to the section by what it contains, and with the keyboard', async ({
  page,
}) => {
  const ana = await createUser(await apiRequest.newContext(), 'Ana');
  await signIn(page, ana);
  await page.goto('/messages');
  await page.getByRole('button', { name: 'Ajustes' }).click();
  const settings = page.getByRole('dialog', { name: 'Ajustes' });
  const search = settings.getByRole('combobox', { name: 'Buscar en los ajustes' });

  await test.step('Ctrl+F inside Settings focuses the search box', async () => {
    await page.keyboard.press('Control+f');
    await expect(search).toBeFocused();
  });

  await test.step('`contraseña` leads to Security, and highlights the setting', async () => {
    await search.fill('contraseña');
    await expect(settings.getByRole('option', { name: /Contraseña/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await page.keyboard.press('Enter');
    await expect(settings.getByRole('tab', { name: 'Seguridad', selected: true })).toBeVisible();
    await expect(settings.locator('[data-setting="password"]')).toHaveClass(/setting-match/);
    // Focus moves to the setting, to carry on with the keyboard (unregistered, what's there
    // is registering the account).
    await expect(settings.getByRole('link', { name: 'Registrar esta cuenta' })).toBeFocused();
    // The search is cleared and the menu comes back, with the section marked.
    await expect(search).toHaveValue('');
  });

  await test.step('the arrows choose between several, and Enter goes there', async () => {
    await search.fill('voz');
    await expect(settings.getByRole('option')).toHaveCount(1);
    await search.fill('ruido');
    await expect(settings.getByRole('option', { name: /Supresión de ruido/ })).toBeVisible();
    await search.fill('cuenta');
    const options = settings.getByRole('option');
    await expect(options).toHaveText([/^Cuenta/, /Borrar tu cuenta/]);
    await page.keyboard.press('ArrowDown');
    await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Enter');
    await expect(settings.getByRole('tab', { name: 'Privacidad', selected: true })).toBeVisible();
    await expect(settings.locator('[data-setting="delete-account"]')).toHaveClass(/setting-match/);
  });

  await test.step('with the mouse too, and `teclado` finds noise suppression', async () => {
    // Krisp no longer exists (docs/05): it leads nowhere.
    await search.fill('krisp');
    await expect(settings.getByRole('option')).toHaveCount(0);
    await expect(settings.getByText('Nada con «krisp»')).toBeVisible();
    await search.fill('teclado');
    await settings.getByRole('option', { name: /Supresión de ruido/ }).click();
    await expect(settings.getByRole('tab', { name: 'Voz', selected: true })).toBeVisible();
    await expect(settings.locator('[data-setting="noise"]')).toHaveClass(/setting-match/);
  });

  await test.step('Escape clears the search; with it empty, it closes', async () => {
    await search.fill('tema');
    await page.keyboard.press('Escape');
    await expect(search).toHaveValue('');
    await expect(settings).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(settings).toHaveCount(0);
  });
});

test('"Edit profile" opens Settings › Profile, with the live preview and the bio over several lines', async ({
  page,
}) => {
  const ctx = await apiRequest.newContext();
  const ana = await createUser(ctx, 'Ana');
  await signIn(page, ana);
  await page.goto('/messages');

  await page.getByRole('button', { name: 'Tu estado y tu perfil' }).click();
  await page.getByRole('menuitem', { name: 'Editar tu perfil' }).click();

  const settings = page.getByRole('dialog', { name: 'Ajustes' });
  await expect(settings.getByRole('tab', { name: 'Perfil', selected: true })).toBeVisible();
  await expect(settings.getByRole('heading', { name: 'Perfil', exact: true })).toBeVisible();
  // There's no separate profile dialog any more.
  await expect(page.getByRole('dialog', { name: 'Tu perfil' })).toHaveCount(0);

  await test.step('the preview changes as you type', async () => {
    await settings.getByLabel('Nombre para mostrar').fill('Ana López');
    await expect(settings.getByText('Ana López', { exact: true })).toBeVisible();

    const bio = settings.getByLabel('Biografía');
    await expect(bio).toHaveJSProperty('tagName', 'TEXTAREA');
    const text = 'Hago música por las noches.\nY a veces la termino.';
    await bio.fill(text);
    await expect(settings.getByText(`${String(text.length)} de 190 caracteres`)).toBeAttached();
    await expect(settings.locator('p', { hasText: 'Y a veces la termino.' })).toBeVisible();
    await expect(settings.getByText('Tienes cambios sin guardar.')).toBeVisible();
  });

  await test.step("what's written is still there when coming back from another section", async () => {
    await settings.getByRole('tab', { name: 'Cuenta' }).click();
    await expect(settings.getByRole('heading', { name: 'Cuenta', exact: true })).toBeVisible();
    await settings.getByRole('tab', { name: 'Perfil' }).click();
    await expect(settings.getByLabel('Nombre para mostrar')).toHaveValue('Ana López');
  });

  await test.step('on saving, it is saved with its line breaks', async () => {
    await settings.getByRole('button', { name: 'Guardar cambios' }).click();
    await expect(settings.getByText('Guardado')).toBeVisible();
    await expect(settings.getByText('Tienes cambios sin guardar.')).toHaveCount(0);

    const me = (await (
      await ctx.get(`${API}/api/v1/users/@me`, { headers: { cookie: ana.cookie } })
    ).json()) as { displayName: string; bio: string };
    expect(me.displayName).toBe('Ana López');
    expect(me.bio).toBe('Hago música por las noches.\nY a veces la termino.');
  });

  await test.step('the gear opens Settings on Profile, the first section', async () => {
    await page.keyboard.press('Escape');
    await expect(settings).toHaveCount(0);
    // The card at the bottom already shows the new name.
    await expect(page.getByRole('button', { name: 'Tu estado y tu perfil' })).toContainText(
      'Ana López',
    );
    await page.getByRole('button', { name: 'Ajustes' }).click();
    await expect(settings.getByRole('tab', { name: 'Perfil', selected: true })).toBeVisible();
  });
});

/** How far the heading's top is below the top of the box that scrolls it (≥ 0: not cut). */
async function headingGap(page: Page, name: string): Promise<number> {
  return page
    .getByRole('dialog', { name: 'Ajustes' })
    .getByRole('heading', { name, exact: true })
    .evaluate((heading) => {
      let box = heading.parentElement;
      while (box && getComputedStyle(box).overflowY !== 'auto') box = box.parentElement;
      return heading.getBoundingClientRect().top - (box?.getBoundingClientRect().top ?? 0);
    });
}

test('every section opens at its heading: directly, and after scrolling another one', async ({
  page,
}) => {
  const ana = await createUser(await apiRequest.newContext(), 'Ana');
  await signIn(page, ana);
  const settings = page.getByRole('dialog', { name: 'Ajustes' });

  for (const [path, heading] of [
    ['/settings/appearance', 'Apariencia'],
    ['/settings/voice', 'Voz'],
    ['/settings/subscription', 'Suscripción'],
  ] as const) {
    await page.goto(path);
    await expect(settings.getByRole('heading', { name: heading, exact: true })).toBeVisible();
    expect(await headingGap(page, heading)).toBeGreaterThanOrEqual(0);
  }

  // The content box is shared: scrolled down in Voice, Appearance still starts at the top.
  await page.goto('/settings/voice');
  await settings.getByRole('heading', { name: 'Voz', exact: true }).waitFor();
  await settings
    .getByRole('tabpanel', { name: 'Voz' })
    .evaluate((panel) => panel.parentElement?.scrollTo({ top: 10_000 }));
  expect(await headingGap(page, 'Voz')).toBeLessThan(0);
  await settings.getByRole('tab', { name: 'Apariencia' }).click();
  await expect(settings.getByRole('heading', { name: 'Apariencia', exact: true })).toBeVisible();
  expect(await headingGap(page, 'Apariencia')).toBeGreaterThanOrEqual(0);
});
