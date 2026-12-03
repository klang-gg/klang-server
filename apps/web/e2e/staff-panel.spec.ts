import { ADMIN_PANEL, createStaffMember, signInToAdmin, sql } from './utils/staff.js';
import { expect, request as apiRequest, test, type APIRequestContext } from './utils/test.js';
import {
  API,
  ORIGIN,
  createUser,
  makeFriends,
  openDm,
  signIn,
  type TestUser,
} from './utils/users.js';
import { callApi } from './utils/voice.js';

/**
 * The 0.0.22 panel's other screens end to end (docs/18; docs/09, the panel in 0.0.22): closing
 * reports with their outcome (a duplicate takes the original's), internal notes, the named
 * relationships behind a report or an investigation, deleting all of an account's messages
 * with its count, the staff's joins pause, the audit log's filters and the global banner, from
 * the editor to everyone's app and closed there.
 */

async function reportMessage(
  ctx: APIRequestContext,
  who: TestUser,
  messageId: string,
): Promise<string> {
  const response = await ctx.post(`${API}/api/v1/reports`, {
    headers: { ...ORIGIN, cookie: who.cookie },
    data: { targetType: 'message', messageId, reason: 'harassment', comment: '' },
  });
  expect(response.ok()).toBe(true);
  return sql(
    `SELECT id FROM reports WHERE message_id = ${messageId} AND reporter_id = ${who.id} ORDER BY id DESC LIMIT 1`,
  );
}

test('reports: notes, a duplicate and the outcome its reporter gets', async ({ browser }) => {
  test.setTimeout(150_000);
  const ca = await apiRequest.newContext();
  const cb = await apiRequest.newContext();
  const cc = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  const beto = await createUser(cb, 'Beto');
  const carla = await createUser(cc, 'Carla');
  await makeFriends({ context: ca, user: ana }, { context: cb, user: beto });
  await makeFriends({ context: cc, user: carla }, { context: cb, user: beto });
  const group = await openDm(cb, beto, [ana.id, carla.id]);
  const message = await callApi(cb, beto, 'POST', `/api/v1/channels/${group.channelId}/messages`, {
    content: 'esto es una broma, no te lo tomes así',
  });
  const original = await reportMessage(ca, ana, message.id);
  const duplicate = await reportMessage(cc, carla, message.id);

  const mod = await createStaffMember(await apiRequest.newContext(), 'moderator', true);
  const panel = await (await browser.newContext()).newPage();
  await signInToAdmin(panel, mod);

  await test.step('the duplicate points at the original, and leaves the queue', async () => {
    await panel.goto(`${ADMIN_PANEL}/reports/${duplicate}`);
    await panel.locator('[data-close-open]').click();
    const closing = panel.locator('[data-report-closing]');
    await closing.getByRole('button', { name: 'Duplicado', exact: true }).click();
    await closing.getByPlaceholder('El ID del reporte original').fill(original);
    await expect(closing.getByText('Mensaje de Beto')).toBeVisible();
    await closing.getByPlaceholder('Qué se hizo y por qué.').fill('El mismo mensaje que el otro.');
    await closing.getByRole('button', { name: 'Cerrar e ir al siguiente' }).click();
    await expect
      .poll(() => sql(`SELECT duplicate_of FROM reports WHERE id = ${duplicate}`))
      .toBe(original);
  });

  await test.step('an internal note on the original, which stays', async () => {
    await panel.goto(`${ADMIN_PANEL}/reports/${original}`);
    const notes = panel.locator('[data-staff-notes]');
    await notes
      .getByPlaceholder('Escribe una nota para el equipo')
      .fill('Parece una broma entre amigos.');
    await notes.getByRole('button', { name: 'Añadir la nota' }).click();
    await expect(notes.getByText('Parece una broma entre amigos.')).toBeVisible();
    await panel.reload();
    await expect(
      panel.locator('[data-staff-notes]').getByText('Parece una broma entre amigos.'),
    ).toBeVisible();
  });

  await test.step('closing the original as no violation closes the duplicate with it', async () => {
    await panel.locator('[data-close-open]').click();
    const closing = panel.locator('[data-report-closing]');
    await closing.getByRole('button', { name: 'Sin infracción', exact: true }).click();
    await closing.getByPlaceholder('Opcional').fill('Lo hemos revisado y no incumple las normas.');
    await closing.getByPlaceholder('Qué se hizo y por qué.').fill('Broma entre amigos.');
    await closing.getByRole('button', { name: 'Cerrar e ir al siguiente' }).click();
    await expect
      .poll(() => sql(`SELECT outcome || ' ' || status FROM reports WHERE id = ${duplicate}`))
      // It keeps being a duplicate, with the original's status (docs/02, duplicates).
      .toBe('duplicate dismissed');
  });

  await test.step("Carla's inbox says how it ended, with the team's comment", async () => {
    const page = await (await browser.newContext()).newPage();
    await signIn(page, carla);
    await page.goto('/messages');
    await page
      .getByRole('button', { name: /Bandeja de entrada/ })
      .first()
      .click();
    const inbox = page.getByRole('dialog', { name: 'Bandeja de entrada' });
    await expect(inbox.getByText('Lo hemos revisado y no incumple las normas.')).toBeVisible();
  });
});

test('relationships: the counts, the list locked until an investigation, and removing requests', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const cb = await apiRequest.newContext();
  const beto = await createUser(cb, 'Beto');
  const others: TestUser[] = [];
  for (const name of ['Uno', 'Dos']) {
    const ctx = await apiRequest.newContext();
    const user = await createUser(ctx, name);
    others.push(user);
    // Requests Beto sends and nobody accepts: what a spammer leaves behind.
    await cb.post(`${API}/api/v1/users/@me/relationships`, {
      headers: { ...ORIGIN, cookie: beto.cookie },
      data: { username: user.username },
    });
  }

  const mod = await createStaffMember(await apiRequest.newContext(), 'moderator', true);
  const panel = await (await browser.newContext()).newPage();
  await signInToAdmin(panel, mod);
  await panel.goto(`${ADMIN_PANEL}/users/${beto.id}`);
  await panel.getByRole('tab', { name: 'Relaciones' }).click();

  await test.step('the counts are there; the names, behind a reason', async () => {
    await expect(panel.locator('[data-relationships]')).toContainText('Solicitudes enviadas');
    await expect(panel.locator('[data-relationships-locked]')).toBeVisible();
    await panel
      .locator('[data-relationships-locked]')
      .getByRole('button', { name: 'Investigar la cuenta' })
      .click();
    const dialog = panel.getByRole('dialog', { name: 'Investigar a Beto' });
    await dialog.getByRole('textbox').fill('Manda solicitudes en masa a desconocidos.');
    await dialog.getByRole('button', { name: 'Abrir la investigación' }).click();
    await expect(panel.locator('[data-relationships-locked]')).toHaveCount(0);
  });

  await test.step('the sent requests, by name, and removing them all', async () => {
    await panel
      .locator('[data-relationships]')
      .getByRole('button', { name: /Solicitudes enviadas/ })
      .click();
    for (const other of others) {
      await expect(
        panel.locator('[data-relationships]').getByText(`@${other.username}`),
      ).toBeVisible();
    }
    await panel.getByRole('button', { name: 'Quitar las 2 solicitudes enviadas' }).click();
    const dialog = panel.getByRole('dialog', { name: 'Quitar las 2 solicitudes enviadas' });
    await dialog.getByRole('textbox').fill('Spam de solicitudes.');
    await dialog.getByRole('button', { name: 'Quitar 2' }).click();
    await expect
      .poll(() =>
        sql(
          `SELECT count(*) FROM relationships WHERE user_id = ${beto.id} AND type = 'pending_outgoing'`,
        ),
      )
      .toBe('0');
    // Every page seen is in the log.
    expect(
      Number(
        sql(
          `SELECT count(*) FROM staff_audit_logs WHERE action = 'relationships_view' AND target_id = ${beto.id}`,
        ),
      ),
    ).toBeGreaterThan(0);
  });
});

test('admins: deleting all of an account messages, the joins pause, the log and the banner', async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const ca = await apiRequest.newContext();
  const cb = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  const beto = await createUser(cb, 'Beto');
  await makeFriends({ context: ca, user: ana }, { context: cb, user: beto });
  const dm = await openDm(cb, beto, [ana.id]);
  for (const content of ['uno', 'dos', 'tres']) {
    await callApi(cb, beto, 'POST', `/api/v1/channels/${dm.channelId}/messages`, { content });
  }
  // A server of Ana's, to pause its joins (creating servers is for registered accounts).
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  await ca.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: {
      username: `e2e${suffix}`,
      displayName: 'Ana',
      email: `e2e${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  const server = await callApi(ca, ana, 'POST', '/api/v1/guilds', { name: 'Pausable' });

  const admin = await createStaffMember(await apiRequest.newContext(), 'admin', true);
  const panel = await (await browser.newContext()).newPage();
  await signInToAdmin(panel, admin);

  await test.step('deleting all messages: the count, typed to confirm', async () => {
    await panel.goto(`${ADMIN_PANEL}/users/${beto.id}`);
    await panel.getByRole('button', { name: 'Más' }).click();
    await panel.getByRole('menuitem', { name: 'Borrar todos sus mensajes' }).click();
    const dialog = panel.getByRole('dialog', { name: 'Borrar todos los mensajes de Beto' });
    await expect(dialog.locator('[data-messages-summary]')).toContainText('3 mensajes');
    await dialog.getByRole('combobox').fill('Spam');
    await dialog
      .getByRole('option')
      .filter({ has: panel.getByText('Spam', { exact: true }) })
      .click();
    await dialog
      .getByPlaceholder('Qué has visto y por qué decides esto.')
      .fill('Cuenta de spam en la prueba.');
    const action = dialog.locator('[data-delete-all]');
    await expect(action).toBeDisabled();
    await dialog.getByRole('textbox', { name: /Para confirmar/ }).fill('2');
    await expect(action).toBeDisabled();
    await dialog.getByRole('textbox', { name: /Para confirmar/ }).fill('3');
    await action.click();
    await expect(dialog.getByRole('status')).toContainText('Borrando 3 mensajes');
    await expect
      .poll(
        () =>
          sql(
            `SELECT count(*) FROM messages WHERE channel_id = ${dm.channelId} AND author_id = ${beto.id} AND deleted_at IS NULL`,
          ),
        { timeout: 20_000 },
      )
      .toBe('0');
    await panel.keyboard.press('Escape');
  });

  await test.step('the staff pauses the joins, and the owner can’t resume them', async () => {
    await panel.goto(`${ADMIN_PANEL}/servers/${server.id}`);
    await panel.getByRole('button', { name: 'Pausar las entradas' }).click();
    await panel.getByRole('menuitem', { name: 'Durante 1 hora' }).click();
    const dialog = panel.getByRole('dialog', { name: 'Pausar las entradas a Pausable' });
    await dialog.getByRole('textbox').fill('Raid en marcha, en la prueba.');
    await dialog.getByRole('button', { name: 'Pausar las entradas' }).click();
    await expect(panel.locator('[data-join-pause="staff"]')).toBeVisible();
    const resume = await ca.delete(`${API}/api/v1/guilds/${server.id}/join-pause`, {
      headers: { ...ORIGIN, cookie: ana.cookie },
    });
    expect(resume.status()).toBe(403);
    expect(((await resume.json()) as { code: number }).code).toBe(4063);
    await panel
      .locator('[data-join-pause="staff"]')
      .getByRole('button', { name: 'Reanudar las entradas' })
      .click();
    const resumeDialog = panel.getByRole('dialog', { name: 'Reanudar las entradas' });
    await resumeDialog.getByRole('textbox').fill('Pasó el raid.');
    await resumeDialog.getByRole('button', { name: 'Reanudar las entradas' }).click();
    await expect(panel.locator('[data-join-pause="off"]')).toBeVisible();
  });

  await test.step('the audit log, filtered by an action', async () => {
    await panel.goto(`${ADMIN_PANEL}/audit-log`);
    await panel.locator('[data-audit-filters] select').nth(1).selectOption('guild_joins_pause');
    const rows = panel.locator('[data-audit-row]');
    await expect(rows.first()).toBeVisible();
    for (const action of await rows.evaluateAll((els) =>
      els.map((el) => el.getAttribute('data-audit-row')),
    )) {
      expect(action).toBe('guild_joins_pause');
    }
  });

  await test.step('the banner: published, shown to everyone at once, closed in one browser', async () => {
    const page = await (await browser.newContext()).newPage();
    await signIn(page, ana);
    await page.goto('/messages');
    await expect(page.getByRole('button', { name: 'Ajustes' })).toBeVisible();

    await panel.goto(`${ADMIN_PANEL}/banners`);
    await panel.getByRole('button', { name: 'Banner nuevo' }).click();
    const editor = panel.locator('[data-banner-editor]');
    await editor.locator('textarea').first().fill('Maintenance tonight, from the e2e.');
    await editor.getByRole('button', { name: 'Añadir un idioma' }).click();
    await panel.getByRole('menuitem', { name: 'Español' }).click();
    await editor.locator('textarea').nth(1).fill('Mantenimiento esta noche, desde la prueba.');
    await panel.getByRole('button', { name: 'Publicar el banner' }).click();
    const row = panel.locator('[data-banner-row="live"]').first();
    await expect(row).toContainText('Maintenance tonight, from the e2e.');
    try {
      const banner = page.locator('[data-platform-banner]');
      await expect(banner).toContainText('Mantenimiento esta noche, desde la prueba.', {
        timeout: 5_000,
      });
      await banner.getByRole('button', { name: 'Cerrar el aviso' }).click();
      await expect(banner).toHaveCount(0);
      await page.reload();
      await expect(page.getByRole('button', { name: 'Ajustes' })).toBeVisible();
      await expect(page.locator('[data-platform-banner]')).toHaveCount(0);
    } finally {
      // Taken down, so the rest of the suite doesn't see it.
      await row.getByRole('button', { name: 'Retirar' }).click();
      await expect(panel.locator('[data-banner-row="live"]')).toHaveCount(0);
    }
  });
});
