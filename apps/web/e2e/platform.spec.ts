import { execSync } from 'node:child_process';

import { fillDecision } from './utils/decisions.js';
import { ADMIN_PANEL, totpCode, createStaffMember, sql } from './utils/staff.js';
import { expect, request as apiRequest, test, type Page } from './utils/test.js';
import { API, ORIGIN, openDm, createUser, makeFriends, signIn } from './utils/users.js';
import { callApi, continuousNoise } from './utils/voice.js';

const VALKEY_DB = process.env['E2E_VALKEY_DB'] ?? '0';

/**
 * Phase 6 acceptance criterion (docs/07-roadmap.md), end to end: a DM message is reported from
 * the app, staff see it in the admin panel with its context but not the rest of the DM without
 * an investigation, and banning the author takes them out of the app and of voice in less than
 * 5 s. Everything stays in the log, which can't be touched.
 */
test.use({
  launchOptions: {
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${continuousNoise()}`,
    ],
  },
  permissions: ['microphone'],
});

async function openAdminPanel(page: Page, email: string, password: string, secret: string | null) {
  await page.goto(`${ADMIN_PANEL}/sign-in`);
  await page.getByLabel('Usuario o correo').fill(email);
  await page.getByLabel('Contraseña').fill(password);
  await page.getByRole('button', { name: 'Continuar' }).click();
  if (secret === null) return;
  await page.getByLabel('Código de verificación').fill(totpCode(secret));
  await page.getByRole('button', { name: 'Entrar' }).click();
}

test('report, review and ban: phase 6 end to end', async ({ browser }) => {
  test.setTimeout(120_000);

  const ca = await apiRequest.newContext();
  const cb = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  const beto = await createUser(cb, 'Beto');
  await makeFriends({ context: ca, user: ana }, { context: cb, user: beto });
  const dm = await openDm(ca, ana, [beto.id]);

  // A server with voice, to check that the ban also takes him out of there.
  // Creating servers is for registered accounts: Ana claims hers.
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
  await cb.patch(`${API}/api/v1/users/@me/settings`, {
    headers: { ...ORIGIN, cookie: beto.cookie },
    data: { noiseSuppression: false },
  });
  const server = await callApi(ca, ana, 'POST', '/api/v1/guilds', { name: 'Con voz' });
  const general = server.channels[0]?.id ?? '';
  await callApi(ca, ana, 'POST', `/api/v1/guilds/${server.id}/channels`, {
    type: 'voice',
    name: 'Charla',
  });
  const { code } = await callApi(ca, ana, 'POST', `/api/v1/channels/${general}/invites`, {});
  await callApi(cb, beto, 'POST', `/api/v1/invites/${code}`);

  // Context and the bad message. Five every five seconds is the writing limit.
  // With Markdown and a timestamp: the panel shows them as the app does, not their markup.
  const inThreeDays = Math.floor(Date.now() / 1000) + 3 * 86_400 + 600;
  for (const text of [
    'hola',
    '¿qué tal?',
    'oye',
    `**contesta** antes de <t:${String(inThreeDays)}:R>`,
  ]) {
    await callApi(cb, beto, 'POST', `/api/v1/channels/${dm.channelId}/messages`, { content: text });
  }
  await new Promise((r) => setTimeout(r, 5_500));
  await callApi(cb, beto, 'POST', `/api/v1/channels/${dm.channelId}/messages`, {
    content: 'sé dónde vives',
  });

  const anaPage = await (await browser.newContext()).newPage();
  const betoPage = await (await browser.newContext({ permissions: ['microphone'] })).newPage();
  const panel = await (await browser.newContext()).newPage();
  await signIn(anaPage, ana);
  await signIn(betoPage, beto);

  await test.step("without 2FA you can't get into the admin panel", async () => {
    const without = await createStaffMember(await apiRequest.newContext(), 'moderator', false);
    const page = await (await browser.newContext()).newPage();
    await openAdminPanel(page, without.email, without.password, null);
    await expect(page).toHaveURL(/\/two-factor$/);
    await expect(page.getByRole('link', { name: /^Reportes/ })).toHaveCount(0);
    await page.context().close();
  });

  const mod = await createStaffMember(await apiRequest.newContext(), 'moderator', true);
  await test.step('the moderator signs in with her code and opens the queue', async () => {
    await openAdminPanel(panel, mod.email, mod.password, mod.secret);
    await panel
      .getByRole('navigation', { name: 'Secciones' })
      .getByRole('link', { name: /^Reportes/ })
      .click();
    await expect(panel.getByRole('heading', { name: 'Reportes' })).toBeVisible();
  });

  await test.step('Beto is in voice', async () => {
    await betoPage.goto(`/servers/${server.id}/${general}`);
    await betoPage.getByRole('button', { name: /^Charla, canal de voz/ }).click();
    await expect(betoPage.getByText('Voz conectada')).toBeVisible({ timeout: 15_000 });
  });

  let reportedAt = 0;
  await test.step('Ana reports the message from the DM, and blocks him', async () => {
    await anaPage.goto(`/messages/${dm.channelId}`);
    const row = anaPage.getByRole('article').filter({ hasText: 'sé dónde vives' });
    const moreActions = anaPage.getByRole('button', { name: 'Más acciones' });
    // The list settles at the bottom after painting: a hover too early lands on a row that
    // then moves and the bar doesn't show. It's repeated until it shows.
    // And before each attempt the mouse leaves: if the row is repainted under a still mouse,
    // `mouseenter` doesn't reach it and repeating the hover on the same spot doesn't help.
    await expect(async () => {
      await anaPage.mouse.move(0, 0);
      await row.hover();
      await expect(moreActions).toBeVisible({ timeout: 1000 });
    }).toPass({ timeout: 15_000 });
    await moreActions.click();
    await anaPage.getByRole('menuitem', { name: 'Reportar mensaje' }).click();

    const form = anaPage.getByRole('form', { name: 'Reportar el mensaje' });
    const block = form.getByRole('checkbox', { name: /Bloquear también a Beto/ });
    await expect(block).not.toBeChecked();
    // With harassment, block comes ticked: it's what's almost always wanted.
    await form.getByText('Acoso o amenazas').click();
    await expect(block).toBeChecked();
    await form.getByLabel('Algo más (opcional)').fill(`Me amenaza ${suffix}`);
    await form.getByRole('button', { name: 'Enviar el reporte' }).click();
    reportedAt = Date.now();

    await expect(anaPage.getByText('Has bloqueado a')).toBeVisible();
    await anaPage.getByRole('button', { name: 'Hecho' }).click();
  });

  await test.step('the moderator sees it in the queue in less than 5 s', async () => {
    // The panel has no gateway: the queue is requested on opening it, on coming back to the
    // tab or on reloading. What's measured is from the report sent to seeing it in the queue,
    // so this goes right after it: Blocked, in Ana's tab, went in between and ate the 5 s in CI.
    await panel.reload();
    const row = panel
      .getByRole('list', { name: 'Reportes' })
      .getByRole('link')
      .filter({ hasText: `Me amenaza ${suffix}` });
    await expect(row).toBeVisible({ timeout: 5_000 });
    expect(Date.now() - reportedAt).toBeLessThan(5_000);
    await row.first().click();
  });

  await test.step('Beto shows in Blocked, and is unblocked from there', async () => {
    await anaPage.goto('/messages');
    await anaPage.getByRole('tab', { name: 'Bloqueados' }).click();
    const row = anaPage.getByRole('tabpanel').getByRole('listitem').filter({ hasText: 'Beto' });
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: 'Desbloquear' }).click();
    await expect(anaPage.getByRole('heading', { name: 'No has bloqueado a nadie' })).toBeVisible();
  });

  await test.step('she sees the message and its context, not the rest of the DM', async () => {
    await expect(panel.getByText('sé dónde vives')).toBeVisible();
    await expect(panel.locator('strong', { hasText: 'contesta' })).toBeVisible();
    await expect(panel.locator('time', { hasText: 'dentro de 3 días' })).toBeVisible();
    await expect(panel.getByText('**contesta**')).toHaveCount(0);
    await expect(panel.getByText(/<t:\d+/)).toHaveCount(0);
    await expect(panel.getByRole('article').getByText(`Me amenaza ${suffix}`)).toBeVisible();

    await panel.getByRole('link', { name: 'Ver más de la conversación' }).click();
    await expect(
      panel.getByRole('heading', { name: 'Hace falta una investigación' }),
    ).toBeVisible();
    await expect(panel.getByRole('list', { name: 'Mensajes' })).toHaveCount(0);
    // Not even asking the API for it by hand.
    const direct = await panel.request.get(
      `${API}/api/admin/v1/channels/${dm.channelId}/messages`,
      { headers: { origin: ADMIN_PANEL } },
    );
    expect(direct.status()).toBe(403);
    await panel.goBack();
  });

  await test.step('banning Beto takes him out of the app and of voice in less than 5 s', async () => {
    await panel.getByRole('button', { name: 'Decidir sobre Beto' }).click();
    const dialog = panel.getByRole('dialog', { name: 'Decidir sobre Beto' });
    await fillDecision(dialog, {
      reason: 'Amenazas',
      type: 'Expulsar',
      statement: 'Amenazas por mensaje directo.',
      internalNote: 'Amenazas a Ana por mensaje directo.',
    });
    const start = Date.now();
    await dialog.locator('[data-decide]').click();

    await expect(
      betoPage.getByRole('heading', { name: 'Your account has been closed' }),
    ).toBeVisible({ timeout: 5_000 });
    expect(Date.now() - start).toBeLessThan(5_000);
    await expect(betoPage.getByText('Amenazas por mensaje directo.')).toBeVisible();

    // Out of voice: neither in the server's voice state nor connected to the room.
    expect(
      // In the Valkey database of the stack under test (utils/staff.ts), not always db 0.
      execSync(`docker exec klang-valkey valkey-cli -n ${VALKEY_DB} get voice:user:${beto.id}`, {
        encoding: 'utf8',
      }).trim(),
    ).toBe('');
    await expect(betoPage.getByText('Voz conectada')).toHaveCount(0);
  });

  await test.step("deciding leaves the report's closing open, with the outcome proposed", async () => {
    const closing = panel.locator('[data-report-closing]');
    await expect(closing).toBeVisible();
    await expect(closing.getByRole('button', { name: 'Restricción', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(
      panel
        .getByLabel('Sanciones puestas desde este reporte')
        .getByText('Expulsión de la plataforma'),
    ).toBeVisible();
    await closing.getByPlaceholder('Qué se hizo y por qué.').fill('Expulsado por amenazas.');
    await closing.getByRole('button', { name: 'Cerrar e ir al siguiente' }).click();
    await expect(closing).toHaveCount(0);
  });

  await test.step("he can't get back in, and can appeal once", async () => {
    await betoPage.reload();
    await expect(
      betoPage.getByRole('heading', { name: 'Your account has been closed' }),
    ).toBeVisible();
    await betoPage.getByLabel(/Puedes recurrir una vez/).fill('Fue un malentendido, de verdad.');
    await betoPage.getByRole('button', { name: 'Enviar el recurso' }).click();
    await expect(betoPage.getByText('Has recurrido esta decisión.')).toBeVisible();
  });

  await test.step('every step is in the log, which nobody can touch', () => {
    const staffId = sql(`SELECT id FROM users WHERE email = '${mod.email}'`);
    const actions = sql(
      `SELECT string_agg(DISTINCT action::text, ',') FROM staff_audit_logs WHERE staff_id = ${staffId}`,
    ).split(',');
    for (const action of ['login', 'report_view', 'sanction_create', 'report_resolve']) {
      expect(actions).toContain(action);
    }
    // Not even as the tables' owner: a trigger in the database prevents it.
    expect(() => sql(`DELETE FROM staff_audit_logs WHERE staff_id = ${staffId}`)).toThrow(
      /append-only/,
    );
    expect(() =>
      sql(`UPDATE staff_audit_logs SET reason = 'nada' WHERE staff_id = ${staffId}`),
    ).toThrow(/append-only/);
  });
});
