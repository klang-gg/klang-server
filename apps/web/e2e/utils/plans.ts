import { expect, request, type APIRequestContext } from '@playwright/test';

import { ADMIN_PANEL, createStaffMember } from './staff.js';
import { API } from './users.js';

/**
 * Plans and tiers for the tests whose subject isn't paying (banners, animated avatars, the custom
 * invite, the tier mark…): an admin gifts them from the panel's API (`plan_grants`, docs/02),
 * the same path the staff uses. They go through the real API, so the gateway tells everyone at
 * once, as a purchase would; and they need no Stripe, so they run in CI too. What's paid for real
 * (Stripe's test mode) is in subscriptions, manage-subscription and overture (`utils/stripe.ts`).
 */
const ADMIN_ORIGIN = { origin: ADMIN_PANEL, 'content-type': 'application/json' };

/** One admin per worker, signed in with 2FA, as in the panel. */
let admin: Promise<APIRequestContext> | null = null;

function staff(): Promise<APIRequestContext> {
  admin ??= (async () => {
    const context = await request.newContext();
    await createStaffMember(context, 'admin', true);
    return context;
  })();
  return admin;
}

async function grant(data: Record<string, unknown>): Promise<string> {
  const response = await (
    await staff()
  ).post(`${API}/api/admin/v1/grants`, {
    headers: ADMIN_ORIGIN,
    data: { ...data, reason: 'e2e: what the test needs' },
  });
  expect(response.status(), await response.text()).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

/** Plus or Pro for a person, until a date or with no end. Returns the gift's id. */
export function giftPlan(
  userId: string,
  plan: 'plus' | 'pro',
  until: Date | null = null,
): Promise<string> {
  return grant({ userId, plan, until: until?.toISOString() ?? null });
}

/** Tier 1 or 2 for a server, until a date or with no end. Returns the gift's id. */
export function giftTier(guildId: string, tier: 1 | 2, until: Date | null = null): Promise<string> {
  return grant({ guildId, tier, until: until?.toISOString() ?? null });
}

/** Takes a gift away now, as the panel's "Remove". */
export async function endGift(id: string): Promise<void> {
  const response = await (
    await staff()
  ).post(`${API}/api/admin/v1/grants/${id}/revoke`, {
    headers: ADMIN_ORIGIN,
    data: { reason: 'e2e: the test is done with it' },
  });
  expect(response.status(), await response.text()).toBe(204);
}
