/**
 * The panel's sections this instance doesn't have (docs/14), from `/me`'s `instance`: without
 * billing (a self-hosted install), the business, subscriptions and Overture Pass ones (0.0.30);
 * without bots (`BOTS_ENABLED` off, the default of a self install), "Developers (beta)" (0.0.32).
 * They're left out of the menu and their addresses lead to the overview.
 *
 * Without `instance` (an older API) or without its `bots` (one from before 0.0.31), Klang Cloud:
 * everything, as it always was.
 */
import type { InstanceInfo } from '@klang/shared';

/** The admin sections that only exist where plans are sold (Klang Cloud). */
export const BILLING_ONLY = ['/business', '/subscriptions', '/overture'] as const;

/** The ones that only exist with bots on. */
export const BOTS_ONLY = ['/developers'] as const;

export type HiddenSection = (typeof BILLING_ONLY)[number] | (typeof BOTS_ONLY)[number];

export function hiddenSections(
  instance: Pick<InstanceInfo, 'billing' | 'bots'> | undefined,
): ReadonlySet<HiddenSection> {
  const hidden = new Set<HiddenSection>();
  if (instance?.billing === false) for (const to of BILLING_ONLY) hidden.add(to);
  if (instance?.bots === false) for (const to of BOTS_ONLY) hidden.add(to);
  return hidden;
}
