import { confirmDecision, fillDecision } from './utils/decisions.js';
import { ADMIN_PANEL, createStaffMember, signInToAdmin, sql } from './utils/staff.js';
import { expect, request as apiRequest, test, type Page } from './utils/test.js';
import { API, ORIGIN, createUser } from './utils/users.js';

/**
 * The staff removing the profile pieces of Klang 0.0.28 from the panel (docs/18): the pronouns
 * from the person's page, and their bio in one server from "Profiles in servers", with the
 * notice's preview naming the server. The API's side (storage, evidence, the log) is in
 * profile-removals.test.ts.
 *
 * If `E2E_CAPTURAS` names a folder, it leaves there the screenshots (desktop).
 */

const SCREENSHOTS = process.env['E2E_CAPTURAS'];

async function screenshot(page: Page, name: string): Promise<void> {
  if (!SCREENSHOTS) return;
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${SCREENSHOTS}/${name}.png`, fullPage: true });
}

test('the panel removes the pronouns and a profile in one server', async ({ browser }) => {
  test.setTimeout(180_000);
  const ctx = await apiRequest.newContext();
  const ana = await createUser(ctx, 'Ana Huerto');
  const bob = await createUser(await apiRequest.newContext(), 'Bob Huerto');
  // Only a registered account creates servers.
  const suffix = Date.now().toString(36);
  const claimed = await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: {
      username: `huerto${suffix}`,
      displayName: 'Ana Huerto',
      email: `huerto${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  expect(claimed.ok()).toBe(true);
  const created = await ctx.post(`${API}/api/v1/guilds`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: { name: 'Jardín' },
  });
  expect(created.status(), await created.text()).toBe(201);
  const guild = (await created.json()) as { id: string; channels: { id: string; type: string }[] };
  const general = guild.channels.find((c) => c.type === 'text')?.id ?? '';
  const invite = await ctx.post(`${API}/api/v1/channels/${general}/invites`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: {},
  });
  const { code } = (await invite.json()) as { code: string };
  expect(
    (
      await (
        await apiRequest.newContext()
      ).post(`${API}/api/v1/invites/${code}`, {
        headers: { ...ORIGIN, cookie: bob.cookie },
      })
    ).ok(),
  ).toBe(true);
  sql(`UPDATE users SET pronouns = 'él' WHERE id = ${bob.id};`);
  sql(
    `UPDATE guild_members SET bio = 'Compra seguidores en estafa.example' WHERE guild_id = ${guild.id} AND user_id = ${bob.id};`,
  );

  const mod = await createStaffMember(await apiRequest.newContext(), 'moderator', true);
  const panel = await (await browser.newContext()).newPage();
  await panel.setViewportSize({ width: 1280, height: 900 });
  await signInToAdmin(panel, mod);

  await test.step('the person’s page lists the profile in the server', async () => {
    await panel.goto(`${ADMIN_PANEL}/users/${bob.id}`);
    const row = panel.locator(`[data-guild-profile="${guild.id}"]`);
    await expect(row).toContainText('Jardín');
    await expect(row).toContainText('Compra seguidores en estafa.example');
    await expect(panel.locator('[data-profile-extras]')).toContainText('él');
    await screenshot(panel, 'panel-5-perfiles-en-servidores');
  });

  await test.step('the bio in the server: the preview names it, and it goes', async () => {
    await panel.getByRole('button', { name: 'Quitar del perfil en Jardín…' }).click();
    await panel.getByRole('menuitem', { name: 'La biografía en este servidor' }).click();
    const dialog = panel.getByRole('dialog', {
      name: 'Quitar la biografía de Bob Huerto en Jardín',
    });
    await expect(dialog.getByText('En Jardín se ve en su lugar su perfil global.')).toBeVisible();
    await fillDecision(dialog, {
      reason: 'Spam',
      internalNote: 'Spam en la biografía del servidor.',
    });
    // Bob never chose a language: the notice goes in English.
    await expect(dialog.locator('[data-decision-notice]')).toContainText(
      'We’ve removed your bio in Jardín',
    );
    await screenshot(panel, 'panel-6-quitar-en-servidor');
    await confirmDecision(dialog);
    await expect(panel.locator(`[data-guild-profile="${guild.id}"]`)).toHaveCount(0);
    expect(
      sql(
        `SELECT coalesce(bio, 'null') FROM guild_members WHERE guild_id = ${guild.id} AND user_id = ${bob.id};`,
      ),
    ).toBe('null');
  });

  await test.step('the pronouns, from the profile’s menu', async () => {
    await panel.getByRole('button', { name: 'Quitar del perfil…' }).click();
    await panel.getByRole('menuitem', { name: 'Los pronombres' }).click();
    const dialog = panel.getByRole('dialog', { name: 'Quitar los pronombres de Bob Huerto' });
    await fillDecision(dialog, { reason: 'Spam', internalNote: 'Pronombres con publicidad.' });
    await expect(dialog.locator('[data-decision-notice]')).toContainText(
      'We’ve removed your pronouns',
    );
    await confirmDecision(dialog);
    await expect(panel.locator('[data-profile-extras]')).toHaveCount(0);
  });
});
