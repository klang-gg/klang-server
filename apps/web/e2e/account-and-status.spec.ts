import { clearSignInLimits } from './utils/staff.js';
import { expect, request as apiRequest, test, type Page } from './utils/test.js';
import {
  API,
  ORIGIN,
  openSettings,
  openDm,
  createUser,
  makeFriends,
  signIn,
} from './utils/users.js';

/**
 * Your sign-in details and your status (October 2026): changing the
 * password from Settings › Security and signing in with the new one, and picking your status
 * from your card and the others seeing it right away.
 */
test('change the password, close the other sessions and sign in with the new one', async ({
  page,
  browser,
}) => {
  test.setTimeout(90_000);
  clearSignInLimits();
  const ctx = await apiRequest.newContext();
  const ana = await createUser(ctx, 'Ana');
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const email = `clave${suffix}@ejemplo.com`;
  const oldPassword = 'la-contraseña-de-antes';
  const newPassword = 'la-contraseña-de-ahora';
  await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { username: `clave${suffix}`, displayName: 'Ana', email, password: oldPassword },
  });

  // Another device with the same session open: when it's changed, it has to be left out.
  const otherDevice = await browser.newContext();
  const other = await otherDevice.newPage();
  const signInResponse = await ctx.post(`${API}/api/auth/sign-in/email`, {
    headers: ORIGIN,
    data: { email, password: oldPassword },
  });
  const otherCookie = signInResponse
    .headersArray()
    .filter((header) => header.name.toLowerCase() === 'set-cookie')
    .map((header) => header.value.split(';')[0])
    .join('; ');
  await signIn(other, { ...ana, cookie: otherCookie });
  await other.goto('/messages');
  await expect(other.getByRole('button', { name: 'Tu estado y tu perfil' })).toBeVisible();

  await signIn(page, ana);
  await page.goto('/messages');
  await openSettings(page);
  // The password is in Security, next to two-factor verification.
  await page.getByRole('tab', { name: 'Seguridad' }).click();
  await expect(page.getByRole('heading', { name: 'Seguridad', exact: true })).toBeVisible();

  await test.step('with the current password wrong, it says so and nothing changes', async () => {
    await page.getByRole('button', { name: 'Cambiar tu contraseña' }).click();
    await page.getByLabel('Contraseña nueva', { exact: true }).fill(newPassword);
    await page.getByLabel('Contraseña de ahora', { exact: true }).fill('no-es-esta');
    await page.getByRole('button', { name: 'Cambiar la contraseña' }).click();
    await expect(page.getByText('Esa no es tu contraseña.')).toBeVisible();
  });

  await test.step('with the right one, it changes and closes the other sessions', async () => {
    await page.getByLabel('Contraseña de ahora', { exact: true }).fill(oldPassword);
    await expect(page.getByLabel('Cerrar la sesión en los demás dispositivos')).toBeChecked();
    await page.getByRole('button', { name: 'Cambiar la contraseña' }).click();
    // By the text: the floating toasts' area is also a `status`, always present.
    await expect(page.getByRole('status').filter({ hasText: 'Contraseña cambiada' })).toContainText(
      'Contraseña cambiada. Hemos cerrado tu sesión en los demás dispositivos.',
    );
    // The other device goes to the sign-in without touching anything: the gateway cuts it
    // off (4012).
    await expect(other.getByRole('heading', { name: 'Habla con los tuyos' })).toBeVisible({
      timeout: 15_000,
    });
    // And here we're still in.
    await expect(page.getByRole('heading', { name: 'Seguridad', exact: true })).toBeVisible();
  });

  await test.step('when signing in again, the new one works and the old one does not', async () => {
    await page.getByRole('button', { name: 'Cerrar sesión' }).click();
    await expect(page.getByRole('heading', { name: 'Habla con los tuyos' })).toBeVisible();

    await page.goto('/auth/login');
    await page.getByLabel('Usuario o correo').fill(email);
    await page.getByLabel('Contraseña').fill(oldPassword);
    await page.getByRole('button', { name: 'Entrar' }).click();
    await expect(page.getByRole('alert')).toBeVisible();

    await page.getByLabel('Contraseña').fill(newPassword);
    await page.getByRole('button', { name: 'Entrar' }).click();
    await expect(page.getByRole('button', { name: 'Tu estado y tu perfil' })).toBeVisible();
  });

  await otherDevice.close();
});

/** Picks a status from the card at the bottom left. */
async function pickStatus(page: Page, status: string): Promise<void> {
  await page.getByRole('button', { name: 'Tu estado y tu perfil' }).click();
  await page.getByRole('menuitemradio', { name: status }).click();
  await expect(page.getByRole('button', { name: 'Tu estado y tu perfil' })).toContainText(status);
}

test('picking do not disturb and invisible, and the other person seeing it right away', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const anaCtx = await apiRequest.newContext();
  const luisCtx = await apiRequest.newContext();
  const ana = await createUser(anaCtx, 'Ana');
  const luis = await createUser(luisCtx, 'Luis');
  await makeFriends({ context: anaCtx, user: ana }, { context: luisCtx, user: luis });
  const { channelId } = await openDm(anaCtx, ana, [luis.id]);

  const anaSession = await browser.newContext();
  const luisSession = await browser.newContext();
  const anaPage = await anaSession.newPage();
  const luisPage = await luisSession.newPage();
  await signIn(anaPage, ana);
  await signIn(luisPage, luis);
  await anaPage.goto('/messages');
  await luisPage.goto(`/messages/${channelId}`);

  // Luis sees Ana in his conversation's header.
  const anaForLuis = luisPage.getByRole('button', { name: 'Ver el perfil de Ana' });
  await expect(anaForLuis).toContainText('En línea');

  await test.step('do not disturb: Luis sees it', async () => {
    await pickStatus(anaPage, 'No molestar');
    await expect(anaForLuis).toContainText('No molestar');
  });

  await test.step('invisible: Ana sees herself invisible, and Luis sees her offline', async () => {
    await pickStatus(anaPage, 'Invisible');
    await expect(anaForLuis).toContainText('Desconectado');
    await expect(anaForLuis).not.toContainText('Invisible');
  });

  await test.step('it is saved: on opening the app again she is still invisible', async () => {
    await anaPage.reload();
    await expect(anaPage.getByRole('button', { name: 'Tu estado y tu perfil' })).toContainText(
      'Invisible',
    );
    await luisPage.reload();
    await expect(anaForLuis).toContainText('Desconectado');
  });

  await test.step('back to online and Luis sees her connected', async () => {
    await pickStatus(anaPage, 'En línea');
    await expect(anaForLuis).toContainText('En línea');
  });

  await anaSession.close();
  await luisSession.close();
});

/**
 * The link to verify the email expires after an hour: whoever didn't open it in time has to be
 * able to ask for another one from Settings › Account (October 2026).
 */
test('with the email unverified, ask for another link from Settings', async ({ page }) => {
  clearSignInLimits();
  const ctx = await apiRequest.newContext();
  const ana = await createUser(ctx, 'Ana');
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const email = `verificar${suffix}@ejemplo.com`;
  await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: {
      username: `verificar${suffix}`,
      displayName: 'Ana',
      email,
      password: 'una-contraseña-larga',
    },
  });

  await signIn(page, ana);
  await page.goto('/messages');
  await openSettings(page);
  await page.getByRole('tab', { name: 'Cuenta' }).click();
  await expect(page.getByText('(sin verificar)')).toBeVisible();

  await page.getByRole('button', { name: 'Reenviar el enlace' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'otro enlace' })).toHaveText(
    `Te hemos mandado otro enlace a ${email}. Vale durante una hora.`,
  );
});
