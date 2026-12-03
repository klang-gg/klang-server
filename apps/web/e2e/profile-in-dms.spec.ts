import { expect, test } from './utils/test.js';
import { API, ORIGIN, createUser, makeFriends, openDm, signIn } from './utils/users.js';

/**
 * Acceptance 1 of Klang 0.0.28 (docs/07), the part of the DMs: a custom status and pronouns
 * reach whoever has a DM open with you at once, without reloading: under your name in their list
 * of conversations, and in the DM's profile column; and removing the status takes it away from
 * both. Ana is connected: the status travels with the presence. (The members list, the card and the expiry are in profile-and-status.spec.ts.)
 */
test('a status and pronouns reach an open DM at once: its row in the list and the profile column', async ({
  browser,
  page,
  playwright,
}) => {
  const ca = await playwright.request.newContext();
  const cl = await playwright.request.newContext();
  const ana = await createUser(ca, 'Ana');
  const luis = await createUser(cl, 'Luis');
  await makeFriends({ context: ca, user: ana }, { context: cl, user: luis });
  const dm = await openDm(cl, luis, [ana.id]);
  const asAna = { ...ORIGIN, cookie: ana.cookie };

  // Ana is connected (a status travels with the presence: whoever is offline shows none).
  const anaContext = await browser.newContext({ locale: 'es-ES' });
  const anaPage = await anaContext.newPage();
  await signIn(anaPage, ana);
  await anaPage.goto('/messages');

  await signIn(page, luis);
  await page.setViewportSize({ width: 1400, height: 860 });
  await page.goto(`/messages/${dm.channelId}`);
  const row = page
    .getByRole('navigation', { name: 'Conversaciones' })
    .getByRole('link', { name: /Ana/ });
  const column = page.getByRole('complementary', { name: 'Perfil de Ana' });
  await expect(row).toBeVisible();
  await expect(column).toBeVisible();
  await expect(column.locator('[data-pronouns]')).toHaveCount(0);

  await test.step('Ana sets a status and her pronouns: Luis sees them without reloading', async () => {
    const response = await ca.patch(`${API}/api/v1/users/@me`, {
      headers: asAna,
      data: {
        pronouns: 'ella',
        customStatus: { text: 'De vacaciones', emoji: { name: '🏖️' }, expiresIn: 'never' },
      },
    });
    expect(response.ok()).toBe(true);
    await expect(row.locator('[data-custom-status]')).toContainText('De vacaciones');
    await expect(column.locator('[data-profile-custom-status]')).toContainText('De vacaciones');
    await expect(column.locator('[data-pronouns]')).toHaveText('ella');
  });

  await test.step('she removes the status: it goes from both places, the pronouns stay', async () => {
    const response = await ca.patch(`${API}/api/v1/users/@me`, {
      headers: asAna,
      data: { customStatus: null },
    });
    expect(response.ok()).toBe(true);
    await expect(row.locator('[data-custom-status]')).toHaveCount(0);
    await expect(column.locator('[data-profile-custom-status]')).toHaveCount(0);
    await expect(column.locator('[data-pronouns]')).toHaveText('ella');
  });

  await anaContext.close();
});
