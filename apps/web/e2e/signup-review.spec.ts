import { fromTimestamp } from '@klang/shared';

import { ADMIN_PANEL, createStaffMember, signInToAdmin, sql } from './utils/staff.js';
import { expect, request as apiRequest, test } from './utils/test.js';
import { API, createUser } from './utils/users.js';

/**
 * The signup blocks of 0.0.26 in the panel (docs/18, the signup blocks of 0.0.26; docs/02,
 * `signup_flags` and `signup_attempts`): a new account created from the IP of someone sanctioned
 * shows up flagged, the staff marks it as reviewed with a reason, the refused sign-ups are
 * searched by email, and the blocks list says which IP was shared.
 *
 * The whole suite comes from 127.0.0.1, which is never blocked: the flag, the attempt and the
 * shared block are written with SQL, as the API would write them (apps/api/src/signup-blocks.test.ts
 * covers the API writing them). At the end its rows are deleted.
 */
const SCREENSHOTS = process.env['E2E_CAPTURAS'];
const id = () =>
  (fromTimestamp(Date.now()) + BigInt(Math.floor(Math.random() * 4_000_000))).toString();

test('flagged and refused sign-ups: listed, reviewed and searched in the panel', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const [blockId, sharedBlockId, flagId, attemptId] = [id(), id(), id(), id()];
  const octet = () => String(1 + Math.floor(Math.random() * 250));
  const [ip, sharedIp] = [`203.0.113.${octet()}`, `198.51.100.${octet()}`];
  const email = `rechazada${Date.now().toString(36)}@ejemplo.com`;

  const sanctioned = await createUser(await apiRequest.newContext(), 'Sancionada');
  const newcomer = await createUser(await apiRequest.newContext(), 'Recién llegada');
  const staffContext = await apiRequest.newContext();
  const mod = await createStaffMember(staffContext, 'moderator', true);
  const issued = await staffContext.post(`${API}/api/admin/v1/sanctions`, {
    headers: { origin: ADMIN_PANEL, 'content-type': 'application/json' },
    data: {
      userId: sanctioned.id,
      type: 'ban',
      reasonCode: 'spam',
      internalNote: 'Probando las altas marcadas',
    },
  });
  expect(issued.status()).toBe(201);
  const sanctionId = ((await issued.json()) as { id: string }).id;

  try {
    // As the API leaves them: her IP (flags), a carrier's (shared, flags nothing), the new
    // account flagged with the first, and a refused sign-up from her device.
    sql(`
      INSERT INTO signup_blocks (id, kind, value, user_id, sanction_id, expires_at, shared, other_devices)
      VALUES (${blockId}, 'ip', '${ip}', ${sanctioned.id}, ${sanctionId}, now() + interval '30 days', false, 1),
             (${sharedBlockId}, 'ip', '${sharedIp}', ${sanctioned.id}, ${sanctionId}, now() + interval '30 days', true, 14);
      INSERT INTO signup_flags (id, user_id, block_id, value, sanction_id, sanctioned_user_id)
      VALUES (${flagId}, ${newcomer.id}, ${blockId}, '${ip}', ${sanctionId}, ${sanctioned.id});
      INSERT INTO signup_attempts (id, block_id, kind, sanction_id, email, ip, device_id)
      VALUES (${attemptId}, ${blockId}, 'device', ${sanctionId}, '${email}', '${ip}', 'Xk3p9QabcdefghijklmnoA');
    `);

    const panel = await (await browser.newContext()).newPage();
    await signInToAdmin(panel, mod);

    await test.step('the flagged account is in its list, and on its page', async () => {
      await panel.goto(`${ADMIN_PANEL}/users?filter=flagged`);
      const row = panel.locator('[data-signup-flag]').filter({ hasText: 'Recién llegada' });
      await expect(row).toContainText(`Desde ${ip}, una IP de Sancionada`);
      if (SCREENSHOTS) await panel.screenshot({ path: `${SCREENSHOTS}/flagged-list.png` });
      await row.click();
      await expect(panel).toHaveURL(new RegExp(`/users/${newcomer.id}$`));
      const notice = panel.locator('[data-signup-flag="pending"]');
      await expect(notice).toContainText('Cuenta nueva desde la IP de un sancionado');
      await expect(notice).toContainText(ip);
      await expect(notice).toContainText('Expulsión');
      await expect(notice.getByRole('link', { name: 'Ver la sanción' })).toHaveAttribute(
        'href',
        `/users/${sanctioned.id}`,
      );
      if (SCREENSHOTS) {
        await panel.screenshot({ path: `${SCREENSHOTS}/flagged-account.png` });
        await panel.setViewportSize({ width: 390, height: 844 });
        await panel.screenshot({
          path: `${SCREENSHOTS}/flagged-account-phone.png`,
          fullPage: true,
        });
        await panel.setViewportSize({ width: 1280, height: 720 });
      }
    });

    await test.step('marking it as reviewed takes a reason and leaves a quiet line', async () => {
      await panel.getByRole('button', { name: 'Marcar como revisada' }).click();
      const dialog = panel.getByRole('dialog');
      await dialog.getByRole('textbox').fill('Su hermana, misma casa');
      await dialog.getByRole('button', { name: 'Marcar como revisada' }).click();
      await expect(dialog).toBeHidden();
      await expect(panel.locator('[data-signup-flag="cleared"]')).toContainText('Revisada por Mod');
      expect(sql(`SELECT cleared_at IS NOT NULL FROM signup_flags WHERE id = ${flagId}`)).toBe('t');
      expect(
        sql(
          `SELECT reason FROM staff_audit_logs WHERE action = 'signup_flag_clear' AND target_id = ${newcomer.id}`,
        ),
      ).toBe('Su hermana, misma casa');

      await panel.goto(`${ADMIN_PANEL}/users?filter=flagged`);
      await expect(panel.getByRole('tab', { name: 'Por revisar' })).toHaveAttribute(
        'aria-selected',
        'true',
      );
      await expect(
        panel.locator('[data-signup-flag]').filter({ hasText: 'Recién llegada' }),
      ).toHaveCount(0);
      await panel.getByRole('tab', { name: 'Revisadas' }).click();
      await expect(
        panel.locator('[data-signup-flag]').filter({ hasText: 'Recién llegada' }),
      ).toContainText('Revisada por Mod');
    });

    await test.step('the refused sign-ups: by email', async () => {
      await panel.goto(`${ADMIN_PANEL}/users?filter=refused`);
      await expect(
        panel.getByText(/Busca el correo o la IP de quien (escribió|se puso en contacto)/),
      ).toBeVisible();
      await panel.getByRole('textbox', { name: 'Correo o IP' }).fill(email.toUpperCase());
      const attempt = panel.locator('[data-signup-attempt]');
      await expect(attempt).toHaveCount(1);
      await expect(attempt).toContainText(email);
      await expect(attempt).toContainText(ip);
      await expect(attempt).toContainText('Xk3p9Q…');
      await expect(attempt.getByRole('link')).toHaveText(
        'Dispositivo bloqueado por la sanción de Sancionada',
      );
      if (SCREENSHOTS) await panel.screenshot({ path: `${SCREENSHOTS}/refused-search.png` });
      // Something that is neither: it says what to type, and asks nothing.
      await panel.getByRole('textbox', { name: 'Correo o IP' }).fill('sancionada');
      await expect(panel.getByText('Escribe un correo entero o una IP.')).toBeVisible();
    });

    await test.step('the sanctioned account: which IP flags and which was shared', async () => {
      await panel.goto(`${ADMIN_PANEL}/users/${sanctioned.id}`);
      const ofIp = panel.locator('[data-signup-block]').filter({ hasText: ip });
      await expect(ofIp).toContainText('Marca las altas');
      const shared = panel.locator('[data-signup-block]').filter({ hasText: sharedIp });
      await expect(shared).toContainText('Compartida');
      await expect(shared.locator('[data-shared]')).toHaveAttribute(
        'title',
        'La usaron 14 dispositivos más en los 30 días de antes: no marca nada.',
      );
      if (SCREENSHOTS) {
        await panel.screenshot({ path: `${SCREENSHOTS}/blocks-shared.png`, fullPage: true });
        // The phone width, the same screens.
        await panel.setViewportSize({ width: 390, height: 844 });
        await panel.screenshot({ path: `${SCREENSHOTS}/blocks-shared-phone.png`, fullPage: true });
        await panel.goto(`${ADMIN_PANEL}/users/${newcomer.id}`);
        await expect(panel.locator('[data-signup-flag="cleared"]')).toBeVisible();
        await panel.screenshot({ path: `${SCREENSHOTS}/reviewed-account-phone.png` });
        await panel.goto(`${ADMIN_PANEL}/users?filter=flagged&review=cleared`);
        await expect(panel.locator('[data-signup-flag]').first()).toBeVisible();
        await panel.screenshot({ path: `${SCREENSHOTS}/flagged-list-phone.png` });
        await panel.goto(`${ADMIN_PANEL}/users?filter=refused&q=${encodeURIComponent(email)}`);
        await expect(panel.locator('[data-signup-attempt]')).toBeVisible();
        await panel.screenshot({ path: `${SCREENSHOTS}/refused-search-phone.png` });
        await panel.setViewportSize({ width: 1280, height: 720 });
        await panel.goto(`${ADMIN_PANEL}/users/${newcomer.id}`);
        await expect(panel.locator('[data-signup-flag="cleared"]')).toBeVisible();
        await panel.screenshot({ path: `${SCREENSHOTS}/reviewed-account.png` });
      }
    });
  } finally {
    sql(`
      DELETE FROM signup_attempts WHERE id = ${attemptId};
      DELETE FROM signup_flags WHERE id = ${flagId};
      DELETE FROM signup_blocks WHERE sanction_id = ${sanctionId};
    `);
  }
});
