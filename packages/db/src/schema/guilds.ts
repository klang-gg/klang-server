/**
 * Conversation containers.
 *
 * There aren't "servers", "groups" and "DMs" as three different things: there are `guilds`
 * with a `type` (docs/02-modelo-de-datos.md). It's the project's most important design
 * decision, and what makes the pipeline of messages, permissions, unreads, attachments and
 * reactions get written only once.
 */
import { DISCOVERY_CATEGORIES, VERIFICATION_LEVELS } from '@klang/shared';
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

import { citext, snowflake } from './columns.js';
import { users } from './users.js';

export const guildType = pgEnum('guild_type', ['dm', 'group', 'server']);
/**
 * `thread` since migration 0069 (docs/02, threads): a public thread, whose `parent_id` is the
 * text (or voice) channel it hangs from, not a category.
 */
export const channelType = pgEnum('channel_type', ['text', 'voice', 'category', 'thread']);
export const messageNotifications = pgEnum('message_notifications', ['all', 'mentions']);
/**
 * What a person wants to hear about from a server (migration 0070, docs/02, notification
 * level): every message, only mentions, or nothing at all.
 */
export const notificationLevel = pgEnum('notification_level', ['all', 'mentions', 'nothing']);
/** The Discovery categories (docs/02): a closed list, the one in @klang/shared. */
export const discoveryCategory = pgEnum('discovery_category', DISCOVERY_CATEGORIES);
/** A server's verification level (docs/02, raid protection), from least to most. */
export const guildVerificationLevel = pgEnum('guild_verification_level', VERIFICATION_LEVELS);

export const guilds = pgTable(
  'guilds',
  {
    id: snowflake().primaryKey(),
    type: guildType().notNull(),
    /** NULL in DMs: they have no name of their own, they're named after the other person. */
    name: text(),
    iconUrl: text(),
    /**
     * Servers only, and only uploaded with Tier 1 or more (docs/06). If the server drops a
     * tier it stays stored and stops showing; it comes back by itself if it regains the tier.
     */
    bannerUrl: text(),
    ownerId: snowflake().references(() => users.id, { onDelete: 'set null' }),
    systemChannelId: snowflake(),
    /**
     * A random welcome message in `system_channel_id` when someone joins (migration 0041).
     * Existing servers, off; new ones create it on.
     */
    welcomeMessages: boolean().notNull().default(false),
    defaultMessageNotifications: messageNotifications().notNull().default('all'),
    tier: smallint().notNull().default(0),
    tierExpiresAt: timestamp({ withTimezone: true }),
    /**
     * Who gives it the lifetime Tier 1 with their Overture Pass, and its number (docs/02,
     * Overture Pass): the lowest number if there are several. Written by `recomputeTier`.
     */
    overtureBoosterId: snowflake().references(() => users.id, { onDelete: 'set null' }),
    overtureBoosterNumber: smallint(),
    /**
     * Denormalised on purpose and maintained by a trigger, not from the application: as soon
     * as there are two paths that add a member, one gets forgotten and the number gets
     * corrupted (docs/02, rule 4).
     */
    memberCount: integer().notNull().default(0),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    /**
     * Discovery (docs/02, migration 0024): turned on by whoever manages the server, with its
     * description, category and tags. It shows if it also has 10 members or more, has no
     * adult channels, isn't suspended and the staff hasn't hidden it. Turning it off or hiding
     * it deletes nothing: it comes back as it was.
     */
    discoverable: boolean().notNull().default(false),
    discoveryDescription: text(),
    discoveryCategory: discoveryCategory(),
    discoveryTags: text()
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** The staff has removed it from Discovery; the reason goes in its log. */
    discoveryHiddenAt: timestamp({ withTimezone: true }),
    /** The staff features it: it goes on top, oldest first. */
    discoveryFeaturedAt: timestamp({ withTimezone: true }),
    /**
     * The Tier 2 custom invite link (docs/06, migration 0042): `dbd-es` in
     * `app.klang.gg/invite/dbd-es`. Lowercase, unique across the whole platform (`citext`:
     * looked up case-insensitively). If the server drops a tier it stays stored, stops working
     * and nobody else can take it; it works again if it regains the tier.
     */
    customInviteCode: citext(),
    /** Who has joined through it since it was set; changing or removing it resets to zero. */
    customInviteUses: integer().notNull().default(0),
    /**
     * The last ticket number given in the server (docs/02, tickets; migration 0049). Opening
     * one raises it with the server row locked; deleting one doesn't give it back.
     */
    ticketCounter: integer().notNull().default(0),
    /**
     * Raid protection (docs/02, migration 0056). The verification level limits **writing**
     * (docs/04, verification level); the minimum account age and the pause limit
     * **joining**.
     */
    verificationLevel: guildVerificationLevel().notNull().default('none'),
    /** Minimum account age to join, in seconds; 0 is no minimum. */
    minAccountAgeSeconds: integer().notNull().default(0),
    /**
     * The automatic alert: if too many people join at once, joins pause by themselves.
     * Existing servers, off; new ones create it on.
     */
    raidAlerts: boolean().notNull().default(false),
    /**
     * Until when joins are paused. NULL or in the past: they aren't (it expires by itself).
     * "Until they're resumed" is `JOIN_PAUSE_FOREVER`.
     */
    joinsPausedUntil: timestamp({ withTimezone: true }),
    /** Whether the current pause was set by the automatic alert and not by a person. */
    joinsPausedByAlert: boolean().notNull().default(false),
    /**
     * The platform staff set the current pause (docs/02, pausing joins from the panel; migration
     * 0066): whoever manages the server can't lift it while it lasts.
     */
    joinsPausedByStaff: boolean().notNull().default(false),
  },
  (table) => [
    // The "most members" order and its cursor, only among the ones listed (almost none).
    index('guilds_discovery_idx')
      .on(table.memberCount.desc(), table.id.desc())
      .where(sql`${table.discoverable} AND ${table.discoveryHiddenAt} IS NULL`),
    index('guilds_discovery_featured_idx')
      .on(table.discoveryFeaturedAt)
      .where(sql`${table.discoveryFeaturedAt} IS NOT NULL`),
    // The ones the staff has removed, for their list in the panel.
    index('guilds_discovery_hidden_idx')
      .on(table.discoveryHiddenAt)
      .where(sql`${table.discoveryHiddenAt} IS NOT NULL`),
    // Unique across all servers, and what's looked up when opening `/invite/<code>`. Partial:
    // almost no server has it (and DMs and groups, never), and `= code` already implies it
    // isn't NULL, so the lookup uses it.
    uniqueIndex('guilds_custom_invite_code_key')
      .on(table.customInviteCode)
      .where(sql`${table.customInviteCode} IS NOT NULL`),
    // What can be asked for is five values (`MIN_ACCOUNT_AGES`); here, only that it
    // isn't negative or absurd: 30 days at most.
    check('guilds_min_account_age_check', sql`${table.minAccountAgeSeconds} BETWEEN 0 AND 2592000`),
  ],
);

export const guildMembers = pgTable(
  'guild_members',
  {
    guildId: snowflake()
      .notNull()
      .references(() => guilds.id, { onDelete: 'cascade' }),
    userId: snowflake()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    nickname: text(),
    /**
     * A different avatar per server (P3 uses it from Klang 0.0.28:
     * `guild-avatars/<guild_id>/<user_id>/[a_]<id>.webp`).
     */
    avatarUrl: text(),
    /*
     * Klang 0.0.28 (migration 0077; docs/02, "Perfil y privacidad"): the rest of the per-server
     * profile (P3), the per-server DM setting (R3) and the message requests (R2).
     */
    /** P3: `guild-banners/<guild_id>/<user_id>/[a_]<id>.webp`. Animated, with a plan. */
    bannerUrl: text(),
    /** P3: up to 190, like the global one. */
    bio: text(),
    /**
     * R3, only in servers: off, this server doesn't count as a shared server for DMs nor for
     * friend requests, and with "everyone" a DM whose only link is it goes to Requests (Q1).
     */
    allowDms: boolean().notNull().default(true),
    /**
     * R2, only in DMs, on the **receiver**'s row: since when this conversation is in their
     * Requests. NULL: in the normal list. Set when the DM is born, if `dmGoesToRequests` says so
     * (docs/02, "how friend and DM privacy was built"); accepting, replying or becoming friends clears it.
     */
    requestSince: timestamp({ withTimezone: true }),
    joinedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    /**
     * Until when this person has the guild muted: a server, a DM or a group (docs/02,
     * muting). NULL or in the past: it isn't; it expires by itself. "Until I turn it back
     * on" is `MUTE_FOREVER`.
     */
    mutedUntil: timestamp({ withTimezone: true }),
    /**
     * What this person wants to hear about from this server (docs/02, notification level):
     * `all`, `mentions` or `nothing`. NULL is `mentions`, what Klang always did: nobody's
     * notifications change on deploying. Only for servers; in DMs and groups it stays NULL.
     * The server's own `default_message_notifications` doesn't decide it.
     */
    notificationLevel: notificationLevel(),
    /**
     * Server-muted or deafened by a moderator in voice (docs/05, voice moderation; the
     * mute since migration 0064, the deafen column was there from the start). It stays when
     * leaving and coming back, until a moderator lifts it, as in Discord: in the voice state
     * alone (Valkey), leaving was enough to get rid of it.
     */
    isMutedByServer: boolean().notNull().default(false),
    isDeafenedByServer: boolean().notNull().default(false),
    /**
     * Where this person puts the server in their rail: the order is theirs and not the
     * server's. Lower, higher up. NULL means they haven't placed it yet (just joined): it goes
     * at the very top, most recent first, without having to move the others. Only meaningful
     * for servers; in DMs and groups it stays NULL.
     */
    railPosition: integer(),
    /**
     * Until when they're timed out in the server (Discord's *timeout*, with its name; docs/02
     * and docs/04, timeouts). NULL or in the past: they aren't. It expires by itself,
     * comparing with the time: there's no job cleaning it.
     */
    communicationDisabledUntil: timestamp({ withTimezone: true }),
    /**
     * Since when this person has the DM closed (docs/02, closing a DM): it doesn't show in
     * their list until someone writes. Only in DMs; the row isn't deleted, because a DM belongs
     * to two and it's this row that says to whom.
     */
    closedAt: timestamp({ withTimezone: true }),
    /**
     * Since when this person has the conversation pinned at the top of their list (docs/02,
     * pinned conversations). NULL: not pinned. Only in DMs and groups; closing the DM unpins
     * it.
     */
    pinnedAt: timestamp({ withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.guildId, table.userId] }),
    // "My guilds" is one of the most frequent queries there is.
    index('guild_members_user_id_idx').on(table.userId),
    // The cap of pinned ones: ten rows per person at most.
    index('guild_members_pinned_idx')
      .on(table.userId)
      .where(sql`${table.pinnedAt} IS NOT NULL`),
    // The Requests tab (R2, migration 0077): a person's few DMs in requests among many rows.
    index('guild_members_requests_idx')
      .on(table.userId)
      .where(sql`${table.requestSince} IS NOT NULL`),
    // Whoever has "All messages" in a server (docs/02, the phone's notifications; migration
    // 0081): the push consumer finds them without walking every member for each message.
    index('guild_members_notify_all_idx')
      .on(table.guildId)
      .where(sql`${table.notificationLevel} = 'all'`),
  ],
);

export const channels = pgTable(
  'channels',
  {
    id: snowflake().primaryKey(),
    guildId: snowflake()
      .notNull()
      .references(() => guilds.id, { onDelete: 'cascade' }),
    type: channelType().notNull(),
    name: text().notNull(),
    topic: text(),
    position: integer().notNull().default(0),
    /**
     * The category a channel is in; in a thread, the channel it hangs from (docs/02, threads).
     * Whatever reads it as a category looks at `type` first.
     */
    parentId: snowflake(),
    /** Slow mode, in seconds. */
    rateLimitPerUser: integer().notNull().default(0),
    nsfw: boolean().notNull().default(false),
    bitrate: integer(),
    userLimit: integer(),
    /**
     * Denormalised: comparing two integers is what makes computing unreads free, instead of
     * counting `messages` rows.
     */
    lastMessageId: snowflake(),
    /**
     * Server voice only: the status of the ongoing call ("Ranked, do not disturb"), 100
     * characters at most (migration 0044). It's cleared by itself when the channel empties.
     */
    voiceStatus: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    /**
     * Threads only (migration 0069, docs/02, threads): who opened it (they can rename it). NULL
     * everywhere else, and if that account is deleted.
     */
    ownerId: snowflake().references(() => users.id, { onDelete: 'set null' }),
    /** Threads only: locked, only `MANAGE_THREADS` writes in it. False everywhere else. */
    locked: boolean().notNull().default(false),
    /**
     * Threads only: how many live messages it has, for the “N replies” without counting rows.
     * It goes up in the message's own INSERT (the `sync_channel_last_message` trigger) and down
     * in the transaction that turns one into a tombstone. NULL everywhere else.
     */
    messageCount: integer(),
  },
  (table) => [
    // A server's channels (READY, GUILD_CREATE and every list of them), without its threads:
    // a server can have thousands. Every query listing a server's channels says
    // `type <> 'thread'`, which is what lets it use this one (migration 0069, docs/02).
    index('channels_guild_id_idx')
      .on(table.guildId)
      .where(sql`${table.type} <> 'thread'`),
    // A channel's threads, the active ones first, and the inactive ones by cursor.
    index('channels_threads_idx')
      .on(table.parentId, table.lastMessageId.desc())
      .where(sql`${table.type} = 'thread'`),
    // The sweep of statuses left in an empty channel (docs/05) only reads the channels that
    // have one: a few among all of them. Partial, so the rest takes no space.
    index('channels_voice_status_idx')
      .on(table.id)
      .where(sql`${table.voiceStatus} IS NOT NULL`),
  ],
);

/**
 * Who follows a thread (migration 0069, docs/02, threads): whoever opened it, wrote in it,
 * pressed “Follow” or was mentioned in it. Seeing it is still decided by its channel: a row here
 * gives nothing to someone who lost access.
 */
export const threadMembers = pgTable(
  'thread_members',
  {
    threadId: snowflake()
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    userId: snowflake()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.threadId, table.userId] }),
    // "The threads I follow", in the READY.
    index('thread_members_user_id_idx').on(table.userId, table.threadId),
  ],
);

export const relationshipType = pgEnum('relationship_type', [
  'pending_outgoing',
  'pending_incoming',
  'friend',
  'blocked',
]);

/**
 * **Both directions** are stored, one row per direction, so that reading "my friends" is a
 * single index scan (docs/02).
 */
export const relationships = pgTable(
  'relationships',
  {
    userId: snowflake()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    targetId: snowflake()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    type: relationshipType().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.targetId] }),
    // "Blocked by N people" (docs/02, the relationships of an account; migration 0066): the
    // block is the only one-way row.
    index('relationships_blocked_target_idx')
      .on(table.targetId)
      .where(sql`${table.type} = 'blocked'`),
    // The panel's named list, by date (the key alone doesn't order by it).
    index('relationships_user_type_created_idx').on(
      table.userId,
      table.type,
      table.createdAt.desc(),
      table.targetId.desc(),
    ),
  ],
);

export const readStates = pgTable(
  'read_states',
  {
    userId: snowflake()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    channelId: snowflake()
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    lastReadMessageId: snowflake(),
    mentionCount: integer().notNull().default(0),
    /**
     * Until when this person has this server channel muted (docs/02, `read_states`). The same
     * rules as `guild_members.muted_until`.
     */
    mutedUntil: timestamp({ withTimezone: true }),
  },
  (table) => [primaryKey({ columns: [table.userId, table.channelId] })],
);

export const attachments = pgTable(
  'attachments',
  {
    id: snowflake().primaryKey(),
    /** NULL while the message hasn't been sent: it's an orphan attachment. */
    messageId: snowflake(),
    uploaderId: snowflake()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    filename: text().notNull(),
    contentType: text().notNull(),
    sizeBytes: integer().notNull(),
    width: integer(),
    height: integer(),
    durationMs: integer(),
    r2Key: text().notNull(),
    /** Blurhash, to paint something while the real image loads. */
    placeholder: text(),
    /**
     * The alternative text (Klang 0.0.28, migration 0077): up to 1024, Discord's `description`.
     * Bots and webhooks set it; the web uses it as `alt`.
     */
    description: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('attachments_message_id_idx').on(table.messageId),
    // A person's files: exporting them and deleting them with their account (GDPR).
    index('attachments_uploader_id_idx').on(table.uploaderId, table.id),
  ],
);

export const reactions = pgTable(
  'reactions',
  {
    messageId: snowflake().notNull(),
    userId: snowflake()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Unicode emoji. Counters are aggregated on read, not stored (docs/02). */
    emoji: text().notNull(),
    createdAt: timestamp({ withTimezone: true })
      .notNull()
      .default(sql`now()`),
  },
  (table) => [
    primaryKey({ columns: [table.messageId, table.userId, table.emoji] }),
    // A person's reactions: exporting them and deleting them with their account (GDPR).
    index('reactions_user_id_idx').on(table.userId, table.messageId),
    // Who reacted with an emoji, by person id and with a cursor (the "who" route and its
    // tooltip): with the PK `(message_id, user_id, emoji)` Postgres would have to scan all the
    // message's reactions and discard the other emojis' ones (migration 0047).
    index('reactions_message_emoji_user_idx').on(table.messageId, table.emoji, table.userId),
  ],
);
