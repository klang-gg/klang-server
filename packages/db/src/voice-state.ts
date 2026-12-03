/**
 * Removing the status of voice channels that have been left empty (docs/05, voice channel
 * status). Used by the API: when it takes people out of voice itself (moderating, kicking, the
 * LiveKit webhook), when the gateway reports the last one has left and in the every-minute
 * sweep. The gateway doesn't write to Postgres (docs/01): it notifies through Valkey.
 */
import { and, inArray, isNotNull } from 'drizzle-orm';

import type { Database } from './client.js';

import { schema } from './index.js';

/**
 * Removes the status of those channels, only from the ones that have one, and returns which
 * they were (with their server, to notify). By primary key: one or five hundred, one query.
 */
export async function clearVoiceStatuses(
  db: Database,
  channelIds: readonly bigint[],
): Promise<{ channelId: bigint; guildId: bigint }[]> {
  if (channelIds.length === 0) return [];
  const c = schema.channels;
  return db
    .update(c)
    .set({ voiceStatus: null })
    .where(and(inArray(c.id, [...channelIds]), isNotNull(c.voiceStatus)))
    .returning({ channelId: c.id, guildId: c.guildId });
}
