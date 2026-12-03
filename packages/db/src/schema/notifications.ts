/**
 * Notifications (docs/02): what's for one specific person and shown in the bell. Only direct
 * mentions and replies, friend requests, staff notices and the outcome of their reports;
 * @everyone and @role stay in the channel's counter.
 */
import { sql } from 'drizzle-orm';
import { index, jsonb, pgEnum, pgTable, timestamp } from 'drizzle-orm/pg-core';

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
