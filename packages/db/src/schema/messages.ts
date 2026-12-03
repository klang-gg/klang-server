/**
 * Messages.
 *
 * The table is **partitioned by `id` range**, one partition per month. It's possible because
 * the snowflake carries the timestamp inside, so the id already orders by time and bounds by
 * date without looking at `created_at` (docs/02-modelo-de-datos.md).
 *
 * What's gained: deleting old history is `DROP PARTITION` instead of a massive DELETE, and
 * recent queries only touch one or two partitions.
 *
 * Drizzle can't generate `PARTITION BY`, so the clause and the partitions are written by hand
 * in the migration. Here's the table as it's queried.
 */
import type {
  AutomodAlert,
  Embed,
  PollEndSummary,
  RichEmbed,
  StoredComponent,
  StoredInteractionMetadata,
  TicketEvent,
} from '@klang/shared';
import { sql } from 'drizzle-orm';
import {
  boolean,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  smallint,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

import { snowflake } from './columns.js';

export const messageType = pgEnum('message_type', [
  'default',
  'reply',
  'member_join',
  'call_started',
  'pin',
  /** The AutoMod notice in its alerts channel (migration 0033, docs/02, AutoMod). */
  'automod_alert',
  /** A role panel with its buttons (migration 0043, docs/02, role panels). */
  'role_panel',
  /** A ticket panel with its buttons (migration 0049, docs/02, tickets). */
  'ticket_panel',
  /** A ticket system line: opened (the welcome), claimed, closed… */
  'ticket_event',
  /**
   * Someone opened a standalone thread (migration 0069, docs/02, threads): the notice in the
   * channel, with `reply_to_id` = the thread.
   */
  'thread_created',
  /**
   * A poll ended (migration 0070, docs/02, polls): the notice in its channel, on behalf of
   * whoever created it, with `reply_to_id` = the poll and its summary in `poll_end`.
   */
  'poll_result',
  /**
   * A bot's answer to a slash command (migration 0074, docs/02, `application_commands`), with
   * `application_id` and `interaction_metadata`. Discord's 20.
   */
  'chat_input_command',
  /** The same for a user or message command. Discord's 23. */
  'context_menu_command',
]);

export const MESSAGE_MAX_LENGTH = 4000;

export const messages = pgTable(
  'messages',
  {
    id: snowflake().primaryKey(),
    channelId: snowflake().notNull(),
    /** Denormalised: avoids a join right on the fanout path. */
    guildId: snowflake().notNull(),
    /** NULL if the author was deleted. The message stays and is painted as "Deleted user". */
    authorId: snowflake(),
    type: messageType().notNull().default('default'),
    content: text().notNull().default(''),
    replyToId: snowflake(),
    mentionsEveryone: boolean().notNull().default(false),
    mentionUserIds: snowflake().array().notNull().default([]),
    mentionRoleIds: snowflake().array().notNull().default([]),
    /** `MessageFlag` bits (@klang/shared): 4 is "previews removed". */
    flags: integer().notNull().default(0),
    /**
     * Its links' previews (docs/02). NULL while they haven't been computed (or if it has no
     * links); `[]` if they were computed and none came out. They're written after sending the
     * message, without making it wait.
     */
    embeds: jsonb().$type<Embed[]>(),
    editedAt: timestamp({ withTimezone: true }),
    /** Soft delete; the real purge is done by a cron. */
    deletedAt: timestamp({ withTimezone: true }),
    /** Only `call_started`: when the call ended (NULL while it goes on). */
    callEndedAt: timestamp({ withTimezone: true }),
    /** Only `call_started`: who got to join. The gateway records it when it ends. */
    callParticipantIds: snowflake().array(),
    /**
     * When it was pinned, or NULL if it isn't pinned (October 2026). A date and not a boolean
     * because the pinned list goes from the last pinned to the first, as in Discord. Who pinned
     * it is told by the `pin` system message.
     */
    pinnedAt: timestamp({ withTimezone: true }),
    /**
     * Only `automod_alert`: which rule fired, where and what matched (migration 0033). Null in
     * all the others: adding it doesn't rewrite the table.
     */
    automod: jsonb().$type<AutomodAlert>(),
    /**
     * Only `member_join`: which welcome phrase it got (`WELCOME_PHRASE_COUNT`, migration
     * 0041). Null in all the others: adding it doesn't rewrite the table.
     */
    welcomeVariant: smallint(),
    /**
     * Only `ticket_event`: what happened in the ticket, `{ action, userId? }` (migration 0049,
     * docs/02, tickets). Null in all the others: adding it doesn't rewrite the table.
     */
    ticketEvent: jsonb().$type<TicketEvent>(),
    /**
     * The sticker it carries, if any (migration 0055, docs/02, server stickers). No
     * foreign key: the table is partitioned, and a deleted sticker leaves the message with its
     * gap ("Sticker deleted"). Null in all the others: adding it doesn't rewrite the table.
     */
    stickerId: snowflake(),
    /**
     * The incoming webhook that published it (migration 0068, docs/02, incoming webhooks); its
     * `author_id` is NULL. No foreign key: the table is partitioned, and a deleted webhook
     * leaves its messages, as in Discord. NULL in every other message.
     */
    webhookId: snowflake(),
    /**
     * The name and avatar it was published with (the webhook's, or the ones that message asked
     * for): kept here so it paints the same if the webhook changes or is deleted.
     */
    webhookAuthor: jsonb().$type<{ name: string; avatarUrl: string | null }>(),
    /**
     * The rich embeds the webhook's service wrote (`RichEmbed[]`), apart from `embeds` (the
     * link previews Klang computes, which `SUPPRESS_EMBEDS` removes): these are never touched.
     */
    richEmbeds: jsonb().$type<RichEmbed[]>(),
    /**
     * Only `poll_result`: what it keeps of the poll that ended (`PollEndSummary`, migration
     * 0070). Null in all the others: adding it doesn't rewrite the table.
     */
    pollEnd: jsonb().$type<PollEndSummary>(),
    /**
     * The application that answered an interaction with this message (migration 0074, docs/12,
     * 13): its bot is `author_id`. No foreign key (partitioned). NULL in every other message.
     */
    applicationId: snowflake(),
    /**
     * What was used and by whom, `{ id, type, userId, name }` (`StoredInteractionMetadata`): "Ana used
     * /dado". Null in every other message: adding it doesn't rewrite the table.
     */
    interactionMetadata: jsonb().$type<StoredInteractionMetadata>(),
    /**
     * A bot's components (migration 0076, docs/02, "Componentes de mensajes"): Discord's
     * buttons, selects and v2 layout, validated, camelCase, internal ids, files as
     * `{ attachmentId }` (`StoredComponent[]`, @klang/shared). Only bots and an application's
     * webhooks write it. NULL in every other message: adding it doesn't rewrite the table.
     */
    components: jsonb().$type<StoredComponent[]>(),
  },
  (table) => [
    // The index that matters: paginating backwards within a channel.
    index('messages_channel_id_id_idx').on(table.channelId, table.id.desc()),
    // A person's messages, by cursor: exporting their data and, when the account is deleted,
    // unlinking them from it (GDPR, phase 9). Without it, both would scan the whole table.
    // The already unlinked ones (author NULL) don't go in.
    index('messages_author_id_id_idx')
      .on(table.authorId, table.id)
      .where(sql`${table.authorId} IS NOT NULL`),
    // A channel's pinned ones, from the last to the first, and their count for the cap of 50.
    // Partial: almost no message is pinned, so the index is tiny.
    index('messages_pinned_idx')
      .on(table.channelId, table.pinnedAt.desc())
      .where(sql`${table.pinnedAt} IS NOT NULL`),
    // Full-text search (docs/02, search). A multi-column GIN (with btree_gin) to cross the
    // server with the words inside the index: with only the text, a common word would bring
    // the matches of the whole platform and they'd be filtered afterwards. The `klang_search`
    // configuration (simple + unaccent) is created by migration 0016, before the index (as
    // `klang_busqueda`, renamed by 0063: the index keeps it by OID); the API uses it by its OID
    // (search.ts).
    // Without the deleted ones, which aren't searched.
    index('messages_search_idx')
      .using(
        'gin',
        table.guildId,
        sql`to_tsvector('public.klang_search'::regconfig, ${table.content})`,
      )
      .where(sql`${table.deletedAt} IS NULL`),
    // The same search over a bot's v2 message, which has no `content` (migration 0078, docs/02,
    // the v2 messages' search): the text of its text displays, by the `IMMUTABLE`
    // function `klang_components_text` (the rule of `messagePlainText`, @klang/shared). Partial:
    // only the rows with components (bots), so a person's message never computes it and the
    // index is small. Built out of the migrations' transaction, partition by partition
    // (search-indexes.ts); search.ts ORs it with the one above.
    index('messages_components_search_idx')
      .using(
        'gin',
        table.guildId,
        sql`to_tsvector('public.klang_search'::regconfig, public.klang_components_text(${table.components}))`,
      )
      .where(sql`${table.components} IS NOT NULL AND ${table.deletedAt} IS NULL`),
  ],
);
