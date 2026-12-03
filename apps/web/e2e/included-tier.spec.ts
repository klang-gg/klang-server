import { generate } from '@klang/shared';

import { sql } from './utils/staff.js';
import { expect, request as apiRequest, test } from './utils/test.js';
import { API, ORIGIN, createUser, signIn } from './utils/users.js';

/**
 * Picking the server for the Tier 1 included in Pro (Settings › Subscription) must not move
 * the Settings dialog. It did (October 2026): each option is an invisible radio (`sr-only`,
 * absolute position) and, without a `relative` row containing it, the browser scrolled the
 * whole dialog to show it on clicking, and left half the window empty.
 *
 * The included Tier 1 is only a paid Pro's (a gifted one doesn't bring it): the row of a Stripe
 * subscription is written directly, as the webhook leaves it. Nothing here calls Stripe (choosing
 * the server doesn't), so it needs no test key.
 */

test("changing the included Tier 1's server doesn't move the settings", async ({ page }) => {
  const ctx = await apiRequest.newContext();
  const ana = await createUser(ctx, 'Ana');
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  await ctx.post(`${API}/api/v1/users/@me/claim`, {
    headers: { ...ORIGIN, cookie: ana.cookie },
    data: {
      username: `tier${suffix}`,
      displayName: 'Ana',
      email: `tier${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    },
  });
  for (const name of ['Uno', 'Dos', 'Tres']) {
    await ctx.post(`${API}/api/v1/guilds`, {
      headers: { ...ORIGIN, cookie: ana.cookie },
      data: { name },
    });
  }
  const end = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  const fake = `sub_e2e_${generate().toString()}`;
  sql(
    `insert into subscriptions (id, user_id, provider, provider_subscription_id, provider_customer_id, plan, status, amount, currency, recurring_interval, current_period_end, cancel_at_period_end) values (${generate().toString()}, ${ana.id}, 'stripe', '${fake}', 'cus_e2e_${ana.id}', 'pro', 'active', 999, 'eur', 'month', '${end}', false)`,
  );

  await signIn(page, ana);
  await page.goto('/settings/subscription');
  const row = page.locator('label').filter({ hasText: 'Dos' });
  await row.scrollIntoViewIfNeeded();
  const tab = page.getByRole('tab', { name: 'Perfil' });
  const before = await tab.boundingBox();

  await row.click();
  await expect(row.getByRole('radio')).toBeChecked();
  expect((await tab.boundingBox())?.y).toBe(before?.y);
});
