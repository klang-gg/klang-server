/**
 * What a `RESUME` needs to know about the person that a new connection doesn't (moved here from
 * index.ts in Klang 0.0.30, so the startup warm-up can prepare it too: `warm-up.ts`).
 */
import { eq, schema, type Database } from '@klang/db';
import {
  DEFAULT_PRESENCE_AUDIENCE,
  storedCustomStatus,
  type CustomStatus,
  type PresenceAudience,
  type UserStatus,
} from '@klang/shared';

import { db } from './db.js';

/**
 * The status the person chose (`users.status`), whether they show what they play
 * (`user_settings.show_activity`), who sees their status (`presence_audience`) and their custom
 * status (Klang 0.0.28). One query, by the two primary keys.
 */
export async function preferencesOf(
  userId: bigint,
  database: Database = db,
): Promise<{
  status: UserStatus;
  showActivity: boolean;
  presenceAudience: PresenceAudience;
  customStatus: CustomStatus | null;
}> {
  const [row] = await database
    .select({
      status: schema.users.status,
      showActivity: schema.userSettings.showActivity,
      customStatusText: schema.users.customStatusText,
      customStatusEmoji: schema.users.customStatusEmoji,
      customStatusExpiresAt: schema.users.customStatusExpiresAt,
      presenceAudience: schema.userSettings.presenceAudience,
    })
    .from(schema.users)
    .leftJoin(schema.userSettings, eq(schema.userSettings.userId, schema.users.id))
    .where(eq(schema.users.id, userId))
    .limit(1);
  return {
    status: row?.status ?? 'online',
    showActivity: row?.showActivity ?? true,
    customStatus: row ? storedCustomStatus(row, Date.now()) : null,
    presenceAudience: row?.presenceAudience ?? DEFAULT_PRESENCE_AUDIENCE,
  };
}
