import { DEVICE_HEADER } from '@klang/shared';

import { confirmDecision, fillDecision } from './utils/decisions.js';
import { ADMIN_PANEL, createStaffMember, signInToAdmin, sql } from './utils/staff.js';
import { expect, request as apiRequest, test } from './utils/test.js';
import { API, WEB } from './utils/users.js';

/**
 * Coming back with another account (docs/09; docs/02, signup_blocks), end to end: someone
 * comes in without signing up, the staff bans them from the panel, and from the same browser
 * (the same `localStorage`, the same device mark) no other account can be opened; from another
 * browser on the same machine, it can.
 *
 * The whole suite comes from 127.0.0.1 or ::1, which are never blocked (they don't identify
 * anyone): what's tested here is the device. At the end its blocks are deleted.
 */
const SCREENSHOTS = process.env['E2E_CAPTURAS'];

test('banned: from their browser no other account can be opened, and the panel shows it', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  let userId = '';

  try {
    const theirs = await browser.newContext();
    const page = await theirs.newPage();
    let device = '';
    await test.step('comes in without signing up, with their device mark', async () => {
      const signup = page.waitForRequest((request) =>
        request.url().endsWith('/api/auth/sign-in/anonymous'),
      );
      await page.goto('/');
      await page.getByRole('button', { name: 'Entrar sin registrarme' }).click();
      await expect(page).toHaveURL(/\/messages/);
      device = (await page.evaluate(() => window.localStorage.getItem('klang:device'))) ?? '';
      expect(device).toMatch(/^[A-Za-z0-9_-]{21}[AQgw]$/);
      // It travels in the signup, in its header: by its English name only since 0.0.21.
      const headers = (await signup).headers();
      expect(headers[DEVICE_HEADER]).toBe(device);
      expect(headers['x-klang-dispositivo']).toBeUndefined();
      const me = (await (await page.request.get(`${API}/api/v1/users/@me`)).json()) as {
        id: string;
      };
      userId = me.id;
      await expect
        .poll(() => sql(`SELECT device_id FROM sessions WHERE user_id = ${userId}`))
        .toBe(device);
    });

    await test.step('the moderator bans them from the panel and sees the block', async () => {
      const mod = await createStaffMember(await apiRequest.newContext(), 'moderator', true);
      const panel = await (await browser.newContext()).newPage();
      await signInToAdmin(panel, mod);
      await panel.goto(`${ADMIN_PANEL}/users/${userId}`);
      await panel.getByRole('button', { name: 'Decidir', exact: true }).click();
      const dialog = panel.getByRole('dialog');
      await fillDecision(dialog, {
        reason: 'Spam',
        type: 'Expulsar',
        statement: 'Spam en varios servidores.',
      });
      await expect(
        dialog.getByText(
          /no se podrán crear cuentas desde sus dispositivos, y las nuevas desde sus IP quedarán marcadas/,
        ),
      ).toBeVisible();
      await confirmDecision(dialog);

      const block = panel.locator('[data-signup-block]');
      await expect(block).toHaveCount(1);
      await expect(block).toContainText('Dispositivo');
      await expect(block).toContainText(`${device.slice(0, 6)}…`);
      await expect(block).toContainText('Vigente');
      if (SCREENSHOTS) await panel.screenshot({ path: `${SCREENSHOTS}/admin-signup-blocks.png` });
    });

    await test.step('from their browser, no other account: with the neutral notice', async () => {
      // What they'd have after signing out or deleting the cookies: the `localStorage` stays.
      const other = await browser.newContext({
        storageState: {
          cookies: [],
          origins: [{ origin: WEB, localStorage: [{ name: 'klang:device', value: device }] }],
        },
      });
      const fresh = await other.newPage();
      await fresh.goto('/');
      await fresh.getByRole('button', { name: 'Entrar sin registrarme' }).click();
      // Where to write is this instance's (`CONTACT_EMAIL`), never one written here: the API says it.
      const beta = (await (await fresh.request.get(`${API}/api/v1/beta`)).json()) as {
        instance?: { contactEmail?: string | null };
      };
      const contact = beta.instance?.contactEmail ?? null;
      await expect(fresh.getByRole('alert')).toHaveText(
        contact === null
          ? 'Ahora mismo no se puede crear una cuenta desde aquí. Si crees que es un error, díselo a quien lleva este sitio.'
          : `Ahora mismo no se puede crear una cuenta desde aquí. Si crees que es un error, escríbenos a ${contact}.`,
      );
      await expect(fresh).not.toHaveURL(/\/messages/);
      if (SCREENSHOTS) await fresh.screenshot({ path: `${SCREENSHOTS}/signup-refused.png` });
    });

    await test.step("from another browser on the same machine, yes: the local IP isn't blocked", async () => {
      const clean = await (await browser.newContext()).newPage();
      await clean.goto('/');
      await clean.getByRole('button', { name: 'Entrar sin registrarme' }).click();
      await expect(clean).toHaveURL(/\/messages/);
    });
  } finally {
    if (userId !== '') sql(`DELETE FROM signup_blocks WHERE user_id = ${userId}`);
  }
});
