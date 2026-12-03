import { ADMIN_PANEL, totpCode, createStaffMember, sql } from './utils/staff.js';
import { expect, request as apiRequest, test } from './utils/test.js';
import { API } from './utils/users.js';

/**
 * The games catalogue in the staff admin panel (docs/02, staff overrides): an admin
 * adds a game, finds it with the search box, picks its cover among IGDB's candidates and
 * launches "Find missing covers", which is seen finishing without reloading (the
 * status arrives live).
 *
 * It needs IGDB: the real one with its keys, or the simulated one (`pnpm --filter @klang/api
 * fake-igdb`, with `IGDB_API_URL` and `IGDB_TOKEN_URL`), which is how it runs in CI. Both
 * know "Hades".
 */
const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const NAME = `Hades e2e ${suffix}`;

test.afterAll(() => {
  // What staff create nobody else deletes: neither the sweep nor the panel.
  sql(`DELETE FROM games WHERE name = '${NAME}';`);
});

test('search a game, pick its cover and look for the missing ones', async ({ browser }) => {
  test.setTimeout(120_000);
  const admin = await createStaffMember(await apiRequest.newContext(), 'admin', true);
  const page = await (await browser.newContext()).newPage();
  await page.goto(`${ADMIN_PANEL}/sign-in`);
  await page.getByLabel('Usuario o correo').fill(admin.email);
  await page.getByLabel('Contraseña').fill(admin.password);
  await page.getByRole('button', { name: 'Continuar' }).click();
  await page.getByLabel('Código de verificación').fill(totpCode(admin.secret ?? ''));
  await page.getByRole('button', { name: 'Entrar' }).click();

  await page.getByRole('link', { name: 'Juegos' }).click();
  await expect(page.getByRole('heading', { name: 'Juegos', exact: true })).toBeVisible();
  // Without IGDB in the API (neither real keys nor the simulated one) there are no
  // candidates and no pass.
  const { igdb } = (await (
    await page.request.get(`${API}/api/admin/v1/games/tasks`, { headers: { origin: ADMIN_PANEL } })
  ).json()) as { igdb: boolean };
  test.skip(
    !igdb,
    'No IGDB in the API: start it with the keys or with the simulated one (fake-igdb, IGDB_API_URL and IGDB_TOKEN_URL).',
  );
  await expect(page.getByText('Con portada', { exact: true }).first()).toBeVisible();

  // One that isn't in the catalogue.
  await page.getByRole('button', { name: 'Añadir un juego' }).click();
  const dialog = page.getByRole('dialog', { name: 'Añadir un juego' });
  await dialog.getByLabel('Nombre').fill(NAME);
  await dialog.getByLabel('Ejecutable').fill(`hades-e2e-${suffix}.exe`);
  await dialog.getByRole('button', { name: 'Añadir el juego' }).click();
  await expect(page.getByRole('heading', { name: NAME })).toBeVisible();
  await expect(page.getByText('Añadido por el equipo')).toBeVisible();

  // Search it in the list, by its executable.
  await page.getByRole('link', { name: 'Juegos', exact: true }).first().click();
  await page.getByLabel('Buscar por nombre, ejecutable o id').fill(`hades-e2e-${suffix}`);
  const list = page.getByRole('list', { name: 'Juegos' });
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(list.getByText(NAME)).toBeVisible();
  await expect(list.getByText('Sin mirar')).toBeVisible();
  await list.getByRole('link').click();

  // The cover: picked among IGDB's candidates.
  await expect(page.getByText('Sin mirar todavía en IGDB.')).toBeVisible();
  await page.getByLabel('Buscar en IGDB').fill('Hades');
  await page.getByRole('button', { name: 'Buscar en IGDB' }).click();
  const candidates = page.getByRole('list', { name: 'Candidatos de IGDB' });
  await expect(candidates.getByRole('listitem').first()).toBeVisible();
  await candidates.getByRole('button', { name: 'Usar esta' }).first().click();
  await expect(page.getByText(/^Elegida por el equipo/)).toBeVisible();
  await expect(candidates.getByText('La de ahora')).toBeVisible();
  await expect(page.getByText('Portada fijada')).toBeVisible();
  await expect(page.getByText(/Lo cambió: la portada/)).toBeVisible();

  // In the list, now with its IGDB id and pinned.
  await page.getByRole('link', { name: 'Juegos', exact: true }).first().click();
  await page.getByLabel('Buscar por nombre, ejecutable o id').fill(`hades-e2e-${suffix}`);
  // First, the search must have filtered: until then the list is everyone's, and in the
  // development database there are more games pinned by staff.
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(list.getByText('Fijada por el equipo')).toBeVisible();

  // Look for the missing ones: it's seen running and finishing, without reloading. If
  // another task is running (the sweep of a freshly started stack downloads Discord's list),
  // the button waits for it to finish.
  const button = page.getByRole('button', { name: 'Buscar portadas que faltan' });
  await expect(button).toBeEnabled({ timeout: 90_000 });
  const response = page.waitForResponse(
    (r) => r.url().endsWith('/api/admin/v1/games/tasks') && r.request().method() === 'POST',
  );
  await button.click();
  const { id } = (await (await response).json()) as { id: string };
  // This test's one, and not the last one from before: with a "Find missing covers"
  // already done (from another run of this test), its "Done" and its "Started by Mod" were
  // already on screen before clicking, and that one was being checked. We wait for the
  // server to consider it finished and for the screen to stop showing it running.
  await expect
    .poll(
      async () => {
        const tasks = await page.request.get(`${API}/api/admin/v1/games/tasks`, {
          headers: { origin: ADMIN_PANEL },
        });
        return ((await tasks.json()) as { last: { id: string } | null }).last?.id;
      },
      { timeout: 90_000 },
    )
    .toBe(id);
  const status = page.getByRole('status').first();
  await expect(status.getByText('En marcha')).toBeHidden();
  await expect(status.getByText('La última: Buscar portadas que faltan')).toBeVisible();
  await expect(status.getByText('Hecha', { exact: true })).toBeVisible();
  await expect(status.getByText(`La lanzó Mod.`, { exact: false })).toBeVisible();
  await expect(status.getByRole('heading', { name: 'Las portadas de IGDB' })).toBeVisible();
  await expect(status.getByText('Encontradas', { exact: true })).toBeVisible();
  await expect(status.getByText('Sin encontrar', { exact: true })).toBeVisible();

  // And in the staff log.
  await page.getByRole('link', { name: 'Registro del equipo' }).click();
  await expect(
    page.locator('[data-audit-row]').getByText('Lanzó una tarea del catálogo de juegos').first(),
  ).toBeVisible();
  await expect(
    page.locator('[data-audit-row]').getByText('Cambió un juego del catálogo').first(),
  ).toBeVisible();
  await expect(
    page.locator('[data-audit-row]').getByText('Añadió un juego al catálogo').first(),
  ).toBeVisible();
});
