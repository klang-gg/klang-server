/**
 * Notifications (docs/02): what's for one specific person and shown in the bell. Only direct
 * mentions and replies, friend requests, staff notices and the outcome of their reports;
 * @everyone and @role stay in the channel's counter.
 */
import { sql } from 'drizzle-orm';
import { index, jsonb, pgEnum, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';

import { sessions } from './auth.js';
import { snowflake } from './columns.js';
import { users } from './users.js';

export const notificationType = pgEnum('notification_type', [
  'mention',
  'reply',
  'friend_request',
  'friend_accept',
  'warning',
  'report_update',
  /** A staff decision that isn't a warning (migration 0066): removing content, a limit… */
  'decision',
  /** Your request to join the bots beta was approved or rejected (migration 0073, 0.0.25). */
  'bot_beta_request',
]);

export const notifications = pgTable(
  'notifications',
  {
    id: snowflake().primaryKey(),
    userId: snowflake()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    type: notificationType().notNull(),
    /** Who triggers it; NULL if it's the staff. */
    actorId: snowflake().references(() => users.id, { onDelete: 'set null' }),
    guildId: snowflake(),
    channelId: snowflake(),
    /** No FK: `messages` is partitioned. */
    messageId: snowflake(),
    sanctionId: snowflake(),
    reportId: snowflake(),
    /** Just enough to paint it without more queries (excerpt, names, status). */
    data: jsonb().$type<Record<string, unknown>>(),
    readAt: timestamp({ withTimezone: true }),
  },
  (table) => [
    index('notifications_user_id_idx').on(table.userId, table.id),
    index('notifications_unread_idx')
      .on(table.userId)
      .where(sql`${table.readAt} IS NULL`),
  ],
);

/** Where a phone's notifications go (docs/02, the phone's notifications; migration 0081). */
export const pushPlatform = pgEnum('push_platform', ['ios', 'android']);

/**
 * A session's phone (docs/02, `push_devices`; docs/19, M2): one per session, registered by the
 * app when it starts. It goes with its session (`ON DELETE CASCADE`): signing out, revoking it,
 * a sanction or deleting the account take it with them. Also deleted when Apple or Google say
 * the token is no longer valid, and when its session has expired (apps/api/src/push).
 */
export const pushDevices = pgTable(
  'push_devices',
  {
    id: snowflake().primaryKey(),
    userId: snowflake()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    sessionId: snowflake()
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    platform: pushPlatform().notNull(),
    /** The system's device token (APNs or FCM), as it gives it. */
    token: text().notNull(),
    /** The app's language on that phone: the notifications' if the account chose none. */
    locale: text().notNull(),
    /** The last time the app registered it (every start with a session). */
    lastUsedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('push_devices_session_id_key').on(table.sessionId),
    // A token reaches one phone: it belongs to whichever account is signed in there now.
    uniqueIndex('push_devices_platform_token_key').on(table.platform, table.token),
    // A message's recipients' devices.
    index('push_devices_user_id_idx').on(table.userId),
  ],
);
