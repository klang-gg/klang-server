/**
 * The notification level of each person in each server (docs/02, notification level; Klang
 * 0.0.24), like Discord's "Notification settings" of a server: every message, only mentions
 * or nothing.
 *
 * It's stored in your member row (`guild_members.notification_level`, migration 0070), so it
 * applies on all your devices. NULL is "only mentions", what Klang always did: nobody's
 * notifications changed on deploying it. The server's own `default_message_notifications`
 * (imported from Discord) doesn't decide it.
 *
 * It only decides what sounds and notifies (the client, with `wantsToKnow`): the unread
 * counters and the bell stay as they are, like in Discord.
 */
import { z } from 'zod';

import type { Message } from './message.js';
import { snowflakeSchema } from './user.js';

/** The three levels, from most to least. */
export const NOTIFICATION_LEVELS = ['all', 'mentions', 'nothing'] as const;
export const notificationLevelSchema = z.enum(NOTIFICATION_LEVELS);
export type NotificationLevel = z.infer<typeof notificationLevelSchema>;

/** What everyone has until they choose: only mentions. */
export const DEFAULT_NOTIFICATION_LEVEL: NotificationLevel = 'mentions';

/**
 * The body of `PUT /users/@me/guilds/:guildId/notification-level`: one of the three. Choosing
 * `mentions` goes back to the default (NULL in the database).
 */
export const notificationLevelRequestSchema = z.strictObject({
  level: notificationLevelSchema,
});
export type NotificationLevelRequest = z.infer<typeof notificationLevelRequestSchema>;

/** What's stored for a level: the default is NULL, so there's a single way to say it. */
export function storedNotificationLevel(level: NotificationLevel): 'all' | 'nothing' | null {
  return level === 'mentions' ? null : level;
}

/** A stored level as it goes out: NULL (or anything unknown) is the default. */
export function readNotificationLevel(stored: string | null | undefined): NotificationLevel {
  return stored === 'all' || stored === 'nothing' ? stored : DEFAULT_NOTIFICATION_LEVEL;
}

/**
 * A server's level, in the `READY` (only the ones that aren't the default) and in
 * `USER_NOTIFICATION_LEVEL_UPDATE` (as it ended up, also `mentions`).
 */
export const guildNotificationLevelSchema = z.object({
  guildId: snowflakeSchema,
  level: notificationLevelSchema,
});
export type GuildNotificationLevel = z.infer<typeof guildNotificationLevelSchema>;

/**
 * The level that applies to one message. "All messages" is about what people write (a
 * message or a reply, also a webhook's): a system notice (someone joined, a pin, the end of a
 * poll…) doesn't call for you, so for it the level is the usual "only mentions". "Nothing"
 * applies to everything.
 */
export function levelForMessage(
  level: NotificationLevel,
  type: Message['type'],
): NotificationLevel {
  if (level === 'all' && type !== 'default' && type !== 'reply') return 'mentions';
  return level;
}
