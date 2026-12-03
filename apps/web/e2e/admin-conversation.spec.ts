import {
  ADMIN_PANEL,
  createStaffMember,
  signInToAdmin,
  sql,
  clearMessageLimits,
} from './utils/staff.js';
import { expect, request as apiRequest, test } from './utils/test.js';
import { API, ORIGIN, openDm, createUser, makeFriends } from './utils/users.js';

/**
 * The conversation with context in the admin panel (docs/09, staff panel): what it is about is
 * shown without an investigation (type, who's in it, linked to their pages); the content, only
 * with one, in reading order (latest at the bottom, "Load earlier" at the top without
 * jumps) and with images as thumbnails; how much time it has left is shown, it can be closed
 * (and is asked for again), and "Back" doesn't take you out of the panel even when entering
 * through a direct link.
 */

/** A real 1×1 PNG: the API looks at the bytes, not the extension. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

test('a conversation with its context, in reading order and with the investigation', async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const ca = await apiRequest.newContext();
  const cb = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  const beto = await createUser(cb, 'Beto');
  await makeFriends({ context: ca, user: ana }, { context: cb, user: beto });
  const dm = await openDm(ca, ana, [beto.id]);

  // 55 messages: more than one page (50), to load the earlier ones.
  for (let i = 1; i <= 55; i++) {
    if (i % 5 === 1) clearMessageLimits(dm.channelId, beto.id);
    const sent = await cb.post(`${API}/api/v1/channels/${dm.channelId}/messages`, {
      headers: { ...ORIGIN, cookie: beto.cookie },
      // The last one with Markdown: the panel shows it as the app does, not its markup.
      data: {
        content: i === 55 ? '**mensaje 55** con `código`' : `mensaje ${String(i)}`,
        nonce: `m${String(i)}`,
      },
    });
    expect(sent.ok()).toBe(true);
  }
  // And the last one, a photo from Ana: the app's way (request, upload, send).
  const requested = await ca.post(`${API}/api/v1/channels/${dm.channelId}/attachments`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: {
      filename: 'foto.png',
      contentType: 'image/png',
      sizeBytes: PNG.length,
      width: 1,
      height: 1,
    },
  });
  expect(requested.ok()).toBe(true);
  const { id: attachment, uploadUrl } = (await requested.json()) as {
    id: string;
    uploadUrl: string;
  };
  const upload = await ca.put(uploadUrl, { headers: { 'content-type': 'image/png' }, data: PNG });
  expect(upload.ok()).toBe(true);
  const withPhoto = await ca.post(`${API}/api/v1/channels/${dm.channelId}/messages`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { content: 'una foto', nonce: 'foto', attachmentIds: [attachment] },
  });
  expect(withPhoto.ok()).toBe(true);

  const mod = await createStaffMember(await apiRequest.newContext(), 'moderator', true);
  const staffId = () => sql(`SELECT id FROM users WHERE email = '${mod.email}'`);
  const panel = await (await browser.newContext()).newPage();
  await signInToAdmin(panel, mod);

  await test.step('the user page says whom they talk to, what type and when', async () => {
    await panel.goto(`${ADMIN_PANEL}/users/${beto.id}`);
    await panel.getByRole('tab', { name: /^Conversaciones/ }).click();
    const row = panel.getByRole('tabpanel').getByRole('listitem').filter({ hasText: 'Ana' });
    await expect(row.getByText('Mensaje directo')).toBeVisible();
    await expect(row.getByText(/^Último mensaje el /)).toBeVisible();
    await row.getByRole('link', { name: 'Investigar' }).click();
  });

  await test.step('the conversation says what it is, without an investigation', async () => {
    await expect(panel).toHaveURL(new RegExp(`/conversations/${dm.channelId}`));
    await expect(panel.getByText('Mensaje directo')).toBeVisible();
    await expect(panel.getByRole('heading', { level: 1 })).toHaveText(/^(Ana y Beto|Beto y Ana)$/);
    const participants = panel.getByRole('list', { name: 'Participantes' });
    await expect(participants.getByRole('link', { name: /Ana/ })).toHaveAttribute(
      'href',
      `/users/${ana.id}`,
    );
    await expect(participants.getByRole('link', { name: /Beto/ })).toHaveAttribute(
      'href',
      `/users/${beto.id}`,
    );
    await expect(
      panel.getByRole('heading', { name: 'Hace falta una investigación' }),
    ).toBeVisible();
    await expect(panel.getByRole('list', { name: 'Mensajes' })).toHaveCount(0);
    expect(
      sql(
        `SELECT count(*) FROM staff_audit_logs WHERE staff_id = ${staffId()} AND action = 'channel_view' AND target_id = ${dm.channelId}`,
      ),
    ).not.toBe('0');
  });

  const list = panel.getByRole('list', { name: 'Mensajes' });
  const box = panel.locator('div:has(> ul[aria-label="Mensajes"])');
  await test.step('with the investigation: how much is left and the latest at the bottom', async () => {
    await panel.getByLabel('Motivo de la investigación').fill('Revisar el acoso que se reportó');
    await panel.getByRole('button', { name: 'Abrir la investigación' }).click();
    const investigation = panel.getByRole('region', { name: 'Investigación' });
    await expect(investigation.getByText('Investigación abierta')).toBeVisible();
    await expect(investigation.getByText('Quedan 24 h')).toBeVisible();
    await expect(investigation.getByText('«Revisar el acoso que se reportó»')).toBeVisible();

    // In reading order: the most recent, last; the page brings the last 50.
    const rows = list.getByRole('listitem').filter({ has: panel.locator('time') });
    await expect(rows).toHaveCount(50);
    await expect(rows.last()).toContainText('una foto');
    await expect(rows.nth(48)).toContainText('mensaje 55');
    await expect(rows.nth(48).locator('strong')).toHaveText('mensaje 55');
    await expect(rows.nth(48).locator('code')).toHaveText('código');
    await expect(rows.nth(48)).not.toContainText('**');
    await expect(rows.first()).toContainText('mensaje 7');
    await expect(list.getByText('mensaje 6', { exact: true })).toHaveCount(0);

    // The photo, as a thumbnail, opens the original.
    const photo = rows.last().getByRole('img', { name: 'foto.png' });
    await expect(photo).toBeVisible();
    const link = rows.last().getByRole('link', { name: /foto\.png/ });
    await expect(link).toHaveAttribute('target', '_blank');
    expect(await link.getAttribute('href')).toBe(await photo.getAttribute('src'));

    // On opening, the latest is shown: the box is scrolled all the way down.
    await expect
      .poll(() => box.evaluate((e) => e.scrollHeight - e.scrollTop - e.clientHeight))
      .toBeLessThan(2);
  });

  await test.step('"Load earlier" at the top, without what was being read jumping', async () => {
    await box.evaluate((e) => {
      e.scrollTop = 0;
    });
    const beingRead = list.getByText('mensaje 7', { exact: true });
    const before = (await beingRead.boundingBox())?.y ?? 0;
    await panel.getByRole('button', { name: 'Cargar anteriores' }).click();
    await expect(list.getByText('mensaje 1', { exact: true })).toBeVisible();
    await expect(panel.getByText('Aquí empieza la conversación.')).toBeAttached();
    await expect(panel.getByRole('button', { name: 'Cargar anteriores' })).toHaveCount(0);
    const after = (await beingRead.boundingBox())?.y ?? 0;
    expect(Math.abs(after - before)).toBeLessThan(4);
    // And they're still in order: 1 to 55 and the photo.
    const texts = await list
      .getByRole('listitem')
      .filter({ has: panel.locator('time') })
      .locator('[data-message-text]')
      .allTextContents();
    expect(texts).toEqual([
      ...Array.from({ length: 54 }, (_, i) => `mensaje ${String(i + 1)}`),
      'mensaje 55 con código',
      'una foto',
    ]);
  });

  await test.step('"Back" goes back to the user page, also from a direct link', async () => {
    await panel.getByRole('link', { name: 'Volver' }).click();
    await expect(panel).toHaveURL(`${ADMIN_PANEL}/users/${beto.id}`);

    // With no history inside the panel: the link leads to the page you came from…
    const direct = await (
      await browser.newContext({ storageState: await panel.context().storageState() })
    ).newPage();
    // A 0.0.20 bookmark, in Spanish: it leads to the same page (lib/old-routes.ts).
    await direct.goto(`${ADMIN_PANEL}/usuarios/${beto.id}?filtro=conectados`);
    await expect(direct).toHaveURL(`${ADMIN_PANEL}/users/${beto.id}?filter=online`);
    await direct.getByRole('tab', { name: /^Conversaciones/ }).click();
    const href = await direct
      .getByRole('tabpanel')
      .getByRole('link', { name: 'Investigar' })
      .getAttribute('href');
    await direct.goto(`${ADMIN_PANEL}${href ?? ''}`);
    await direct.getByRole('link', { name: 'Volver' }).click();
    await expect(direct).toHaveURL(`${ADMIN_PANEL}/users/${beto.id}`);
    // …and without knowing where from, to the overview, never outside the panel.
    await direct.goto(`${ADMIN_PANEL}/conversations/${dm.channelId}`);
    await expect(direct.getByRole('link', { name: 'Volver' })).toHaveAttribute('href', '/');
    await direct.context().close();
  });

  await test.step('closing the investigation asks for it again', async () => {
    await panel.goto(`${ADMIN_PANEL}/conversations/${dm.channelId}`);
    await panel.getByRole('button', { name: 'Cerrar investigación' }).click();
    const dialog = panel.getByRole('dialog', { name: 'Cerrar la investigación' });
    await dialog.getByRole('button', { name: 'Cerrar investigación' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(
      panel.getByRole('heading', { name: 'Hace falta una investigación' }),
    ).toBeVisible();
    await expect(panel.getByRole('list', { name: 'Mensajes' })).toHaveCount(0);
    const direct = await panel.request.get(
      `${API}/api/admin/v1/channels/${dm.channelId}/messages`,
      { headers: { origin: ADMIN_PANEL } },
    );
    expect(direct.status()).toBe(403);
    expect(
      sql(
        `SELECT count(*) FROM staff_audit_logs WHERE staff_id = ${staffId()} AND action = 'investigation_close' AND target_id = ${dm.channelId}`,
      ),
    ).toBe('1');
  });
});

/**
 * How many reports are open, the same everywhere: the sidebar badge, the "Overview" card, the
 * "Open" tab and "N of M" in the queue. The queue brings the 200 most urgent (the list
 * keeps its LIMIT); the count goes apart. It said 200 while the badge said 217.
 */
test('the open reports count is the real one everywhere, also past the 200 of the queue', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const ca = await apiRequest.newContext();
  const cb = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  const beto = await createUser(cb, 'Beto');
  await makeFriends({ context: ca, user: ana }, { context: cb, user: beto });
  const dm = await openDm(ca, ana, [beto.id]);
  const sent = await cb.post(`${API}/api/v1/channels/${dm.channelId}/messages`, {
    headers: { ...ORIGIN, cookie: beto.cookie },
    data: { content: 'un mensaje feo', nonce: 'feo' },
  });
  const { id: messageId } = (await sent.json()) as { id: string };
  const reported = await ca.post(`${API}/api/v1/reports`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { targetType: 'message', messageId, reason: 'spam', comment: 'Copias para contar' },
  });
  expect(reported.ok()).toBe(true);
  const reportId = sql(`SELECT id FROM reports WHERE message_id = ${messageId}`);
  // Past the cap, with copies of this one (and only these are removed at the end).
  const open = Number(sql("SELECT count(*) FROM reports WHERE status = 'open'"));
  const copies = Math.max(0, 205 - open);
  if (copies > 0) {
    sql(
      `INSERT INTO reports (id, reporter_id, target_type, target_user_id, channel_id, message_id, reason, priority, comment, status, snapshot) ` +
        `SELECT id + g, reporter_id, target_type, target_user_id, channel_id, message_id, reason, priority, comment, status, snapshot ` +
        `FROM reports, generate_series(1, ${String(copies)}) g WHERE id = ${reportId}`,
    );
  }

  try {
    const total = Number(sql("SELECT count(*) FROM reports WHERE status = 'open'"));
    expect(total).toBeGreaterThan(200);
    const shown = new Intl.NumberFormat('es').format(total);

    const mod = await createStaffMember(await apiRequest.newContext(), 'moderator', true);
    const panel = await (await browser.newContext()).newPage();
    await signInToAdmin(panel, mod);
    const nav = panel.getByRole('navigation', { name: 'Secciones' });
    await expect(nav.getByRole('link', { name: /^Reportes/ })).toContainText(shown);

    await panel.goto(`${ADMIN_PANEL}/reports`);
    await expect(panel.getByRole('tab', { name: /^Abiertos/ })).toHaveText(`Abiertos${shown}`);
    // The first of the queue opens, and it says out of how many.
    await expect(panel.getByText(`1 de ${shown}`)).toBeVisible();
    // And the queue says it brings the most urgent ones, not all.
    await expect(panel.getByText(`Aquí están los 200 más urgentes de ${shown}.`)).toBeVisible();
  } finally {
    sql(`DELETE FROM reports WHERE message_id = ${messageId}`);
  }
});
