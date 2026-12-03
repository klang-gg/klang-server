import { clearSignInLimits } from './utils/staff.js';
import {
  expect,
  request as apiRequest,
  test,
  type APIRequestContext,
  type Browser,
  type Page,
} from './utils/test.js';
import { API, ORIGIN, openSettings, createUser, signIn, type TestUser } from './utils/users.js';

/**
 * Settings › Security › "Active sessions" (October 2026): you see
 * where your account is open and close whichever you want; the other device goes to the
 * sign-in screen without touching anything, because the gateway cuts it off (4012).
 */
const MAC_APP =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Klang/0.0.15 Chrome/138.0.0.0 Electron/37.2.0 Safari/537.36';
const LINUX_FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:143.0) Gecko/20100101 Firefox/143.0';
const PASSWORD = 'una-contraseña-larga';

/** A registered account (with email and password, to be able to sign in from elsewhere). */
async function registered(ctx: APIRequestContext): Promise<TestUser & { email: string }> {
  const ana = await createUser(ctx, 'Ana');
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const email = `sesiones${suffix}@ejemplo.com`;
  const signUp = await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { username: `sesiones${suffix}`, displayName: 'Ana', email, password: PASSWORD },
  });
  expect(signUp.ok()).toBe(true);
  return { ...ana, email };
}

/** Signs in with the same account as if from another device, with its user agent. */
async function signInFrom(
  ctx: APIRequestContext,
  email: string,
  userAgent: string,
): Promise<string> {
  const signInResponse = await ctx.post(`${API}/api/auth/sign-in/email`, {
    headers: { ...ORIGIN, 'user-agent': userAgent },
    data: { email, password: PASSWORD },
  });
  expect(signInResponse.ok()).toBe(true);
  return signInResponse
    .headersArray()
    .filter((header) => header.name.toLowerCase() === 'set-cookie')
    .map((header) => header.value.split(';')[0])
    .join('; ');
}

/** Opens the app in another browser with that session, and waits for it to be inside. */
async function openInAnotherBrowser(
  browser: Browser,
  ana: TestUser,
  cookie: string,
): Promise<Page> {
  const context = await browser.newContext();
  const other = await context.newPage();
  await signIn(other, { ...ana, cookie });
  await other.goto('/messages');
  await expect(other.getByRole('button', { name: 'Tu estado y tu perfil' })).toBeVisible();
  return other;
}

async function openSecurity(page: Page, ana: TestUser): Promise<void> {
  await signIn(page, ana);
  await page.goto('/messages');
  await openSettings(page);
  await page.getByRole('tab', { name: 'Seguridad' }).click();
  await expect(page.getByRole('heading', { name: 'Sesiones abiertas' })).toBeVisible();
}

test("closing another device's session takes it to the sign-in screen", async ({
  page,
  browser,
}) => {
  test.setTimeout(90_000);
  clearSignInLimits();
  const ctx = await apiRequest.newContext();
  const ana = await registered(ctx);
  const onMac = await openInAnotherBrowser(browser, ana, await signInFrom(ctx, ana.email, MAC_APP));

  await openSecurity(page, ana);
  const list = page.getByRole('list', { name: 'Sesiones abiertas' });
  const rows = list.getByRole('listitem');
  await expect(rows).toHaveCount(2);

  await test.step('this one goes first, and the other says what it is and when it was used', async () => {
    await expect(rows.first()).toContainText('Este dispositivo');
    const macRow = rows.filter({ hasText: 'App de escritorio en macOS' });
    await expect(macRow).toContainText('Activa hoy');
    await expect(macRow).not.toContainText('Este dispositivo');
  });

  await test.step('on closing it, it leaves the list and the other goes to the sign-in screen', async () => {
    await rows
      .filter({ hasText: 'App de escritorio en macOS' })
      .getByRole('button', { name: 'Cerrar la sesión' })
      .click();
    const dialog = page.getByRole('dialog', {
      name: 'Cerrar la sesión de App de escritorio en macOS',
    });
    await dialog.getByRole('button', { name: 'Cerrar la sesión' }).click();

    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('Este dispositivo');
    // Without touching anything: the gateway cuts it off (4012) and the app goes back to the
    // sign-in screen.
    await expect(onMac.getByRole('heading', { name: 'Habla con los tuyos' })).toBeVisible({
      timeout: 15_000,
    });
    // Here we're still in, and there's nothing else left to close.
    await expect(page.getByRole('heading', { name: 'Sesiones abiertas' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Cerrar todas las demás' })).toHaveCount(0);
  });

  await onMac.context().close();
});

test('closing all the others, and then this one, which is signing out', async ({
  page,
  browser,
}) => {
  test.setTimeout(90_000);
  clearSignInLimits();
  const ctx = await apiRequest.newContext();
  const ana = await registered(ctx);
  const onMac = await openInAnotherBrowser(browser, ana, await signInFrom(ctx, ana.email, MAC_APP));
  const onLinux = await openInAnotherBrowser(
    browser,
    ana,
    await signInFrom(ctx, ana.email, LINUX_FIREFOX),
  );

  await openSecurity(page, ana);
  const rows = page.getByRole('list', { name: 'Sesiones abiertas' }).getByRole('listitem');
  await expect(rows).toHaveCount(3);
  await expect(rows.filter({ hasText: 'Firefox en Linux' })).toHaveCount(1);

  await test.step('"Log out all others" leaves only this one and signs the others out', async () => {
    await page.getByRole('button', { name: 'Cerrar todas las demás' }).click();
    const dialog = page.getByRole('dialog', { name: 'Cerrar todas las demás sesiones' });
    await expect(dialog).toContainText('En este sigues dentro.');
    await dialog.getByRole('button', { name: 'Cerrar todas las demás' }).click();

    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('Este dispositivo');
    for (const other of [onMac, onLinux]) {
      await expect(other.getByRole('heading', { name: 'Habla con los tuyos' })).toBeVisible({
        timeout: 15_000,
      });
    }
  });

  await test.step("closing this one warns that you're signing out, and you do", async () => {
    await rows.first().getByRole('button', { name: 'Cerrar la sesión' }).click();
    const dialog = page.getByRole('dialog', { name: 'Cerrar la sesión de este dispositivo' });
    await expect(dialog).toContainText('Sales de Klang aquí');
    await dialog.getByRole('button', { name: 'Salir' }).click();
    await expect(page.getByRole('heading', { name: 'Habla con los tuyos' })).toBeVisible({
      timeout: 15_000,
    });
    // And the cookie no longer works: going back in sends you to the sign-in screen again.
    await page.goto('/messages');
    await expect(page.getByRole('button', { name: 'Tu estado y tu perfil' })).toHaveCount(0);
  });

  await onMac.context().close();
  await onLinux.context().close();
});

test('the list stays up to date: a sign-in elsewhere shows up, a sign-out elsewhere goes', async ({
  page,
}) => {
  test.setTimeout(90_000);
  clearSignInLimits();
  const ctx = await apiRequest.newContext();
  const ana = await registered(ctx);

  await openSecurity(page, ana);
  const rows = page.getByRole('list', { name: 'Sesiones abiertas' }).getByRole('listitem');
  await expect(rows).toHaveCount(1);

  // Without touching anything here: the gateway says the list changed (SESSIONS_UPDATE).
  const onLinux = await signInFrom(ctx, ana.email, LINUX_FIREFOX);
  await expect(rows).toHaveCount(2);
  await expect(rows.filter({ hasText: 'Firefox en Linux' })).toHaveCount(1);

  const signOut = await ctx.post(`${API}/api/auth/sign-out`, {
    headers: { ...ORIGIN, cookie: onLinux },
  });
  expect(signOut.ok()).toBe(true);
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Este dispositivo');
});
