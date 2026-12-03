import { expect, test } from './utils/test.js';
import { API, WEB, openOwnProfile } from './utils/users.js';

/**
 * The other half of Phase 2, seen from the user: what changes on the server appears on screen
 * without reloading and without the client asking.
 *
 * The change is triggered from outside the tab, with a direct call to the API, so that the
 * only possible way to find out is the gateway.
 */
test('the profile updates on its own when it changes on the server', async ({ page, request }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Entrar sin registrarme' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Amigos' })).toBeVisible();

  // The connection reaches ready: the notice only shows when something goes wrong.
  // With text: the floating toasts' area is also a `status`, always present and empty.
  await expect(page.getByRole('status').filter({ hasText: /\S/ })).toBeHidden();

  await openOwnProfile(page);

  const cookies = await page.context().cookies();
  const cookie = cookies.map((item) => `${item.name}=${item.value}`).join('; ');
  const headers = { cookie, origin: WEB, 'content-type': 'application/json' };

  await test.step('with the session already established', async () => {
    await request.patch(`${API}/api/v1/users/@me`, {
      headers,
      data: { displayName: 'Desde el servidor' },
    });

    // Without reloading or asking for anything again: the name arrives through the gateway.
    await expect(page.getByLabel('Nombre para mostrar')).toHaveValue('Desde el servidor', {
      timeout: 10_000,
    });
  });

  await test.step('while the tab is connecting', async () => {
    // The real gap is here. Between the gateway reading the state to build the READY and the
    // session getting subscribed a few milliseconds pass, and a change landing right there is
    // neither in the snapshot nor arrives as an event: the tab is left with stale data until
    // someone reloads. Launching both things at once, the change lands sometimes before,
    // sometimes during and sometimes after, and all three have to end the same.
    await Promise.all([
      page.goto('/messages'),
      request.patch(`${API}/api/v1/users/@me`, {
        headers,
        data: { displayName: 'Durante el arranque' },
      }),
    ]);

    // The name is checked on the bar's card, which is always in view, and not inside the
    // modal: opening it after reloading wouldn't test the startup.
    await expect(page.getByRole('button', { name: 'Tu estado y tu perfil' })).toContainText(
      'Durante el arranque',
      { timeout: 10_000 },
    );
  });
});
