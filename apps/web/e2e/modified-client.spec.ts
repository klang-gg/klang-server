import { ADMIN_PANEL, createStaffMember, signInToAdmin, sql } from './utils/staff.js';
import { expect, request as apiRequest, test, type Page } from './utils/test.js';
import { createUser, signIn } from './utils/users.js';

/**
 * A modified copy of Klang (docs/02, modified clients; P2.7 and P2.8): what Klangcord's
 * preload leaves before our code (the `window` flag and, after a second and a half, its pill)
 * is simulated, and we check that the notice shows up, that it can be closed, that the API
 * records it and that staff see it in the admin panel. It only cleans up its own.
 */

/** What the crack does on the page: before anything of ours, and the pill, later. */
async function likeKlangcord(page: Page): Promise<void> {
  await page.addInitScript(() => {
    (window as unknown as { __KLANGCORD_FULL_PRO__: boolean }).__KLANGCORD_FULL_PRO__ = true;
    setTimeout(() => {
      const pill = document.createElement('div');
      pill.id = 'klangcord-pill';
      pill.textContent = 'Klangcord [Pro Unlocked]';
      document.body.appendChild(pill);
    }, 1500);
  });
}

const signalsOf = (userId: string): string =>
  sql(`select array_to_string(signals, ',') from modified_clients where user_id = ${userId}`);

test('with a modified copy the notice shows up, it is recorded and the admin panel lists it', async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  const ana = await createUser(await apiRequest.newContext(), 'Ana Klangcord');

  try {
    await test.step('the notice shows up, with its link to the downloads, and can be closed', async () => {
      await likeKlangcord(page);
      await signIn(page, ana);
      await page.goto('/messages');
      const notice = page.locator('[data-modified-client]');
      await expect(notice).toContainText(
        'Esta copia de Klang está modificada. Descarga la app oficial en klang.gg',
        { timeout: 15_000 },
      );
      await expect(notice.getByRole('link', { name: 'Descargar Klang' })).toHaveAttribute(
        'href',
        /\/es\/download\/$/,
      );
      // It doesn't block anything: the app stays usable.
      await expect(page.getByRole('button', { name: 'Ajustes' })).toBeEnabled();

      await notice.getByRole('button', { name: 'Cerrar' }).click();
      await expect(notice).toHaveCount(0);
    });

    await test.step('the API has recorded it once, with both signals', async () => {
      await expect.poll(() => signalsOf(ana.id)).toBe('klangcord_flag,klangcord_pill');
    });

    await test.step('staff see it in Users › Modified client and on the user page', async () => {
      const mod = await createStaffMember(await apiRequest.newContext(), 'moderator', true);
      const admin = await (await browser.newContext()).newPage();
      await signInToAdmin(admin, mod);
      await admin.goto(`${ADMIN_PANEL}/users`);
      await admin.getByRole('tab', { name: 'Cliente modificado' }).click();
      const row = admin
        .getByRole('list', { name: 'Clientes modificados' })
        .getByRole('link')
        .filter({ hasText: `@${ana.username}` });
      await expect(row).toContainText('Marca de Klangcord');
      await expect(row).toContainText('Pastilla de Klangcord');
      await expect(row).toContainText('Última vez');

      await row.click();
      await admin.waitForURL(`${ADMIN_PANEL}/users/${ana.id}`);
      await expect(admin.locator('[data-modified-client]')).toContainText(
        'Cliente modificado: última vez',
      );
    });
  } finally {
    sql(`delete from modified_clients where user_id = ${ana.id}`);
  }
});

test("the regular app doesn't show a notice or record anything", async ({ page }) => {
  const luis = await createUser(await apiRequest.newContext(), 'Luis');
  await signIn(page, luis);
  await page.goto('/messages');
  await expect(page.getByRole('button', { name: 'Ajustes' })).toBeVisible();
  // Past the first two checks (at 2 and at 6 s).
  await page.waitForTimeout(6_500);
  await expect(page.locator('[data-modified-client]')).toHaveCount(0);
  expect(signalsOf(luis.id)).toBe('');
});
