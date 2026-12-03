import { readFile } from 'node:fs/promises';

import { expect, test } from './utils/test.js';
import { API, openSettings } from './utils/users.js';

/**
 * Phase 9's GDPR from the app: the data is downloaded from Settings, and deleting the account
 * asks for confirmation, signs you out and lets you recover it on signing in again within the
 * grace period. The legal texts themselves are Klang Cloud's: legal-texts.spec.ts.
 */
const PASSWORD = 'contrasena-de-prueba';

function unique(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.floor(Math.random() * 1000).toString(36)}`;
}

test('downloading your data from Settings gives a JSON with your profile', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Entrar sin registrarme' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Amigos' })).toBeVisible();

  await openSettings(page);
  await page.getByRole('tab', { name: 'Privacidad' }).click();

  const downloadEvent = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Descargar' }).click();
  const download = await downloadEvent;
  expect(download.suggestedFilename()).toMatch(/^klang-data-.+\.json$/);

  const path = await download.path();
  const data = JSON.parse(await readFile(path, 'utf8')) as {
    format: string;
    profile: { anonymousAccount: boolean };
  };
  expect(data.format).toBe('klang-export');
  expect(data.profile.anonymousAccount).toBe(true);
});

test('deleting a registered account: confirm, sign out, and on coming back you can recover it', async ({
  page,
}) => {
  const username = unique('rgpd');

  await test.step('enter and register', async () => {
    await page.goto('/');
    await page.getByRole('button', { name: 'Entrar sin registrarme' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Amigos' })).toBeVisible();
    await page.goto('/auth/register');
    await page.getByLabel('Nombre de usuario').fill(username);
    await page.getByLabel('Nombre para mostrar').fill('Rita');
    await page.getByLabel('Correo').fill(`${username}@ejemplo.com`);
    await page.getByLabel('Contraseña').fill(PASSWORD);
    await page.getByRole('button', { name: 'Registrar mi cuenta' }).click();
    await page.waitForURL('/');
  });

  await test.step('request the deletion with the password', async () => {
    await page.goto('/messages');
    await openSettings(page);
    await page.getByRole('tab', { name: 'Privacidad' }).click();
    await page.getByRole('button', { name: 'Borrar mi cuenta' }).click();

    const dialog = page.getByRole('dialog', { name: 'Borrar tu cuenta' });
    await dialog.getByLabel('Tu contraseña').fill('no-es-esta');
    await dialog.getByRole('button', { name: 'Borrar mi cuenta' }).click();
    await expect(dialog.getByText('Esa no es tu contraseña.')).toBeVisible();

    await dialog.getByLabel('Tu contraseña').fill(PASSWORD);
    await dialog.getByRole('button', { name: 'Borrar mi cuenta' }).click();
    await expect(page.getByRole('dialog', { name: 'Tu cuenta se borrará' })).toBeVisible();
    await page.getByRole('button', { name: 'Entendido' }).click();
    await expect(page.getByRole('button', { name: 'Entrar sin registrarme' })).toBeVisible();
  });

  await test.step('sign in again and recover it', async () => {
    await page.goto('/auth/login');
    await page.getByLabel('Usuario o correo').fill(username);
    await page.getByLabel('Contraseña').fill(PASSWORD);
    await page.getByRole('button', { name: 'Entrar' }).click();

    await expect(page.getByRole('heading', { name: 'Tu cuenta se va a borrar' })).toBeVisible();
    await page.getByRole('button', { name: 'Recuperar mi cuenta' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Amigos' })).toBeVisible();
  });
});

test('deleting an unregistered account is immediate, typing its username', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Entrar sin registrarme' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Amigos' })).toBeVisible();
  const me = (await (await page.request.get(`${API}/api/v1/users/@me`)).json()) as {
    username: string;
  };

  await openSettings(page);
  await page.getByRole('tab', { name: 'Privacidad' }).click();
  await page.getByRole('button', { name: 'Borrar mi cuenta' }).click();

  const dialog = page.getByRole('dialog', { name: 'Borrar tu cuenta' });
  const deleteButton = dialog.getByRole('button', { name: 'Borrar mi cuenta' });
  await expect(deleteButton).toBeDisabled();
  await dialog.getByRole('textbox').fill(me.username);
  await deleteButton.click();

  await expect(page.getByRole('dialog', { name: 'Tu cuenta se ha borrado' })).toBeVisible();
  await page.getByRole('button', { name: 'Entendido' }).click();
  await expect(page.getByRole('button', { name: 'Entrar sin registrarme' })).toBeVisible();
  expect((await page.request.get(`${API}/api/v1/users/@me`)).status()).toBe(401);
});
