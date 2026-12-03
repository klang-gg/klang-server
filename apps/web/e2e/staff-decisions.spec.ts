import { confirmDecision, fillDecision } from './utils/decisions.js';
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

/**
 * The staff decisions of 0.0.22 end to end (docs/18; docs/02, staff decisions): deciding from a
 * report with a catalog reason and the notice's preview, what the person gets (the notice over
 * the app, the limit explained in place and enforced by the API, lifted live), removing content
 * with its light notice and the appeal once, Settings › Account › Staff decisions, and a
 * restricted reason with its confirmations and its neutral notice.
 */

async function report(
  ctx: APIRequestContext,
  who: TestUser,
  messageId: string,
  reason: string,
): Promise<string> {
  const response = await ctx.post(`${API}/api/v1/reports`, {
    headers: { ...ORIGIN, cookie: who.cookie },
    data: { targetType: 'message', messageId, reason, comment: 'Desde la prueba' },
  });
  expect(response.ok()).toBe(true);
  return sql(
    `SELECT id FROM reports WHERE message_id = ${messageId} AND reporter_id = ${who.id} ORDER BY id DESC LIMIT 1`,
  );
}

async function send(ctx: APIRequestContext, who: TestUser, channelId: string, content: string) {
  const response = await ctx.post(`${API}/api/v1/channels/${channelId}/messages`, {
    headers: { ...ORIGIN, cookie: who.cookie },
    data: { content },
  });
  return {
    status: response.status(),
    body: (await response.json()) as { id: string; code?: number },
  };
}

test('a protected limit from a report: notice, enforced in the web and the API, and lifted', async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const ca = await apiRequest.newContext();
  const cb = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  const beto = await createUser(cb, 'Beto');
  await makeFriends({ context: ca, user: ana }, { context: cb, user: beto });
  const dm = await openDm(ca, ana, [beto.id]);
  const bad = await send(cb, beto, dm.channelId, 'nadie te quiere aquí');
  const reportId = await report(ca, ana, bad.body.id, 'harassment');

  const betoPage = await (await browser.newContext()).newPage();
  await signIn(betoPage, beto);
  await betoPage.goto(`/messages/${dm.channelId}`);
  await expect(betoPage.getByText('nadie te quiere aquí')).toBeVisible();

  const mod = await createStaffMember(await apiRequest.newContext(), 'moderator', true);
  const panel = await (await browser.newContext()).newPage();
  await signInToAdmin(panel, mod);

  await test.step('the moderator decides from the report, with the notice in front', async () => {
    await panel.goto(`${ADMIN_PANEL}/reports/${reportId}`);
    await panel.getByRole('button', { name: 'Decidir sobre Beto' }).click();
    const dialog = panel.getByRole('dialog', { name: 'Decidir sobre Beto' });
    // Suggested by the report, protected, and said.
    await expect(dialog.locator('[data-reason-chosen="harassment"]')).toBeVisible();
    await expect(dialog.locator('[data-treatment-help="protected"]')).toBeVisible();
    await fillDecision(dialog, {
      reason: 'Acoso',
      type: 'Limitar funciones',
      duration: '1 semana',
      limits: ['Mensajes directos', 'Solicitudes de amistad'],
      statement: 'Deja de escribir a quien no quiere hablar contigo.',
      internalNote: 'Segundo reporte por lo mismo: límite de una semana.',
    });
    const notice = dialog.locator('[data-decision-notice]');
    await expect(notice).toContainText('We’ve limited some features of your account');
    // Protected: the month, never the channel.
    await expect(notice.locator('[data-notice-section="facts"]')).toContainText('a direct message');
    await expect(dialog.locator('[data-decide]')).toHaveText('Limitar funciones');
    await confirmDecision(dialog);
  });

  await test.step('Beto gets the notice at once, and the DM is closed to him', async () => {
    const notice = betoPage.getByRole('dialog', { name: 'Una decisión del equipo de Klang' });
    await expect(notice).toBeVisible({ timeout: 5_000 });
    await expect(notice).toContainText('We’ve limited some features of your account');
    await expect(notice).toContainText('Deja de escribir a quien no quiere hablar contigo.');
    await betoPage.keyboard.press('Escape');
    await expect(betoPage.locator('[data-feature-limited="direct_messages"]')).toBeVisible();
    await expect(betoPage.locator('[data-feature-limited="direct_messages"]')).toContainText(
      'No puedes escribir en mensajes directos',
    );
    // "View the decision" opens the same notice again.
    await betoPage.getByRole('button', { name: 'Ver la decisión' }).click();
    await expect(notice).toContainText('We’ve limited some features of your account');
    await betoPage.keyboard.press('Escape');
  });

  await test.step('the API says no too: writing in the DM and asking for friendship', async () => {
    const blocked = await send(cb, beto, dm.channelId, 'otra vez');
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe(3009);
    await betoPage.goto('/messages');
    await betoPage.getByRole('tab', { name: 'Añadir amigo' }).click();
    await expect(betoPage.locator('[data-feature-limited="friend_requests"]')).toBeVisible();
  });

  await test.step('the report closes with the outcome its decision proposes', async () => {
    const closing = panel.locator('[data-report-closing]');
    await expect(closing).toBeVisible();
    await expect(closing.getByRole('button', { name: 'Restricción', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await closing.getByPlaceholder('Opcional').fill('Gracias por avisar: hemos tomado medidas.');
    await closing.getByPlaceholder('Qué se hizo y por qué.').fill('Límite de MD y solicitudes.');
    await closing.getByRole('button', { name: 'Cerrar e ir al siguiente' }).click();
    await expect
      .poll(() => sql(`SELECT outcome FROM reports WHERE id = ${reportId}`))
      .toBe('restriction');
    expect(sql(`SELECT public_comment FROM reports WHERE id = ${reportId}`)).toBe(
      'Gracias por avisar: hemos tomado medidas.',
    );
  });

  await test.step('lifting it gives Beto the DM back, live', async () => {
    await betoPage.goto(`/messages/${dm.channelId}`);
    await expect(betoPage.locator('[data-feature-limited="direct_messages"]')).toBeVisible();
    await panel.goto(`${ADMIN_PANEL}/users/${beto.id}`);
    await panel.locator('[data-decision-row="feature_limit"]').click();
    await panel.getByRole('button', { name: 'Levantar la decisión' }).click();
    await expect(betoPage.locator('[data-feature-limited="direct_messages"]')).toHaveCount(0, {
      timeout: 5_000,
    });
    // The lifted notice, on top of the same one.
    const notice = betoPage.getByRole('dialog', { name: 'Una decisión del equipo de Klang' });
    await expect(notice.locator('[data-notice-lifted]')).toBeVisible({ timeout: 5_000 });
    await betoPage.keyboard.press('Escape');
    expect((await send(cb, beto, dm.channelId, 'perdón')).status).toBe(201);
  });
});

test('removing messages: the light notice, the tombstone, appealing once and Settings', async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const ca = await apiRequest.newContext();
  const cb = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  const beto = await createUser(cb, 'Beto');
  await makeFriends({ context: ca, user: ana }, { context: cb, user: beto });
  const dm = await openDm(ca, ana, [beto.id]);
  const bad = await send(cb, beto, dm.channelId, 'compra seguidores en mi web');
  const reportId = await report(ca, ana, bad.body.id, 'spam');

  const betoPage = await (await browser.newContext()).newPage();
  await signIn(betoPage, beto);
  await betoPage.goto(`/messages/${dm.channelId}`);
  await expect(betoPage.getByText('compra seguidores en mi web')).toBeVisible();

  const mod = await createStaffMember(await apiRequest.newContext(), 'moderator', true);
  const panel = await (await browser.newContext()).newPage();
  await signInToAdmin(panel, mod);

  await test.step('the moderator removes the reported message, with its reason', async () => {
    await panel.goto(`${ADMIN_PANEL}/reports/${reportId}`);
    await panel.locator('[data-remove-messages]').click();
    const dialog = panel.getByRole('dialog', { name: /^Quitar el mensaje de Beto/ });
    await fillDecision(dialog, { reason: 'Spam', internalNote: 'Enlace de spam en un MD.' });
    await expect(dialog.locator('[data-decision-notice]')).toContainText(
      'We’ve removed one of your messages',
    );
    await confirmDecision(dialog);
  });

  await test.step('Beto gets the light notice and the message goes', async () => {
    const notice = betoPage.getByRole('dialog', { name: 'Una decisión del equipo de Klang' });
    await expect(notice).toContainText('We’ve removed one of your messages', { timeout: 5_000 });
    await expect(betoPage.getByText('compra seguidores en mi web')).toHaveCount(0);
    await notice.getByRole('textbox').fill('Era un enlace a mi tienda de verdad, no spam.');
    await notice.getByRole('button', { name: 'Enviar el recurso' }).click();
    await expect(notice.locator('[data-appealed]')).toBeVisible();
    await betoPage.keyboard.press('Escape');
    // The appeal is in the queue, once.
    await expect
      .poll(() =>
        sql(
          `SELECT count(*) FROM reports WHERE target_type = 'appeal' AND reporter_id = ${beto.id}`,
        ),
      )
      .toBe('1');
  });

  await test.step('Settings › Account lists it, appealed, and it opens without the form', async () => {
    await betoPage.getByRole('button', { name: 'Ajustes' }).click();
    await betoPage.getByRole('tab', { name: 'Cuenta' }).click();
    const list = betoPage.locator('[data-staff-decisions]');
    const row = list.locator('[data-decision-row="content_removal"]');
    await expect(row).toContainText('We’ve removed one of your messages');
    await expect(row).toContainText('Recurrida');
    await row.click();
    const notice = betoPage.getByRole('dialog', { name: 'Una decisión del equipo de Klang' });
    await expect(notice.locator('[data-appealed]')).toBeVisible();
    await expect(notice.getByRole('button', { name: 'Enviar el recurso' })).toHaveCount(0);
    // And the API refuses a second appeal.
    const decision = sql(
      `SELECT id FROM platform_sanctions WHERE notice_recipient_id = ${beto.id} AND type::text = 'content_removal' ORDER BY id DESC LIMIT 1`,
    );
    const again = await cb.post(`${API}/api/v1/users/@me/decisions/${decision}/appeal`, {
      headers: { ...ORIGIN, cookie: beto.cookie },
      data: { text: 'Otra vez, por si acaso no lo leísteis.' },
    });
    expect(again.ok()).toBe(false);
  });
});

test('a restricted reason: only what it allows, the confirmations and a neutral notice', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const ca = await apiRequest.newContext();
  const cb = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  const beto = await createUser(cb, 'Beto');
  await makeFriends({ context: ca, user: ana }, { context: cb, user: beto });
  const dm = await openDm(ca, ana, [beto.id]);
  const bad = await send(cb, beto, dm.channelId, 'contenido inaceptable');
  const reportId = await report(ca, ana, bad.body.id, 'child_safety');

  const betoPage = await (await browser.newContext()).newPage();
  await signIn(betoPage, beto);
  await betoPage.goto('/messages');

  const mod = await createStaffMember(await apiRequest.newContext(), 'moderator', true);
  const panel = await (await browser.newContext()).newPage();
  await signInToAdmin(panel, mod);
  await panel.goto(`${ADMIN_PANEL}/reports/${reportId}`);
  await panel.getByRole('button', { name: 'Decidir sobre Beto' }).click();
  const dialog = panel.getByRole('dialog', { name: 'Decidir sobre Beto' });

  await test.step('restricted: warning and limits off, the note gone, confirm first', async () => {
    await expect(dialog.locator('[data-reason-chosen="child_sexual_content"]')).toBeVisible();
    await expect(dialog.locator('[data-restricted-checks]')).toBeVisible();
    const what = dialog.getByRole('group', { name: 'Qué' });
    await expect(what.getByRole('button', { name: 'Aviso', exact: true })).toBeDisabled();
    await expect(
      what.getByRole('button', { name: 'Limitar funciones', exact: true }),
    ).toBeDisabled();
    await expect(dialog.getByText('Las decisiones restringidas no llevan nota.')).toBeVisible();
    await dialog
      .getByRole('textbox', { name: 'Nota interna', exact: true })
      .fill('Material denunciado a la línea de INHOPE.');
    // Without the two confirmations it can't be done, and the footer says what's missing.
    await expect(dialog.locator('[data-decide]')).toBeDisabled();
    await expect(dialog.getByText('Confirma que la prueba está guardada.')).toBeVisible();
    await fillDecision(dialog, {
      reason: 'Contenido sexual con menores',
      type: 'Expulsar',
      internalNote: 'Material denunciado a la línea de INHOPE.',
      restricted: { authority: 'Hecho', reference: 'INHOPE-E2E-1' },
    });
  });

  await test.step('the notice is neutral: the terms, no facts, no note', async () => {
    const notice = dialog.locator('[data-decision-notice]');
    await expect(notice).toContainText('Your account has been closed');
    await expect(notice.locator('[data-notice-section="facts"]')).toHaveCount(0);
    await expect(notice.locator('[data-notice-section="statement"]')).toHaveCount(0);
    await expect(notice.getByRole('link')).toHaveAttribute('href', /\/legal\/terms$/);
    await confirmDecision(dialog);
    await expect(betoPage.locator('[data-sanction-screen="ban"]')).toBeVisible({ timeout: 5_000 });
    expect(
      sql(
        `SELECT evidence_preserved::text || ' ' || authority_notice::text || ' ' || authority_reference FROM platform_sanctions WHERE user_id = ${beto.id} AND type = 'ban'`,
      ),
    ).toBe('true sent INHOPE-E2E-1');
  });
});
