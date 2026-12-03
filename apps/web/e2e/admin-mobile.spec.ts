import { ADMIN_PANEL, createStaffMember, signInToAdmin } from './utils/staff.js';
import { expect, request as apiRequest, test, type Page } from './utils/test.js';
import { API, ORIGIN, openDm, createUser, makeFriends } from './utils/users.js';

/**
 * The admin panel on mobile (375 px): a top bar with the menu, which opens the navigation in
 * a side drawer; no main screen scrolls sideways; and the reports inbox, which on desktop is
 * two columns, is the queue and the report separately.
 *
 * With the mobile viewport in this test, not a separate project: the rest of the panel's suite
 * stays on desktop.
 */
test.use({ viewport: { width: 375, height: 740 } });

/** Neither the page nor the panel (which is what scrolls) have horizontal scroll. */
async function noSideScroll(page: Page, name: string): Promise<void> {
  // What takes a while to paint (a list, a table) counts too: we wait for the network.
  await page.waitForLoadState('networkidle');
  const sizes = await page.evaluate(() => {
    const panel = document.querySelector('main');
    return {
      page: document.documentElement.scrollWidth - window.innerWidth,
      panel: panel ? panel.scrollWidth - panel.clientWidth : 0,
    };
  });
  expect(sizes, `${name}: scrolls sideways`).toEqual({ page: 0, panel: 0 });
}

test('the admin panel on mobile: the menu, no side scroll and the inbox in parts', async ({
  browser,
}) => {
  test.setTimeout(180_000);

  // Data so the screens don't come out empty: a DM with a report and a server.
  const ca = await apiRequest.newContext();
  const cb = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana con un nombre bastante largo para un móvil');
  const beto = await createUser(cb, 'Beto');
  await makeFriends({ context: ca, user: ana }, { context: cb, user: beto });
  const dm = await openDm(ca, ana, [beto.id]);
  const sent = await cb.post(`${API}/api/v1/channels/${dm.channelId}/messages`, {
    headers: { ...ORIGIN, cookie: beto.cookie },
    data: { content: 'un mensaje que se reporta', nonce: 'm1' },
  });
  const { id: messageId } = (await sent.json()) as { id: string };
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const reported = await ca.post(`${API}/api/v1/reports`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: {
      targetType: 'message',
      messageId,
      reason: 'harassment',
      comment: `Desde el móvil ${suffix}`,
    },
  });
  expect(reported.ok()).toBe(true);

  const admin = await createStaffMember(await apiRequest.newContext(), 'admin', true);
  const panel = await (
    await browser.newContext({ viewport: { width: 375, height: 740 } })
  ).newPage();
  await signInToAdmin(panel, admin);

  await test.step("at the top, the bar with the menu; the sidebar isn't there", async () => {
    await expect(panel.getByRole('button', { name: 'Abrir el menú' })).toBeVisible();
    await expect(panel.getByRole('navigation', { name: 'Secciones' })).toHaveCount(0);
  });

  await test.step('the menu opens the navigation and closes on picking', async () => {
    await panel.getByRole('button', { name: 'Abrir el menú' }).click();
    const menu = panel.getByRole('dialog', { name: 'Menú del panel' });
    await expect(menu).toBeVisible();
    await expect(menu.getByText('Administración')).toBeVisible();
    await expect(menu.getByRole('button', { name: 'Cerrar sesión' })).toBeVisible();
    await menu
      .getByRole('navigation', { name: 'Secciones' })
      .getByRole('link', { name: 'Usuarios' })
      .click();
    await expect(menu).toHaveCount(0);
    await expect(panel).toHaveURL(`${ADMIN_PANEL}/users`);
    await expect(panel.getByRole('banner').getByText('Usuarios', { exact: true })).toBeVisible();

    // Escape also closes it, and focus goes back to the button.
    await panel.getByRole('button', { name: 'Abrir el menú' }).click();
    await expect(menu).toBeVisible();
    await panel.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(panel.getByRole('button', { name: 'Abrir el menú' })).toBeFocused();
  });

  await test.step('the queue and the report, each one full width', async () => {
    await panel.goto(`${ADMIN_PANEL}/reports`);
    const queue = panel.getByRole('list', { name: 'Reportes' });
    await expect(queue).toBeVisible();
    // On mobile it doesn't jump to the first one: the queue is the screen.
    await expect(panel).toHaveURL(`${ADMIN_PANEL}/reports`);
    await expect(panel.getByRole('article', { name: 'Reporte' })).toHaveCount(0);
    await noSideScroll(panel, 'the queue');

    await queue
      .getByRole('link')
      .filter({ hasText: `Desde el móvil ${suffix}` })
      .click();
    await expect(panel.getByRole('article', { name: 'Reporte' })).toBeVisible();
    await expect(panel.getByRole('list', { name: 'Reportes' })).toHaveCount(0);
    await noSideScroll(panel, 'a report');

    await panel.getByRole('link', { name: 'Volver a la cola' }).click();
    await expect(panel).toHaveURL(/\/reports(\?.*)?$/);
    await expect(panel.getByRole('list', { name: 'Reportes' })).toBeVisible();
  });

  await test.step('no main screen scrolls sideways', async () => {
    const servers = (await (
      await panel.request.get(`${API}/api/admin/v1/guilds`, { headers: { origin: ADMIN_PANEL } })
    ).json()) as { items: { id: string }[] };
    const screens: [string, string][] = [
      ['the overview', '/'],
      ['the users', '/users'],
      ['a user page', `/users/${beto.id}`],
      ['the servers', '/servers'],
      ['business', '/business'],
      ['the log', '/audit-log'],
      ['the subscriptions', '/subscriptions'],
      ['the games', '/games'],
      ['the Overture Pass', '/overture'],
      ['the staff', '/staff'],
      ['a conversation', `/conversations/${dm.channelId}`],
    ];
    const server = servers.items[0]?.id;
    if (server) screens.push(['a server page', `/servers/${server}`]);
    for (const [name, path] of screens) {
      await panel.goto(`${ADMIN_PANEL}${path}`);
      await expect(panel.getByRole('heading', { level: 1 }).first()).toBeVisible();
      await noSideScroll(panel, name);
    }
  });

  await test.step("the user page's tabs scroll without moving the page", async () => {
    await panel.goto(`${ADMIN_PANEL}/users/${beto.id}`);
    const tabs = panel.getByRole('tablist', { name: 'Qué ver' });
    await tabs.getByRole('tab', { name: /^Sesiones/ }).click();
    await expect(tabs.getByRole('tab', { name: /^Sesiones/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await noSideScroll(panel, 'the user page with another tab');
  });

  await test.step('on desktop, the inbox is two columns again', async () => {
    await panel.setViewportSize({ width: 1280, height: 800 });
    await panel.goto(`${ADMIN_PANEL}/reports`);
    await expect(panel.getByRole('list', { name: 'Reportes' })).toBeVisible();
    await expect(panel.getByRole('article', { name: 'Reporte' })).toBeVisible();
    await expect(panel.getByRole('link', { name: 'Volver a la cola' })).toBeHidden();
    await expect(panel.getByRole('navigation', { name: 'Secciones' })).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Abrir el menú' })).toBeHidden();
  });
});
