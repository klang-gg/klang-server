import { ADMIN_PANEL, createStaffMember } from './utils/staff.js';
import { expect, request as apiRequest, test, type Page } from './utils/test.js';
import { API, ORIGIN, createUser, signIn } from './utils/users.js';
import { callApi } from './utils/voice.js';

/**
 * The inbox's notifications and staff warnings (docs/00, October 2026; the inbox, docs/08):
 * what's for you arrives right away,
 * leads to its place and is marked read when seen; a staff warning takes over the app until
 * it's acknowledged, even if you were offline when it arrived.
 */
// The inbox's button, at the top right (docs/08, the top bar and the inbox); it opens on
// "Notifications" when something is unread.
const bell = (page: Page) => page.getByRole('button', { name: /^Bandeja de entrada/ });
// `1 notificación nueva`, `3 notificaciones nuevas`.
const badge = (page: Page) => page.getByLabel(/(notificación nueva|notificaciones nuevas)$/);
const panel = (page: Page) => page.getByRole('dialog', { name: 'Bandeja de entrada' });

test('requests, mentions and replies reach the inbox and lead to their place', async ({
  browser,
}) => {
  const ca = await apiRequest.newContext();
  const cl = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');

  const anaPage = await (await browser.newContext()).newPage();
  const luisPage = await (await browser.newContext()).newPage();
  await signIn(anaPage, ana);
  await signIn(luisPage, luis);
  await anaPage.goto('/messages');
  await luisPage.goto('/messages');
  await expect(bell(anaPage)).toBeVisible();

  await test.step('a request is answered from the inbox', async () => {
    await callApi(cl, luis, 'POST', '/api/v1/users/@me/relationships', { username: ana.username });
    await expect(badge(anaPage)).toHaveText('1');
    await bell(anaPage).click();
    const row = panel(anaPage)
      .getByRole('listitem')
      .filter({ hasText: 'Luis quiere ser tu amigo' });
    await row.getByRole('button', { name: 'Aceptar' }).click();
    // Answered, it's no longer pending: no buttons and no badge.
    await expect(row.getByRole('button', { name: 'Aceptar' })).toHaveCount(0);
    await expect(badge(anaPage)).toHaveCount(0);
    await anaPage.keyboard.press('Escape');

    await expect(badge(luisPage)).toHaveText('1');
    await bell(luisPage).click();
    await expect(
      panel(luisPage).getByText('Ana ha aceptado tu solicitud de amistad'),
    ).toBeVisible();
    await panel(luisPage).getByRole('button', { name: 'Marcar todo como leído' }).click();
    await expect(badge(luisPage)).toHaveCount(0);
    await luisPage.keyboard.press('Escape');
  });

  const { channelId } = (await (
    await cl.post(`${API}/api/v1/users/@me/channels`, {
      headers: { ...ORIGIN, cookie: luis.cookie },
      data: { recipientIds: [ana.id] },
    })
  ).json()) as { channelId: string };

  await test.step('a mention leads to the message, and seeing it leaves it read', async () => {
    const mention = await callApi(cl, luis, 'POST', `/api/v1/channels/${channelId}/messages`, {
      content: `<@${ana.id}> mira esto`,
    });
    await expect(badge(anaPage)).toHaveText('1');
    await bell(anaPage).click();
    const row = panel(anaPage).getByRole('listitem').filter({ hasText: 'Luis te ha mencionado' });
    // The excerpt's mention reads with her name, not with the id.
    await expect(row).toContainText('@Ana mira esto');
    await row.getByRole('button', { name: /Luis te ha mencionado/ }).click();

    await expect(anaPage).toHaveURL(new RegExp(`/messages/${channelId}$`));
    await expect(anaPage.locator(`article[data-message-id="${mention.id}"]`)).toBeInViewport();
    await expect(badge(anaPage)).toHaveCount(0);
  });

  await test.step('with the conversation open, the mention counts as seen', async () => {
    await callApi(cl, luis, 'POST', `/api/v1/channels/${channelId}/messages`, {
      content: `<@${ana.id}> ¿estás?`,
    });
    await expect(anaPage.getByRole('article').filter({ hasText: '¿estás?' })).toBeVisible();
    // It may peek out for an instant: what matters is that it doesn't stay.
    await expect(badge(anaPage)).toHaveCount(0, { timeout: 5_000 });
  });

  await test.step('a reply notifies whoever wrote the original', async () => {
    const original = await callApi(cl, luis, 'POST', `/api/v1/channels/${channelId}/messages`, {
      content: 'una pregunta',
    });
    await callApi(ca, ana, 'POST', `/api/v1/channels/${channelId}/messages`, {
      content: 'la respuesta',
      replyToId: original.id,
    });
    await expect(badge(luisPage)).toHaveText('1');
    await bell(luisPage).click();
    await expect(
      panel(luisPage).getByRole('listitem').filter({ hasText: 'Ana ha respondido a tu mensaje' }),
    ).toContainText('la respuesta');
  });
});

test('a staff warning takes over the app until acknowledged, also when coming back', async ({
  browser,
}) => {
  const ca = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  const staff = await apiRequest.newContext();
  await createStaffMember(staff, 'moderator', true);
  const warn = async (reason: string) => {
    const r = await staff.post(`${API}/api/admin/v1/sanctions`, {
      headers: { origin: ADMIN_PANEL, 'content-type': 'application/json' },
      // From 0.0.22 a decision (docs/09): a catalog code, the note she reads (`statement`) and
      // the internal one.
      data: {
        type: 'warning',
        userId: ana.id,
        reasonCode: 'harassment',
        statement: reason,
        internalNote: 'E2E: a warning to acknowledge',
      },
    });
    expect(r.status()).toBe(201);
  };

  // Offline: the warning waits for her.
  await warn('Has insultado a otra persona en #general.');

  const page = await (await browser.newContext()).newPage();
  await signIn(page, ana);
  await page.goto('/messages');

  const warning = // Named after the notice's title, in her language (English: she never chose another one).
    page.getByRole('alertdialog', { name: 'A warning from the Klang team' });
  await test.step("on entering, the warning is in front and can't be skipped", async () => {
    await expect(warning).toBeVisible();
    await expect(warning).toContainText('Has insultado a otra persona en #general.');
    await page.keyboard.press('Escape');
    await expect(warning).toBeVisible();
    const proceed = warning.getByRole('button', { name: 'Continuar' });
    await expect(proceed).toBeDisabled();
    await warning.getByLabel(/He leído el aviso/).check();
    await proceed.click();
    await expect(warning).toHaveCount(0);
  });

  await test.step("acknowledged, it doesn't show again after reloading", async () => {
    await page.reload();
    await expect(bell(page)).toBeVisible();
    await expect(warning).toHaveCount(0);
    // It stays in the inbox, already read.
    await bell(page).click();
    await expect(panel(page).getByText('Aviso del equipo')).toBeVisible();
    await page.keyboard.press('Escape');
  });

  await test.step('online, it shows at once', async () => {
    await warn('Segundo aviso: spam en mensajes directos.');
    await expect(warning).toBeVisible({ timeout: 5_000 });
    await expect(warning).toContainText('Segundo aviso: spam en mensajes directos.');
  });
});

test('from the inbox you go to Settings › Notifications, with no tooltip on opening it', async ({
  page,
  playwright,
}) => {
  const user = await createUser(await playwright.request.newContext(), 'Ana');
  await signIn(page, user);
  await page.goto('/messages');
  await bell(page).click();
  await expect(panel(page)).toBeVisible();
  // Focus goes to the open tab, not to the settings button: with focus, its tooltip showed
  // up on its own.
  await expect(panel(page).getByRole('tab', { name: 'Avisos' })).toBeFocused();
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await expect(
    panel(page).getByRole('button', { name: 'Ajustes de notificaciones' }),
  ).not.toBeFocused();

  await panel(page).getByRole('button', { name: 'Ajustes de notificaciones' }).click();
  const settings = page.getByRole('dialog', { name: 'Ajustes' });
  await expect(settings.getByRole('heading', { name: 'Notificaciones', level: 3 })).toBeVisible();
  await expect(panel(page)).toHaveCount(0);
});
