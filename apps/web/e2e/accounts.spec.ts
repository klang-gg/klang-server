import { expect, test } from './utils/test.js';
import { API, openSettings, openOwnProfile } from './utils/users.js';

/**
 * Phase 1 acceptance criterion, exactly as `docs/07-roadmap.md` asks for it:
 *
 *   "You get in without signing up, change your avatar, close the browser, come back
 *    and you're still the same user. Then you sign up with email and keep the
 *    avatar and the id."
 *
 * Closing the browser is reproduced by closing the context and opening another one with the
 * same storage state, which is exactly what a browser keeps between sessions.
 */
const PASSWORD = 'contrasena-de-prueba';

function unique(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.floor(Math.random() * 1000).toString(36)}`;
}

test('enter without registering, survive closing and register keeping id and avatar', async ({
  browser,
}) => {
  const context = await browser.newContext();
  const page = await context.newPage();

  await test.step('enter without registering', async () => {
    await page.goto('/');
    await page.getByRole('button', { name: 'Entrar sin registrarme' }).click();

    // Entering leaves the user on their friends list, which is where everything starts.
    await expect(page.getByRole('heading', { level: 1, name: 'Amigos' })).toBeVisible();

    await openOwnProfile(page);
  });

  const anonymousId = await test.step("read the account's id", async () => {
    const response = await page.request.get(`${API}/api/v1/users/@me`);
    const user = (await response.json()) as { id: string };
    expect(user.id).toMatch(/^\d+$/);
    return user.id;
  });

  await test.step('change the avatar', async () => {
    // A real 1x1 PNG: the API checks the magic bytes, not the extension.
    await page.getByLabel('Cambiar avatar').setInputFiles({
      name: 'avatar.png',
      mimeType: 'image/png',
      buffer: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64',
      ),
    });
    await expect(page.getByRole('img', { name: 'Tu avatar' })).toHaveAttribute(
      'src',
      /klang-attachments\/avatars\//,
    );
  });

  const avatarUrl = await test.step('read the saved avatar', async () => {
    const response = await page.request.get(`${API}/api/v1/users/@me`);
    const user = (await response.json()) as { avatarUrl: string };
    expect(user.avatarUrl).toContain('/avatars/');
    return user.avatarUrl;
  });

  const storage = await context.storageState();
  await context.close();

  const reopened = await browser.newContext({ storageState: storage });
  const returning = await reopened.newPage();

  await test.step('come back and still be the same one', async () => {
    await returning.goto('/messages');
    const response = await returning.request.get(`${API}/api/v1/users/@me`);
    const user = (await response.json()) as { id: string; avatarUrl: string };
    expect(user.id).toBe(anonymousId);
    expect(user.avatarUrl).toBe(avatarUrl);
  });

  const username = unique('probador');

  await test.step('register with email', async () => {
    await returning.goto('/auth/register');
    await expect(returning.getByRole('heading', { name: 'Registrar tu cuenta' })).toBeVisible();

    await returning.getByLabel('Nombre de usuario').fill(username);
    await returning.getByLabel('Nombre para mostrar').fill('Probador');
    await returning.getByLabel('Correo').fill(`${username}@ejemplo.com`);
    await returning.getByLabel('Contraseña').fill(PASSWORD);
    await returning.getByRole('button', { name: 'Registrar mi cuenta' }).click();

    await expect(returning.getByRole('heading', { name: 'Hola, Probador' })).toBeVisible();
  });

  await test.step('keeps the id and the avatar', async () => {
    const response = await returning.request.get(`${API}/api/v1/users/@me`);
    const user = (await response.json()) as {
      id: string;
      avatarUrl: string;
      isAnonymous: boolean;
      email: string;
    };

    expect(user.id).toBe(anonymousId);
    expect(user.avatarUrl).toBe(avatarUrl);
    expect(user.isAnonymous).toBe(false);
    expect(user.email).toBe(`${username}@ejemplo.com`);
  });

  await test.step('the new password works to sign in again', async () => {
    await openSettings(returning);
    await returning.getByRole('button', { name: 'Cerrar sesión' }).click();
    await expect(returning.getByRole('heading', { name: 'Habla con los tuyos' })).toBeVisible();

    await returning.goto('/auth/login');
    // Upper case on purpose: the username is case-insensitive.
    await returning.getByLabel('Usuario o correo').fill(username.toUpperCase());
    await returning.getByLabel('Contraseña').fill(PASSWORD);
    await returning.getByRole('button', { name: 'Entrar' }).click();

    await expect(returning.getByRole('heading', { name: 'Hola, Probador' })).toBeVisible();

    const response = await returning.request.get(`${API}/api/v1/users/@me`);
    const user = (await response.json()) as { id: string };
    expect(user.id).toBe(anonymousId);
  });

  await reopened.close();
});
