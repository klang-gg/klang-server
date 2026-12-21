import type { APIRequestContext } from '@playwright/test';

import { createStaffMember, signInToAdmin } from './utils/staff.js';
import { expect, request as apiRequest, test, type Page } from './utils/test.js';
import { API, ORIGIN, createUser, openSettings, signIn, type TestUser } from './utils/users.js';

/**
 * A self-hosted install (Klang 0.0.30, docs/14) in the browser: nothing of billing, the Overture
 * Pass or Discovery, the operator's terms instead of Klang Cloud's, and the panel without its
 * business screens. It needs a stack started with `KLANG_EDITION=self` and
 * `TERMS_URL=https://example.org/terms` (API and gateway), and without `BOTS_ENABLED` (bots off,
 * the default since 0.0.31; `E2E_SELF_BOTS=true` skips that test), so it only runs with
 * `E2E_EDITION=self`; on a Klang Cloud stack it's skipped. With `E2E_CAPTURES` (a folder), it
 * leaves the screenshots of Settings and the panel there, light and dark.
 */
test.skip(process.env['E2E_EDITION'] !== 'self', 'needs a stack with KLANG_EDITION=self');

const CAPTURES = process.env['E2E_CAPTURES'];

async function capture(page: Page, name: string): Promise<void> {
  if (CAPTURES === undefined) return;
  // After the dialog's entrance.
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${CAPTURES}/${name}.png` });
}

test('the web of a self install has no billing, Overture, Discovery or Cloud legal', async ({
  browser,
}) => {
  // Before signing in: the operator's terms, never Klang Cloud's pages.
  const visitor = await (await browser.newContext()).newPage();
  await visitor.goto('/auth/register');
  const terms = visitor.getByRole('link', { name: 'términos' });
  await expect(terms).toHaveAttribute('href', 'https://example.org/terms');
  await expect(visitor.locator('a[href="/legal/terms"], a[href="/legal/privacy"]')).toHaveCount(0);
  await visitor.goto('/legal/terms');
  await expect(visitor).not.toHaveURL(/\/legal\//);

  for (const scheme of ['light', 'dark'] as const) {
    const context = await browser.newContext({ colorScheme: scheme });
    const user = await createUser(context.request, `Self ${scheme}`);
    // The account's theme, not only the system's: the app follows the account.
    await context.request.patch(`${API}/api/v1/users/@me/settings`, {
      headers: { ...ORIGIN, cookie: user.cookie },
      data: { theme: scheme },
    });
    const page = await context.newPage();
    await signIn(page, user);
    await page.goto('/messages');

    // No plan row in the list, no compass in the rail.
    await expect(page.getByRole('button', { name: 'Ajustes' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Mejorar a Plus' })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Descubrir servidores' })).toHaveCount(0);

    // Settings without Subscription, nor in its search.
    await openSettings(page);
    const settings = page.getByRole('dialog', { name: 'Ajustes' });
    await expect(settings.getByRole('tab', { name: 'Perfil' })).toBeVisible();
    await expect(settings.getByRole('tab', { name: 'Suscripción' })).toHaveCount(0);
    await capture(page, `settings-${scheme}`);
    await settings.getByRole('tab', { name: 'Privacidad' }).click();
    await expect(settings.getByRole('link', { name: 'términos' })).toHaveAttribute(
      'href',
      'https://example.org/terms',
    );
    await capture(page, `settings-privacy-${scheme}`);
    await page.keyboard.press('Escape');

    // A server: its menu doesn't offer upgrading it.
    const created = await context.request.post(`${API}/api/v1/guilds`, {
      headers: { ...ORIGIN, cookie: user.cookie },
      data: { name: `Self ${scheme}` },
    });
    // A guest can't create servers: only if the account can.
    if (created.ok()) {
      const { id } = (await created.json()) as { id: string };
      await page.goto(`/servers/${id}`);
      await page
        .getByRole('button', { name: `Self ${scheme}` })
        .first()
        .click();
      await expect(page.getByRole('menuitem', { name: 'Mejorar el servidor' })).toHaveCount(0);
    }

    // Links to Cloud-only screens lead elsewhere.
    await page.goto('/discover');
    await expect(page).not.toHaveURL(/\/discover/);
    await context.close();
  }
});

test('the panel of a self install has no business, subscriptions, Overture or, without bots, Developers', async ({
  browser,
}) => {
  const admin = await createStaffMember(await apiRequest.newContext(), 'admin', true);
  for (const scheme of ['light', 'dark'] as const) {
    const page = await (await browser.newContext({ colorScheme: scheme })).newPage();
    await signInToAdmin(page, admin);
    await expect(page.getByRole('link', { name: 'Resumen' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Beta cerrada' })).toBeVisible();
    for (const name of ['Negocio', 'Suscripciones', 'Overture Pass']) {
      await expect(page.getByRole('link', { name })).toHaveCount(0);
    }
    // Developers (beta), only with bots on (0.0.32): off, nor in the menu nor by its address.
    const developers = page.getByRole('link', { name: 'Desarrolladores (beta)' });
    const botsOn = process.env['E2E_SELF_BOTS'] === 'true';
    if (botsOn) await expect(developers).toBeVisible();
    else await expect(developers).toHaveCount(0);
    await capture(page, `panel-${scheme}`);
    const origin = new URL(page.url()).origin;
    await page.goto(`${origin}/business`);
    await expect(page).not.toHaveURL(/\/business/);
    await page.goto(`${origin}/developers`);
    if (botsOn) await expect(page).toHaveURL(/\/developers/);
    else await expect(page).not.toHaveURL(/\/developers/);
  }
});

/** A registered account (a guest can't create servers), signed up as on the web. */
async function registeredUser(request: APIRequestContext, name: string): Promise<TestUser> {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const signUp = await request.post(`${API}/api/auth/sign-up/email`, {
    headers: ORIGIN,
    data: {
      email: `sinbots${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
      name,
      username: `sinbots${suffix}`,
    },
  });
  if (!signUp.ok()) throw new Error(`Sign-up: HTTP ${String(signUp.status())}`);
  const cookie = signUp
    .headersArray()
    .filter((header) => header.name.toLowerCase() === 'set-cookie')
    .map((header) => header.value.split(';')[0])
    .join('; ');
  const me = (await (
    await request.get(`${API}/api/v1/users/@me`, { headers: { cookie } })
  ).json()) as { id: string; username: string };
  return { cookie, ...me };
}

test('bots are off by default: one sentence in Settings › Developers, and nothing offers them', async ({
  browser,
}) => {
  // The stack runs without `BOTS_ENABLED`: a self install's default is off (0.0.31). With it
  // set to true this test has nothing to check.
  test.skip(process.env['E2E_SELF_BOTS'] === 'true', 'needs a self stack with bots off');
  test.setTimeout(180_000);
  const sentence = 'Los bots no están disponibles en este sitio.';
  for (const scheme of ['light', 'dark'] as const) {
    for (const device of ['desktop', 'phone'] as const) {
      const context = await browser.newContext({
        colorScheme: scheme,
        ...(device === 'phone' ? { viewport: { width: 390, height: 844 }, hasTouch: true } : {}),
      });
      const user = await registeredUser(context.request, `Sin bots ${scheme} ${device}`);
      await context.request.patch(`${API}/api/v1/users/@me/settings`, {
        headers: { ...ORIGIN, cookie: user.cookie },
        data: { theme: scheme },
      });
      // The web is told in the READY, and before signing in by `GET /api/v1/beta`.
      const beta = await context.request.get(`${API}/api/v1/beta`);
      expect(((await beta.json()) as { instance: { bots?: boolean } }).instance.bots).toBe(false);
      // And the server refuses anyway: the UI isn't what stops it.
      const create = await context.request.post(`${API}/api/v1/applications`, {
        headers: { ...ORIGIN, cookie: user.cookie },
        data: { name: 'Pinger', acceptTerms: true },
      });
      expect(create.status()).toBe(403);
      expect(((await create.json()) as { code: number }).code).toBe(4090);

      const page = await context.newPage();
      await signIn(page, user);
      await page.goto('/settings/developers');
      const settings = page.getByRole('dialog', { name: 'Ajustes' });
      const section = settings.locator('[data-setting="developer-portal"]');
      await expect(section).toHaveText(sentence);
      await expect(section).toHaveAttribute('data-bots-off', '');
      await expect(settings.getByRole('button', { name: 'Abrir el portal' })).toHaveCount(0);
      await expect(settings.getByRole('button', { name: 'Solicitar acceso' })).toHaveCount(0);
      await expect(settings.getByText('beta cerrada')).toHaveCount(0);
      await capture(page, `developers-off-${scheme}-${device}`);
      await page.keyboard.press('Escape');

      if (device === 'desktop') {
        // The portal, typed in: the same sentence, and no "New app".
        await page.goto('/developers');
        await expect(page.locator('[data-bots-off]')).toContainText(sentence);
        await expect(page.getByRole('button', { name: 'Nueva aplicación' })).toHaveCount(0);
        await capture(page, `portal-off-${scheme}`);

        // A server's settings: Integrations only for webhooks, and without its Bots block.
        const created = await context.request.post(`${API}/api/v1/guilds`, {
          headers: { ...ORIGIN, cookie: user.cookie },
          data: { name: `Sin bots ${scheme}` },
        });
        const { id } = (await created.json()) as { id: string };
        await page.goto(`/servers/${id}`);
        await page
          .getByRole('button', { name: `Sin bots ${scheme}` })
          .first()
          .click();
        await page.getByRole('menuitem', { name: 'Ajustes del servidor' }).click();
        const serverSettings = page.getByRole('dialog');
        await serverSettings.getByRole('tab', { name: 'Integraciones' }).click();
        await expect(serverSettings.locator('[data-webhook-count]')).toBeVisible();
        await expect(serverSettings.locator('[data-bot-count]')).toHaveCount(0);
        await expect(
          serverSettings.getByRole('heading', { name: 'Bots', exact: true }),
        ).toHaveCount(0);
        await capture(page, `integrations-off-${scheme}`);
        await page.keyboard.press('Escape');

        // `/` is text: no command list opens.
        await page.getByRole('textbox', { name: 'Escribe un mensaje' }).fill('/hola');
        await page.waitForTimeout(300);
        await expect(page.getByRole('listbox', { name: 'Comandos' })).toHaveCount(0);
        await expect(page.getByText('Aquí no hay comandos todavía', { exact: false })).toHaveCount(
          0,
        );
      }
      await context.close();
    }
  }
});
