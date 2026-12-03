import { DEVELOPER_TERMS_VERSION } from '@klang/shared';

import { snowflake } from './utils/bots.js';
import { sql } from './utils/staff.js';
import { expect, request as apiRequest, test, type Page } from './utils/test.js';
import { API, ORIGIN, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * A bot token found in public by GitHub's secret scanning (Klang 0.0.26, U10; docs/12, 12.5):
 * what the owner sees. The API's endpoint can't be called from here (its notices are signed with
 * GitHub's keys; apps/api/src/secret-scanning.test.ts covers it with its own), so the revocation
 * is written in the database exactly as `handleLeaks` leaves it: the token row gone and a
 * `warning` in the bell with `leakedToken`. The bell shows which app, where it was found and
 * what to do; the row leads to the app's Bot tab, which has no token and offers to reset it.
 *
 * If `E2E_CAPTURAS` names a folder, it leaves there the screenshots (light and dark, desktop and
 * phone).
 */

const SCREENSHOTS = process.env['E2E_CAPTURAS'];
const URL_FOUND = 'https://github.com/ana/pinger/blob/4f2c1d0/config.js';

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

/** An app of `user`'s, through the real API, inside the beta. */
async function createApp(user: TestUser, name: string): Promise<string> {
  sql(
    `INSERT INTO bot_developers (user_id, note) VALUES (${user.id}, 'e2e') ON CONFLICT DO NOTHING;`,
  );
  const ctx = await apiRequest.newContext();
  const response = await ctx.post(`${API}/api/v1/applications`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: { name, acceptTermsVersion: DEVELOPER_TERMS_VERSION },
  });
  expect(response.status()).toBe(201);
  return ((await response.json()) as { application: { id: string } }).application.id;
}

/** What `handleLeaks` leaves: no token, and the owner's notice in Spanish. */
function leak(owner: TestUser, applicationId: string, name: string): void {
  const data = JSON.stringify({
    reason: `El token de «${name}» apareció en público (${URL_FOUND}) y lo hemos revocado. Restablécelo en el portal de desarrolladores para que tu bot vuelva a conectarse.`,
    leakedToken: { applicationId, application: name, url: URL_FOUND },
  }).replaceAll("'", "''");
  sql(`
    DELETE FROM application_tokens WHERE application_id = ${applicationId};
    INSERT INTO notifications (id, user_id, type, data)
      VALUES (${snowflake()}, ${owner.id}, 'warning', '${data}'::jsonb);
  `);
}

const bell = (page: Page) => page.getByRole('button', { name: /^Bandeja de entrada/ });
const inbox = (page: Page) => page.getByRole('dialog', { name: 'Bandeja de entrada' });

/** The account's theme, as another session would change it (it arrives live). */
async function setTheme(page: Page, user: TestUser, theme: 'light' | 'dark'): Promise<void> {
  const ctx = await apiRequest.newContext();
  const response = await ctx.patch(`${API}/api/v1/users/@me/settings`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: { theme },
  });
  expect(response.ok()).toBe(true);
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
}

async function screenshots(page: Page, user: TestUser, name: string): Promise<void> {
  if (!SCREENSHOTS) return;
  for (const theme of ['light', 'dark'] as const) {
    await setTheme(page, user, theme);
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${SCREENSHOTS}/${name}-${theme}.png` });
  }
}

test('a leaked token: the bell says which app, where and what to do, and leads to the Bot tab', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const ana = await registered('Ana');
  const applicationId = await createApp(ana, 'Pinger');
  leak(ana, applicationId, 'Pinger');
  await signIn(page, ana);
  await page.goto('/messages');

  await test.step('the bell', async () => {
    await bell(page).click();
    const row = inbox(page).getByRole('button', { name: /Pinger/ });
    await expect(row).toContainText('El token de «Pinger» apareció en público');
    await expect(row.locator('[data-leak-url]')).toHaveText(URL_FOUND);
    await expect(row).toContainText('Lo hemos revocado y tu bot se ha desconectado.');
    // Not the generic staff notice: the row of its own.
    await expect(row).not.toContainText('Aviso del equipo');
    await screenshots(page, ana, 'leaked-token-bell');
    await page.setViewportSize({ width: 390, height: 844 });
    await screenshots(page, ana, 'leaked-token-bell-phone');
    await page.setViewportSize({ width: 1280, height: 800 });
    await row.click();
  });

  await test.step('the Bot tab: no token, and Reset', async () => {
    await expect(page).toHaveURL(new RegExp(`/developers/${applicationId}\\?tab=bot$`));
    await expect(
      page.getByText('Este bot no tiene token. Restablécelo para tener uno.'),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Restablecer token' })).toBeVisible();
  });
});
