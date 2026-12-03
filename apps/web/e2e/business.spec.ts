import { ADMIN_PANEL, totpCode, createStaffMember } from './utils/staff.js';
import { expect, request as apiRequest, test } from './utils/test.js';

/**
 * Phase 8's business dashboard (docs/06): admins only, with the MRR, the cost per active user
 * and the minutes per server. A moderator doesn't see it.
 */
test("an admin sees the business dashboard, and a moderator doesn't", async ({ browser }) => {
  const admin = await createStaffMember(await apiRequest.newContext(), 'admin', true);
  const page = await (await browser.newContext()).newPage();
  await page.goto(`${ADMIN_PANEL}/sign-in`);
  await page.getByLabel('Usuario o correo').fill(admin.email);
  await page.getByLabel('Contraseña').fill(admin.password);
  await page.getByRole('button', { name: 'Continuar' }).click();
  await page.getByLabel('Código de verificación').fill(totpCode(admin.secret ?? ''));
  await page.getByRole('button', { name: 'Entrar' }).click();

  await page.getByRole('link', { name: 'Negocio' }).click();
  await expect(page.getByRole('heading', { name: 'Negocio' })).toBeVisible();
  await expect(page.getByText('MRR', { exact: true })).toBeVisible();
  await expect(page.getByText('Coste por usuario activo')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Servidores que más voz gastan' })).toBeVisible();

  const mod = await createStaffMember(await apiRequest.newContext(), 'moderator', true);
  const other = await (await browser.newContext()).newPage();
  await other.goto(`${ADMIN_PANEL}/sign-in`);
  await other.getByLabel('Usuario o correo').fill(mod.email);
  await other.getByLabel('Contraseña').fill(mod.password);
  await other.getByRole('button', { name: 'Continuar' }).click();
  await other.getByLabel('Código de verificación').fill(totpCode(mod.secret ?? ''));
  await other.getByRole('button', { name: 'Entrar' }).click();
  await expect(other.getByRole('link', { name: 'Resumen' })).toBeVisible();
  await expect(other.getByRole('link', { name: 'Negocio' })).toHaveCount(0);
  await other.goto(`${ADMIN_PANEL}/business`);
  await expect(other.getByRole('alert')).toBeVisible();
});
