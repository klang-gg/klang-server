/**
 * The global banner (docs/02, `platform_banners`; docs/03, decisions, limits and banner): each
 * gateway keeps in memory the live and upcoming ones, so every `READY` carries them without a
 * query. They're read from Postgres when starting and replaced with each
 * `PLATFORM_BANNERS_UPDATE` the API publishes on `platform:broadcast` (the whole list, already
 * validated by the API; here only its shape is checked again).
 */
import { and, asc, gt, isNull, schema } from '@klang/db';
import {
  BANNERS_MAX,
  PLATFORM_BROADCAST_CHANNEL,
  platformBannersUpdatePayloadSchema,
} from '@klang/protocol';
import type { PlatformBanner } from '@klang/shared';

import { db } from './db.js';
import { logger } from './logger.js';
import { subscriber } from './valkey.js';

let current: readonly PlatformBanner[] = [];
/** How many updates have arrived: the startup read doesn't overwrite a newer one. */
let updates = 0;

/** The live and upcoming ones now: what goes in the READY. */
export function currentBanners(): readonly PlatformBanner[] {
  const now = Date.now();
  return current.filter((banner) => Date.parse(banner.endsAt) > now);
}

/**
 * A `PLATFORM_BANNERS_UPDATE` from the API: the list replaces the one in memory. Returns false
 * (and changes nothing) if it isn't what the API sends.
 */
export function receiveBanners(data: unknown): boolean {
  const parsed = platformBannersUpdatePayloadSchema.safeParse(data);
  if (!parsed.success) {
    logger.warn('an unreadable banners update on the broadcast channel');
    return false;
  }
  updates += 1;
  current = parsed.data.banners.map((banner) => ({
    ...banner,
    text: { en: banner.text['en'] ?? '', ...banner.text },
  }));
  return true;
}

/** When starting: from Postgres (`platform_banners_live_idx`), and listening to the API. */
export async function loadBanners(): Promise<void> {
  await subscriber.subscribe(PLATFORM_BROADCAST_CHANNEL);
  const before = updates;
  const rows = await db
    .select()
    .from(schema.platformBanners)
    .where(
      and(
        isNull(schema.platformBanners.cancelledAt),
        gt(schema.platformBanners.endsAt, new Date()),
      ),
    )
    .orderBy(asc(schema.platformBanners.startsAt))
    .limit(BANNERS_MAX);
  if (updates !== before) return;
  current = rows.map((row) => ({
    id: row.id.toString(),
    text: { en: row.text['en'] ?? '', ...row.text },
    linkUrl: row.linkUrl,
    startsAt: row.startsAt.toISOString(),
    endsAt: row.endsAt.toISOString(),
  }));
}
