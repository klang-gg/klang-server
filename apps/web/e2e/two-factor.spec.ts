import { totpCode, createStaffMember, clearSignInLimits } from './utils/staff.js';
import { expect, request as apiRequest, test } from './utils/test.js';
import { API, ORIGIN, openSettings, createUser, signIn } from './utils/users.js';

/**
 * Signing in to the app with two-factor verification on (all staff have it): after the
 * password the code is asked for, and a wrong one is reported.
 */
test('with two-factor verification, you sign in with the code', async ({ page }) => {
  const account = await createStaffMember(await apiRequest.newContext(), 'moderator', true);

  await page.goto('/auth/login');
  await page.getByLabel('Usuario o correo').fill(account.email);
  await page.getByLabel('Contraseña').fill(account.password);
  await page.getByRole('button', { name: 'Entrar' }).click();

  await expect(page.getByRole('heading', { name: 'Verificación en dos pasos' })).toBeVisible();
  await page.getByLabel('Código de verificación').fill('000000');
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('alert')).toContainText('Ese código no vale');

  await page.getByLabel('Código de verificación').fill(totpCode(account.secret ?? ''));
  await page.getByRole('button', { name: 'Entrar' }).click();
  // Inside: their card, at the bottom left.
  await expect(page.getByRole('button', { name: 'Tu estado y tu perfil' })).toBeVisible();
});

/**
 * Phase 9: anyone with an account turns it on and off from Settings › Security. It's turned on
 * with the password, the QR and a first code; the backup codes are saved; when signing in again
 * the code is asked for (a backup one works); and it's removed with the password.
 */
test('anyone with an account turns on verification from Settings, signs in with it and removes it', async ({
  page,
}) => {
  test.setTimeout(90_000);
  clearSignInLimits();
  const ctx = await apiRequest.newContext();
  const ana = await createUser(ctx, 'Ana');
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const email = `dos${suffix}@ejemplo.com`;
  const password = 'una-contraseña-larga';
  await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { username: `dos${suffix}`, displayName: 'Ana', email, password },
  });
  await signIn(page, ana);
  await page.goto('/');
  await openSettings(page);
  await page.getByRole('tab', { name: 'Seguridad' }).click();

  let secret = '';
  let backup = '';
  await test.step('it is turned on with the password, the QR and a first code', async () => {
    await page.getByRole('button', { name: 'Activar', exact: true }).click();
    await page.getByLabel('Tu contraseña', { exact: true }).fill('no-es-esta');
    await page.getByRole('button', { name: 'Continuar' }).click();
    await expect(page.getByText('Esa no es tu contraseña.')).toBeVisible();
    await page.getByLabel('Tu contraseña', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Continuar' }).click();

    await expect(
      page.getByRole('img', { name: 'Código QR para tu app de autenticación' }),
    ).toBeVisible();
    secret = (await page.locator('code').first().textContent()) ?? '';
    expect(secret).toMatch(/^[A-Z2-7]+$/);

    await page.getByLabel('Código de la app').fill('000000');
    await page.getByRole('button', { name: 'Activar la verificación' }).click();
    await expect(page.getByText('Ese código no vale')).toBeVisible();
    await page.getByLabel('Código de la app').fill(totpCode(secret));
    await page.getByRole('button', { name: 'Activar la verificación' }).click();

    const codes = page.getByRole('list', { name: 'Códigos de respaldo' }).getByRole('listitem');
    await expect(codes).toHaveCount(10);
    backup = (await codes.first().textContent()) ?? '';
    await page.getByRole('button', { name: 'Ya los he guardado' }).click();
    await expect(page.getByText('Activada', { exact: true })).toBeVisible();
  });

  await test.step('when signing in again the code is asked for, and a backup one works', async () => {
    await page.getByRole('button', { name: 'Cerrar sesión' }).click();
    await page.goto('/auth/login');
    await page.getByLabel('Usuario o correo').fill(email);
    await page.getByLabel('Contraseña').fill(password);
    await page.getByRole('button', { name: 'Entrar' }).click();
    await expect(page.getByRole('heading', { name: 'Verificación en dos pasos' })).toBeVisible();
    await page.getByRole('button', { name: 'No tengo el móvil a mano' }).click();
    await page.getByLabel('Código de respaldo').fill(backup);
    await page.getByRole('button', { name: 'Entrar' }).click();
    await expect(page.getByRole('button', { name: 'Tu estado y tu perfil' })).toBeVisible();
  });

  await test.step('it is removed with the password and the current code', async () => {
    await openSettings(page);
    await page.getByRole('tab', { name: 'Seguridad' }).click();
    await page.getByRole('button', { name: 'Quitar', exact: true }).click();
    await page.getByLabel('Tu contraseña', { exact: true }).fill(password);
    // The password alone isn't enough since 0.0.22 (docs/09, 2FA).
    await expect(page.getByRole('button', { name: 'Quitar la verificación' })).toBeDisabled();
    await page.getByLabel('Código de verificación').fill(totpCode(secret));
    await page.getByRole('button', { name: 'Quitar la verificación' }).click();
    await expect(page.getByRole('button', { name: 'Activar', exact: true })).toBeVisible();
  });
});

test("an unregistered account can't turn it on: it's invited to register", async ({ page }) => {
  const ana = await createUser(await apiRequest.newContext(), 'Ana');
  await signIn(page, ana);
  await page.goto('/');
  await openSettings(page);
  await page.getByRole('tab', { name: 'Seguridad' }).click();

  await expect(page.getByRole('button', { name: 'Activar', exact: true })).toHaveCount(0);
  await page.getByRole('link', { name: 'Registrar esta cuenta' }).click();
  await expect(page).toHaveURL(/\/auth\/register$/);
});
