/**
 * Saved messages (docs/02, `saved_messages`; Klang 0.0.19).
 *
 * A reference to the message, not a copy: it's read when listing, so it comes out as it is
 * now and stops showing if it's deleted or if you lose access. 500 at most per person, free.
 */
import { index, pgTable, uniqueIndex } from 'drizzle-orm/pg-core';

import { snowflake } from './columns.js';
import { users } from './users.js';

export const savedMessages = pgTable(
  'saved_messages',
  {
    /** When it was saved: the list order and its cursor. */
    id: snowflake().primaryKey(),
    userId: snowflake()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** No FK: `messages` is partitioned, as in `reactions`. */
    messageId: snowflake().notNull(),
    /** Its conversation, to check access without reading the message first. */
    channelId: snowflake().notNull(),
  },
  (table) => [
    // Saving it twice doesn't make two rows.
    uniqueIndex('saved_messages_user_id_message_id_idx').on(table.userId, table.messageId),
    // The list, from the last saved to the first.
    index('saved_messages_user_id_id_idx').on(table.userId, table.id.desc()),
  ],
);
