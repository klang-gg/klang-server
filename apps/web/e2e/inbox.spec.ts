import { expect, request as apiRequest, test, type Page } from './utils/test.js';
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
 * The top bar and the inbox (docs/08, the top bar and the inbox; Klang 0.0.21): the button at
 * the top right with the unread notifications in red ("9+" at most there), its two tabs, Ctrl+I
 * from anywhere, where the focus goes, the tab it remembers, and on a phone, no bar and the
 * button in the header of the conversation list.
 */

const inboxButton = (page: Page) => page.getByRole('button', { name: /^Bandeja de entrada/ });
const inbox = (page: Page) => page.getByRole('dialog', { name: 'Bandeja de entrada' });
const counter = (page: Page) => page.getByLabel(/(notificación nueva|notificaciones nuevas)$/);

/** A mention through the API, waiting out the channel's 5-every-5-s limit. */
async function mention(
  ctx: Awaited<ReturnType<typeof apiRequest.newContext>>,
  from: TestUser,
  to: TestUser,
  channelId: string,
  text: string,
): Promise<void> {
  for (let attempt = 0; attempt < 15; attempt++) {
    const response = await ctx.post(`${API}/api/v1/channels/${channelId}/messages`, {
      headers: { ...ORIGIN, cookie: from.cookie },
      data: { content: `<@${to.id}> ${text}` },
    });
    if (response.status() !== 429) return;
    await new Promise((done) => setTimeout(done, 1_000));
  }
  throw new Error('The message limit did not clear.');
}

test('the bar, the red counter, the two tabs, Ctrl+I and the focus', async ({ page }) => {
  test.setTimeout(90_000);
  const ca = await apiRequest.newContext();
  const cl = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  const dm = await openDm(cl, luis, [ana.id]);
  await callApi(ca, ana, 'POST', `/api/v1/channels/${dm.channelId}/messages`, {
    content: 'Te dejo aquí la lista de la compra',
  });
  // Makes the friendship's own notification read: from here on, only the mentions count.
  await callApi(ca, ana, 'POST', '/api/v1/users/@me/notifications/read', {});

  await signIn(page, ana);
  await page.goto('/messages');

  await test.step('the bar: the logo and the inbox, nothing pending', async () => {
    const bar = page.locator('[data-title-bar]');
    await expect(bar).toBeVisible();
    await expect(bar.getByRole('button', { name: 'Bandeja de entrada (Ctrl+I)' })).toBeVisible();
    await expect(counter(page)).toHaveCount(0);
    // No "Update" on the web, and no bell or star anymore.
    await expect(page.getByRole('button', { name: 'Actualizar' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Notificaciones', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Mensajes guardados' })).toHaveCount(0);
  });

  await test.step('ten mentions: the counter is red and reads "9+", the label says ten', async () => {
    for (let i = 1; i <= 10; i++) await mention(cl, luis, ana, dm.channelId, `aviso ${String(i)}`);
    await expect(counter(page)).toHaveAttribute('aria-label', '10 notificaciones nuevas');
    await expect(counter(page)).toHaveText('9+');
    // Red: the counters' token, like a mention anywhere else.
    const background = await counter(page).evaluate((el) => getComputedStyle(el).backgroundColor);
    const token = await page.evaluate(() => {
      const probe = document.createElement('span');
      probe.style.backgroundColor = 'var(--counter)';
      document.body.append(probe);
      const color = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return color;
    });
    expect(background).toBe(token);
  });

  await test.step('it opens on "Notifications", with the focus on the tab; the arrows switch', async () => {
    await inboxButton(page).click();
    const notificationsTab = inbox(page).getByRole('tab', { name: 'Avisos' });
    await expect(notificationsTab).toHaveAttribute('aria-selected', 'true');
    await expect(notificationsTab).toBeFocused();
    await expect(
      inbox(page).getByRole('listitem').filter({ hasText: 'te ha mencionado' }),
    ).toHaveCount(10);
    await page.keyboard.press('ArrowRight');
    await expect(inbox(page).getByRole('tab', { name: 'Guardados' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(
      inbox(page).getByText('Guarda los mensajes que quieras tener a mano.'),
    ).toBeVisible();
    await page.keyboard.press('ArrowLeft');
    await inbox(page).getByRole('button', { name: 'Marcar todo como leído' }).click();
    await expect(counter(page)).toHaveCount(0);
    // The button goes away: the focus goes to the open tab, not to the page's body.
    await expect(inbox(page).getByRole('tab', { name: 'Avisos' })).toBeFocused();
    // Escape gives the focus back to the button.
    await page.keyboard.press('Escape');
    await expect(inbox(page)).toHaveCount(0);
    await expect(inboxButton(page)).toBeFocused();
  });

  await test.step('it remembers the tab, unless something new is unread', async () => {
    await inboxButton(page).click();
    await inbox(page).getByRole('tab', { name: 'Guardados' }).click();
    await page.keyboard.press('Escape');
    await expect(inbox(page)).toHaveCount(0);
    await inboxButton(page).click();
    await expect(inbox(page).getByRole('tab', { name: 'Guardados' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await page.keyboard.press('Escape');
    await expect(inbox(page)).toHaveCount(0);

    await mention(cl, luis, ana, dm.channelId, 'una más');
    await expect(counter(page)).toHaveText('1');
    await inboxButton(page).click();
    await expect(inbox(page).getByRole('tab', { name: 'Avisos' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await page.keyboard.press('Escape');
    await expect(inbox(page)).toHaveCount(0);
  });

  await test.step('Ctrl+I from the composer opens it, and closing gives the focus back', async () => {
    await page.goto(`/messages/${dm.channelId}`);
    const box = page.getByRole('textbox', { name: /Escribe/ });
    await box.click();
    await box.pressSequentially('hola');
    await page.keyboard.press('Control+i');
    await expect(inbox(page)).toBeVisible();
    // The shortcut wrote nothing into the composer.
    await expect(box).toHaveValue('hola');
    await page.keyboard.press('Control+i');
    await expect(inbox(page)).toHaveCount(0);
    await expect(box).toBeFocused();

    await page.keyboard.press('Control+i');
    await expect(inbox(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(inbox(page)).toHaveCount(0);
    await expect(box).toBeFocused();
  });

  await test.step('with a dialog in front, Ctrl+I does nothing', async () => {
    await page.getByRole('button', { name: 'Ajustes' }).click();
    await expect(page.getByRole('dialog', { name: 'Ajustes' })).toBeVisible();
    await page.keyboard.press('Control+i');
    await expect(inbox(page)).toHaveCount(0);
  });
});

test('on a phone there is no bar: the inbox opens from the list of conversations', async ({
  browser,
}) => {
  test.setTimeout(60_000);
  const ca = await apiRequest.newContext();
  const cl = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  await callApi(ca, ana, 'POST', '/api/v1/users/@me/notifications/read', {});
  const dm = await openDm(cl, luis, [ana.id]);

  const page = await (
    await browser.newContext({ viewport: { width: 390, height: 844 } })
  ).newPage();
  await signIn(page, ana);
  await page.goto('/messages');

  await expect(page.locator('[data-title-bar]')).toHaveCount(0);
  const header = page.locator('header', { hasText: 'Mensajes' }).first();
  await expect(header.getByRole('button', { name: /^Bandeja de entrada/ })).toBeVisible();

  // Off the bar the counter isn't capped at 9.
  for (let i = 1; i <= 10; i++) await mention(cl, luis, ana, dm.channelId, `aviso ${String(i)}`);
  await expect(counter(page)).toHaveText('10');

  await inboxButton(page).click();
  await expect(
    inbox(page).getByRole('listitem').filter({ hasText: 'te ha mencionado' }),
  ).toHaveCount(10);
  // It fits on the screen.
  const box = await inbox(page).boundingBox();
  expect(box?.x ?? -1).toBeGreaterThanOrEqual(0);
  expect((box?.x ?? 0) + (box?.width ?? 999)).toBeLessThanOrEqual(390);
  await inbox(page).getByRole('tab', { name: 'Guardados' }).click();
  await expect(
    inbox(page).getByText('Guarda los mensajes que quieras tener a mano.'),
  ).toBeVisible();

  // Inside a server's channels, not (docs/08: only the conversation list's header).
  await page.keyboard.press('Escape');
  // Creating a server asks for a registered account (docs/00).
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  await callApi(ca, ana, 'POST', '/api/v1/users/@me/claim', {
    username: `e2e${suffix}`,
    displayName: 'Ana',
    email: `e2e${suffix}@ejemplo.com`,
    password: 'una-contraseña-larga',
  });
  const server = await callApi(ca, ana, 'POST', '/api/v1/guilds', { name: 'Club' });
  await page.goto(`/servers/${server.id}`);
  await expect(page.getByRole('button', { name: /^Bandeja de entrada/ })).toHaveCount(0);

  // Without a button on screen, Ctrl+I does nothing: it doesn't open over nothing, nor later,
  // when the button shows up again.
  await page.keyboard.press('Control+i');
  await expect(inbox(page)).toHaveCount(0);
  await page.goto(`/messages/${dm.channelId}`);
  await expect(page.getByRole('textbox', { name: 'Escribe un mensaje' })).toBeVisible();
  // Inside a DM the list's button is mounted but hidden: the panel would anchor to the corner.
  await page.keyboard.press('Control+i');
  await expect(inbox(page)).toHaveCount(0);
  await page.goto('/messages');
  await expect(header.getByRole('button', { name: /^Bandeja de entrada/ })).toBeVisible();
  await expect(inbox(page)).toHaveCount(0);
  await page.keyboard.press('Control+i');
  await expect(inbox(page)).toBeVisible();
});
