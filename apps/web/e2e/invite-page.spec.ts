import { landscape } from './utils/images.js';
import { sql } from './utils/staff.js';
import {
  expect,
  request as apiRequest,
  test,
  type APIRequestContext,
  type Page,
} from './utils/test.js';
import { API, ORIGIN, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * An invite's page (`/invite/:code`, docs/08): what's seen with and without a session, the
 * invite that's no longer valid and the desktop's "Open in app".
 *
 * Against the real stack. If `E2E_CAPTURAS` names a folder, it leaves there the screenshots of
 * each state to look at.
 */

const SCREENSHOTS = process.env['E2E_CAPTURAS'];
/** A banner that isn't on any CDN: the test serves it itself. */
const BANNER = 'https://cdn.e2e.invalid/banner.png';

/** A screenshot, if asked for, once the card's entrance has finished; and on mobile. */
async function screenshot(page: Page, name: string): Promise<void> {
  if (!SCREENSHOTS) return;
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${SCREENSHOTS}/${name}.png` });
  const size = page.viewportSize();
  await page.setViewportSize({ width: 360, height: 780 });
  await page.waitForTimeout(200);
  await page.screenshot({ path: `${SCREENSHOTS}/${name}-mobile.png` });
  if (size) await page.setViewportSize(size);
}

async function register(ctx: APIRequestContext, user: TestUser, name: string): Promise<void> {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const response = await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: user.cookie },
    data: {
      username: `e2e${suffix}`,
      displayName: name,
      email: `e2e${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  if (!response.ok()) throw new Error(`Could not register (HTTP ${String(response.status())}).`);
}

/** Ana, registered, with a server and an invite; with a banner if asked (Tier 1). */
async function serverWithInvite(
  name: string,
  { withBanner = false } = {},
): Promise<{ code: string; guildId: string }> {
  const ca = await apiRequest.newContext();
  const ana = await createUser(ca, 'Ana');
  await register(ca, ana, 'Ana');
  const server = (await (
    await ca.post(`${API}/api/v1/guilds`, {
      headers: { ...ORIGIN, cookie: ana.cookie },
      data: { name },
    })
  ).json()) as { id: string; channels: { id: string; type: string }[] };
  const general = server.channels.find((c) => c.type === 'text');
  if (!general) throw new Error('The server has no text channel.');
  const { code } = (await (
    await ca.post(`${API}/api/v1/channels/${general.id}/invites`, {
      headers: { ...ORIGIN, cookie: ana.cookie },
      data: {},
    })
  ).json()) as { code: string };
  if (withBanner) {
    // The banner is Tier 1's (docs/06): it's set by hand, without going through billing.
    sql(`update guilds set tier = 1, banner_url = '${BANNER}' where id = ${server.id};`);
  }
  return { code, guildId: server.id };
}

test('without a session: you see where it leads and join without registering', async ({ page }) => {
  test.setTimeout(60_000);
  const { code, guildId } = await serverWithInvite('La peña', { withBanner: true });
  const image = await landscape(page, 1000, 400);
  await page.route(BANNER, (route) => route.fulfill({ contentType: 'image/png', body: image }));

  await page.goto(`/invite/${code}`);
  const card = page.getByRole('article', { name: 'Invitación a La peña' });
  await expect(card.getByRole('heading', { level: 1, name: 'La peña' })).toBeVisible();
  await expect(card).toContainText('Ana te ha invitado a unirte a');
  await expect(card).toContainText('1 miembro');
  await expect(card.locator(`img[src="${BANNER}"]`)).toBeVisible();
  // With an account, "Log in" comes back here.
  await expect(card.getByRole('link', { name: 'Entra' })).toHaveAttribute(
    'href',
    `/auth/login?redirect=%2Finvite%2F${code}`,
  );
  await screenshot(page, 'invite-signed-out');

  await card.getByRole('button', { name: 'Entrar sin registrarme y unirme' }).click();
  await expect(page).toHaveURL(new RegExp(`/servers/${guildId}`));
  await expect(page.getByRole('heading', { level: 1, name: 'general' })).toBeVisible();
});

test('with a session: accept, and then go to the server', async ({ page }) => {
  test.setTimeout(60_000);
  const { code, guildId } = await serverWithInvite('El taller');
  const cl = await apiRequest.newContext();
  const luis = await createUser(cl, 'Luis');
  await signIn(page, luis);

  await page.goto(`/invite/${code}`);
  const card = page.getByRole('article', { name: 'Invitación a El taller' });
  await expect(card.getByRole('heading', { level: 1, name: 'El taller' })).toBeVisible();
  // Without a banner, the strip in the server's colour.
  await expect(card.locator('img')).toHaveCount(0);
  await screenshot(page, 'invite-signed-in');

  await card.getByRole('button', { name: 'Aceptar la invitación' }).click();
  await expect(page).toHaveURL(new RegExp(`/servers/${guildId}`));

  // Already in, the same invite leads to the server.
  await page.goto(`/invite/${code}`);
  await expect(page.getByRole('heading', { level: 1, name: 'El taller' })).toBeVisible();
  await expect(card).toContainText('2 miembros');
  await page.getByRole('link', { name: 'Ir al servidor' }).click();
  await expect(page).toHaveURL(new RegExp(`/servers/${guildId}`));
});

test('an invalid invite says so, without blocking anything', async ({ page }) => {
  await page.goto('/invite/noexiste9');
  await expect(
    page.getByRole('heading', { level: 1, name: 'Esta invitación no vale' }),
  ).toBeVisible();
  await expect(page.getByRole('link', { name: 'Ir a Klang' })).toHaveAttribute('href', '/');
  // Nor is opening it in the app offered: there's nothing to open.
  await expect(page.getByRole('complementary')).toHaveCount(0);
  await screenshot(page, 'invite-invalid');
});

test('open in the app: it is tried once, and you can carry on in the browser', async ({ page }) => {
  const { code } = await serverWithInvite('La sala');
  // What the page asks the system for, without letting it really leave the browser.
  await page.addInitScript(() => {
    const opened: string[] = [];
    Object.defineProperty(window, '__openedInApp', { value: opened });
    document.addEventListener(
      'click',
      (event) => {
        const link = event.target instanceof HTMLAnchorElement ? event.target : null;
        if (link?.href.startsWith('klang:') !== true) return;
        opened.push(link.href);
        event.preventDefault();
      },
      true,
    );
  });
  const opened = () =>
    page.evaluate(() => (window as unknown as { __openedInApp: string[] }).__openedInApp);

  await page.goto(`/invite/${code}`);
  const app = page.getByRole('complementary', { name: 'Abrir en la app de escritorio' });
  // Desktop Chromium, and arriving from outside: it's tried on its own.
  await expect(app).toContainText('Abriendo la invitación en la app');
  await expect.poll(opened).toEqual([`klang://invite/${code}`]);
  // The card is still whole below: if there's no app, nothing has happened.
  await expect(page.getByRole('heading', { level: 1, name: 'La sala' })).toBeVisible();
  await screenshot(page, 'invite-opening-the-app');

  await app.getByRole('button', { name: 'Seguir en el navegador' }).click();
  await expect(app).toHaveCount(0);

  // On reloading it isn't repeated (nor are there loops): the button stays, just in case.
  await page.reload();
  await expect(app).toContainText('¿Tienes Klang en el ordenador?');
  await expect.poll(opened).toEqual([]);
  await app.getByRole('button', { name: 'Abrir en la app' }).click();
  await expect.poll(opened).toEqual([`klang://invite/${code}`]);
});
