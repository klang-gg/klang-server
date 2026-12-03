import { fileURLToPath } from 'node:url';

import { KLANG_COLORS } from '@klang/shared';

import { sql } from './utils/staff.js';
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
 * Appearance themes (docs/02 and docs/06, themes): set one of ours, create one with Plus,
 * publish it and have another account install it from its link. The appearance is checked
 * where it's applied, in the variables on `<html>`, and not on a ticked button.
 */

/** A CSS variable set on `<html>` (what lib/appearance.ts applies). */
function cssVariable(page: Page, name: string): Promise<string> {
  return page.evaluate((n) => document.documentElement.style.getPropertyValue(n), name);
}

async function openAppearance(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Ajustes' }).click();
  await page
    .getByRole('dialog', { name: 'Ajustes' })
    .getByRole('tab', { name: 'Apariencia' })
    .click();
}

/** Registered (plans aren't for anonymous accounts) and with Plus, as staff grant it. */
async function withPlus(user: TestUser): Promise<void> {
  const ctx = await apiRequest.newContext();
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const claim = await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: {
      email: `temas-${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
      username: `temas${suffix}`,
      displayName: 'Ana',
    },
  });
  expect(claim.ok()).toBe(true);
  // A real snowflake: milliseconds since EPOCH (packages/shared/src/snowflake.ts), not since
  // 1970; otherwise the id ends up above all the others and messes up the panel's lists.
  sql(
    `insert into plan_grants (id, user_id, plan, reason, created_by)
     values (((extract(epoch from clock_timestamp()) * 1000)::bigint - 1735689600000) * 4194304 + (random() * 4194303)::bigint,
             ${user.id}, 'plus', 'e2e temas', ${user.id});`,
  );
}

test('one of ours is applied right away, remembered on coming back and removed with ?theme=default', async ({
  page,
}) => {
  const ana = await createUser(await apiRequest.newContext(), 'Ana');
  await signIn(page, ana);
  await page.goto('/messages');
  await openAppearance(page);
  const settings = page.getByRole('dialog', { name: 'Ajustes' });

  await settings.getByText('Medianoche', { exact: true }).click();
  await expect.poll(() => cssVariable(page, '--surface-ground')).toBe('#080b13');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

  await test.step('on coming back, before the account arrives: appearance.js sets it', async () => {
    const stored = await page.evaluate(() => window.localStorage.getItem('klang:appearance'));
    expect(stored).toContain('#080b13');
    await page.reload();
    await expect.poll(() => cssVariable(page, '--surface-ground')).toBe('#080b13');
  });

  await test.step('a light one also changes the base', async () => {
    await openAppearance(page);
    await settings.getByText('Arena', { exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect.poll(() => cssVariable(page, '--surface-ground')).toBe('#f0ece5');
  });

  await test.step('the free part: the accent, the font size and the corners', async () => {
    await settings.getByRole('button', { name: 'Acento #10b981' }).click();
    await expect.poll(() => cssVariable(page, '--accent')).toBe('#10b981');
    const fontSize = settings.getByRole('slider', { name: 'Tamaño de la letra' });
    await fontSize.focus();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.up('ArrowRight');
    await expect.poll(() => cssVariable(page, '--text-scale')).toBe('1.1');
  });

  await test.step("?theme=default: Klang's, also in the account", async () => {
    await page.goto('/messages?theme=default');
    await expect.poll(() => cssVariable(page, '--surface-ground')).toBe('');
    await expect.poll(() => cssVariable(page, '--text-scale')).toBe('');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect.poll(() => page.url()).not.toContain('theme=default');
    const account = await page.request.get(`${API}/api/v1/users/@me/settings`, {
      headers: { cookie: ana.cookie },
    });
    expect(await account.json()).toMatchObject({
      themePreset: null,
      uiAccent: null,
      fontScale: 100,
    });
  });
});

test('without a plan, creating a theme leads to the subscription', async ({ page }) => {
  const beto = await createUser(await apiRequest.newContext(), 'Beto');
  await signIn(page, beto);
  await page.goto('/messages');
  await openAppearance(page);
  const settings = page.getByRole('dialog', { name: 'Ajustes' });
  await expect(settings.getByRole('button', { name: 'Crear tema Con Plus o Pro' })).toBeVisible();
  await settings.getByRole('button', { name: /Crear tema/ }).click();
  await expect(settings.getByRole('tab', { name: 'Suscripción', selected: true })).toBeVisible();
});

test('Settings widens while a theme is edited, so the preview fits on the right', async ({
  page,
}) => {
  const ana = await createUser(await apiRequest.newContext(), 'Ana');
  await withPlus(ana);
  // Short enough for Appearance to scroll down to "Create theme" (Settings is 720 px high at most).
  await page.setViewportSize({ width: 1440, height: 700 });
  await signIn(page, ana);
  await page.goto('/messages');
  await openAppearance(page);
  const settings = page.getByRole('dialog', { name: 'Ajustes' });
  const width = async (): Promise<number> => (await settings.boundingBox())?.width ?? 0;
  const narrow = await width();

  // "Create theme" is down the page: reaching it scrolls Appearance.
  const box = settings.getByRole('tabpanel', { name: 'Apariencia' }).locator('..');
  await settings.getByRole('button', { name: /Crear tema/ }).scrollIntoViewIfNeeded();
  expect(await box.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await settings.getByRole('button', { name: /Crear tema/ }).click();
  // From 64 to 72 rem (docs/08, themes).
  await expect.poll(width).toBeGreaterThan(narrow + 100);
  // The editor starts at its heading, not with Appearance's scroll (it cut the heading).
  await expect.poll(() => box.evaluate((element) => element.scrollTop)).toBe(0);
  await expect(settings.getByRole('heading', { name: 'Apariencia', exact: true })).toBeInViewport({
    ratio: 1,
  });
  // Two columns: the preview goes to the right of the form, not below it.
  const field = settings.getByRole('textbox', { name: 'Nombre', exact: true });
  const preview = settings.getByText(/^La app entera lleva el tema/);
  await expect
    .poll(async () => {
      const [a, b] = await Promise.all([field.boundingBox(), preview.boundingBox()]);
      return (b?.x ?? 0) - ((a?.x ?? 0) + (a?.width ?? 0));
    })
    .toBeGreaterThan(0);

  // Back in Appearance, as wide as before.
  await settings.getByRole('button', { name: 'Volver a Apariencia' }).click();
  await expect.poll(width).toBe(narrow);
});

test("uploading the background image doesn't push the Settings dialog out of view", async ({
  page,
}) => {
  const ana = await createUser(await apiRequest.newContext(), 'Ana');
  await withPlus(ana);
  await signIn(page, ana);
  await page.goto('/messages');
  await openAppearance(page);
  const settings = page.getByRole('dialog', { name: 'Ajustes' });
  await settings.getByRole('button', { name: /Crear tema/ }).click();
  // Really clicking: the file field, hidden with `sr-only`, was positioned relative to the
  // dialog and on focusing it the browser scrolled the whole dialog (which clips what
  // overflows), and it was left empty. A direct `setInputFiles` didn't reveal it.
  const chooser = page.waitForEvent('filechooser');
  await settings.getByText('Subir imagen', { exact: true }).click();
  await (
    await chooser
  ).setFiles(fileURLToPath(new URL('../../desktop/resources/icon.png', import.meta.url)));
  await expect(settings.getByRole('button', { name: 'Cambiar' })).toBeVisible();
  expect(await settings.evaluate((d) => d.scrollTop)).toBe(0);
  await expect(settings.getByRole('heading', { name: 'Ajustes' })).toBeInViewport();
});

test('with Plus a theme is created, published and another account installs it from its link', async ({
  page,
  browser,
}) => {
  const ana = await createUser(await apiRequest.newContext(), 'Ana');
  await withPlus(ana);
  await signIn(page, ana);
  await page.goto('/messages');
  await openAppearance(page);
  const settings = page.getByRole('dialog', { name: 'Ajustes' });

  await test.step('the editor: name, accent, gradient, and the whole app as preview', async () => {
    await settings.getByRole('button', { name: /Crear tema/ }).click();
    await settings.getByLabel('Nombre', { exact: true }).fill('Noche rosa');
    await settings.getByLabel('Código de Acento', { exact: true }).fill('#e0457b');
    // While editing, it shows across the whole app.
    await expect.poll(() => cssVariable(page, '--accent')).toBe('#e0457b');
    await settings.getByRole('switch', { name: 'Degradado' }).click();
    await expect.poll(() => cssVariable(page, '--frame-image')).toContain('linear-gradient');
    // An unreadable text doesn't allow saving.
    await settings.getByLabel('Código de Texto principal').fill('#111111');
    await expect(settings.getByText(/El texto principal no se lee/)).toBeVisible();
    await expect(settings.getByRole('button', { name: 'Crear tema' })).toBeDisabled();
    await settings.getByLabel('Código de Texto principal').fill('#ececf1');
    await settings.getByRole('button', { name: 'Crear tema' }).click();
  });

  await test.step("it's saved and stays applied", async () => {
    await expect(settings.getByRole('radio', { name: /Noche rosa/ })).toBeChecked();
    await expect.poll(() => cssVariable(page, '--accent')).toBe('#e0457b');
  });

  await test.step('publish it from its menu', async () => {
    await settings.getByText('Noche rosa').hover();
    await settings.getByRole('button', { name: 'Opciones de Noche rosa' }).click();
    await page.getByRole('menuitem', { name: 'Publicar' }).click();
    await expect(settings.getByText('Publicado', { exact: true })).toBeVisible();
  });

  const mine = (await (
    await page.request.get(`${API}/api/v1/users/@me/themes`, { headers: { cookie: ana.cookie } })
  ).json()) as { own: { id: string; name: string }[] };
  const theme = mine.own.find((t) => t.name === 'Noche rosa');
  expect(theme).toBeDefined();

  await test.step('Beto opens the link, sees it, tries it and installs it', async () => {
    const other = await browser.newContext({ locale: 'es-ES' });
    const betoPage = await other.newPage();
    const beto = await createUser(await apiRequest.newContext(), 'Beto');
    await signIn(betoPage, beto);
    await betoPage.goto(`/themes/${theme?.id ?? ''}`);
    const dialog = betoPage.getByRole('dialog', { name: 'Noche rosa' });
    await expect(dialog.getByText('De Ana')).toBeVisible();

    await dialog.getByRole('button', { name: 'Probar' }).click();
    await expect.poll(() => cssVariable(betoPage, '--accent')).toBe('#e0457b');
    await dialog.getByRole('button', { name: 'Dejar de probar' }).click();
    await expect.poll(() => cssVariable(betoPage, '--accent')).toBe('');

    await dialog.getByRole('button', { name: 'Instalar y usar' }).click();
    await expect(dialog.getByRole('button', { name: 'En uso' })).toBeVisible();
    await expect.poll(() => cssVariable(betoPage, '--accent')).toBe('#e0457b');

    await betoPage.keyboard.press('Escape');
    await openAppearance(betoPage);
    const his = betoPage.getByRole('dialog', { name: 'Ajustes' });
    await expect(his.getByRole('radio', { name: /Noche rosa/ })).toBeChecked();
    await expect(his.getByText('De Ana')).toBeVisible();
    await other.close();
  });

  await test.step("Ana's counter goes up right away", async () => {
    await expect(settings.getByText(/Publicado, 1 instalación/)).toBeVisible();
  });
});

test("a theme's link in a message shows as a card, and opens the theme", async ({
  page,
  playwright,
}) => {
  const anaContext = await playwright.request.newContext();
  const luisContext = await playwright.request.newContext();
  const ana = await createUser(anaContext, 'Ana');
  await withPlus(ana);
  const luis = await createUser(luisContext, 'Luis');
  await makeFriends({ context: anaContext, user: ana }, { context: luisContext, user: luis });
  const { channelId } = await openDm(anaContext, ana, [luis.id]);

  const asAna = { ...ORIGIN, cookie: ana.cookie };
  const created = (await (
    await anaContext.post(`${API}/api/v1/themes`, {
      headers: asAna,
      data: {
        name: 'Atardecer',
        data: {
          version: 1,
          base: 'dark',
          colors: { ...KLANG_COLORS.dark, accent: '#f97316' },
          gradient: null,
          background: null,
        },
      },
    })
  ).json()) as { id: string };
  expect(
    (
      await anaContext.put(`${API}/api/v1/themes/${created.id}/publication`, { headers: asAna })
    ).ok(),
  ).toBe(true);

  await signIn(page, luis);
  await page.goto(`/messages/${channelId}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Ana' })).toBeVisible();
  const origin = new URL(page.url()).origin;
  const sent = await anaContext.post(`${API}/api/v1/channels/${channelId}/messages`, {
    headers: asAna,
    data: { content: `${origin}/themes/${created.id}` },
  });
  expect(sent.ok(), await sent.text()).toBe(true);

  const card = page.getByRole('region', { name: 'Tema Atardecer' });
  await expect(card).toBeVisible();
  await expect(card).toContainText('Te han compartido un tema');
  await expect(card).toContainText('De Ana');
  // Just the link: the card shows, not the link's text.
  await expect(page.locator('article').getByText(`/themes/${created.id}`)).toHaveCount(0);

  await card.getByRole('button', { name: 'Ver tema' }).click();
  await expect(page.getByRole('dialog', { name: 'Atardecer' })).toBeVisible();
});
