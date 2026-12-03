import { expect, request as apiRequest, test } from './utils/test.js';
import { openSettings, createUser, signIn } from './utils/users.js';

/**
 * From the browser, the rail offers the desktop app (like Discord): it leads to the landing's
 * downloads page in the app's language. And Settings says which version of Klang it is
 * (docs/13, versions).
 */
test('the rail leads to downloading the app, and Settings says the version', async ({ page }) => {
  const ctx = await apiRequest.newContext();
  const ana = await createUser(ctx, 'Ana');
  await signIn(page, ana);
  await page.goto('/messages');

  const download = page
    .getByRole('navigation', { name: 'Servidores' })
    .getByRole('link', { name: 'Descargar la app' });
  await expect(download).toHaveAttribute('href', /\/es\/download\/$/);
  await expect(download).toHaveAttribute('target', '_blank');

  await openSettings(page);
  await expect(page.getByRole('dialog').getByText(/^Klang \d+\.\d+\.\d+$/)).toBeVisible();
});
