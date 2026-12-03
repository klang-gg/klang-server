/**
 * What turns a `guild` into a server: roles, overwrites, invites, bans and auditing
 * (docs/02-modelo-de-datos.md).
 *
 * None of this exists in a DM or a group, on purpose: their permission table is fixed and
 * lives in `packages/shared/src/permissions.ts`. Giving them roles "for symmetry" would
 * complicate the two most used cases to make them look like the least used one.
 */
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/pg-core';

// A cycle on purpose (applications.ts imports `roles`): both references are lazy.
import { applications } from './applications.js';
import { citext, snowflake } from './columns.js';
import { channels, guilds } from './guilds.js';
import { users } from './users.js';

export const overwriteTarget = pgEnum('overwrite_target', ['role', 'member']);

/**
 * The actions stored in the audit log.
 *
 * Only moderation and configuration: who touched what that affects others. What someone
 * writes or deletes in their own messages isn't auditing, it's history.
 */
export const auditAction = pgEnum('audit_action', [
  'guild_update',
  'channel_create',
  'channel_update',
  'channel_delete',
  'overwrite_update',
  'role_create',
  'role_update',
  'role_delete',
  'member_role_update',
  'member_kick',
  'member_ban',
  'member_unban',
  'invite_create',
  'invite_delete',
  /** Voice moderation (docs/05): server mute or deafen. */
  'member_voice_update',
  'member_move',
  'member_disconnect',
  /** Server emojis (migration 0027): upload, rename and delete. */
  'emoji_create',
  'emoji_update',
  'emoji_delete',
  /** Timing out or removing the timeout (October 2026, docs/04, timeouts). */
  'member_timeout',
  /** The AutoMod (migration 0033): its rules, and every message it blocks. */
  'automod_rule_create',
  'automod_rule_update',
  'automod_rule_delete',
  'automod_block',
  /** The server was born imported from a Discord template (docs/02, `audit_logs`). */
  'guild_import',
  /**
   * Role panels (migration 0043): publishing, editing and deleting them. What a panel gives
   * or removes goes as `member_role_update` with `changes.panel`.
   */
  'role_panel_create',
  'role_panel_update',
  'role_panel_delete',
  /**
   * Someone has set, changed or removed a voice channel's status (migration 0044). The
   * automatic clearing, when the channel empties, isn't recorded: nobody did it.
   */
  'voice_channel_status_update',
  /**
   * Tickets (migration 0049, docs/02, tickets): publishing, editing and deleting a panel, and
   * opening, claiming, closing, reopening, deleting a ticket and adding or removing someone.
   */
  'ticket_panel_create',
  'ticket_panel_update',
  'ticket_panel_delete',
  'ticket_open',
  'ticket_claim',
  'ticket_close',
  'ticket_reopen',
  'ticket_delete',
  'ticket_member_add',
  'ticket_member_remove',
  /** Handing the ticket to another team member (migration 0050, docs/02, tickets). */
  'ticket_transfer',
  /**
   * A change in someone's member record other than their roles (migration 0052): for now,
   * their nickname, with `changes.nick` (from and to), like Discord's `MEMBER_UPDATE`.
   */
  'member_update',
  /** Server stickers (migration 0055): upload, edit and delete. */
  'sticker_create',
  'sticker_update',
  'sticker_delete',
  /**
   * Raid protection (migration 0056, docs/02): changing the server's security (verification
   * level, age to join, the alert), pausing and resuming joins, and the automatic alert that
   * pauses them (no actor: the system does it).
   */
  'guild_safety_update',
  'guild_joins_pause',
  'guild_joins_resume',
  'guild_raid_alert',
  /**
   * The owner handed the server to another member (migration 0060, docs/02, ownership
   * transfer): `target_id` = the new owner, `changes.ownerId` `{ before, after }`.
   */
  'guild_owner_transfer',
  /**
   * Incoming webhooks (migration 0068, docs/02): creating, editing (`changes` with what changed,
   * and `tokenRegenerated` when the token was) and deleting one. `target_id` = the webhook.
   * The token is never written here.
   */
  'webhook_create',
  'webhook_update',
  'webhook_delete',
  /**
   * Public threads (migration 0069, docs/02, threads): renaming or locking one (`changes`) and
   * deleting one. `target_id` = the thread. Opening one isn't written: it's everyday, like writing.
   */
  'thread_update',
  'thread_delete',
  /**
   * Bots (migration 0071, docs/02, bots and applications): someone installed one in the server
   * or took it out. `target_id` = the bot.
   */
  'bot_add',
  'bot_remove',
]);

export const roles = pgTable(
  'roles',
  {
    id: snowflake().primaryKey(),
    guildId: snowflake()
      .notNull()
      .references(() => guilds.id, { onDelete: 'cascade' }),
    name: text().notNull(),
    /** A 24-bit integer, like a user's accent. 0 = no colour of its own. */
    color: integer().notNull().default(0),
    /**
     * The 64-bit bitfield. `bigint` in Postgres and `bigint` in TypeScript: it doesn't fit in
     * a `number`, and ADMINISTRATOR lives in bit 62 (docs/04).
     */
    // The default goes as SQL and not as `0n`: drizzle-kit stores the schema snapshot in
    // JSON, and JSON can't serialise a bigint.
    permissions: bigint({ mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    /** Higher is higher. `@everyone` is always 0. */
    position: integer().notNull().default(0),
    /** Whether it separates its members in the list under its own heading. */
    hoist: boolean().notNull().default(false),
    mentionable: boolean().notNull().default(false),
    /** The role everyone has. One per server, and it isn't deleted. */
    isEveryone: boolean().notNull().default(false),
    /**
     * A bot's managed role (0.0.25, docs/04, bots): nobody else can be given it, and it isn't
     * deleted while the bot is in; its permissions can change. Goes out as `managed: true` and
     * `tags.bot_id`. Found through `application_installations.managed_role_id`, so no index.
     */
    applicationId: snowflake().references(() => applications.id, { onDelete: 'set null' }),
    /**
     * Discord's bits with no Klang counterpart, as a bot wrote them (docs/04, translating the
     * permissions). They **never grant anything** here. NULL: never written; changing the
     * role's permissions from the app sets it back to NULL.
     */
    compatPermissions: bigint({ mode: 'bigint' }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('roles_guild_id_idx').on(table.guildId)],
);

export const memberRoles = pgTable(
  'member_roles',
  {
    guildId: snowflake()
      .notNull()
      .references(() => guilds.id, { onDelete: 'cascade' }),
    userId: snowflake()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    roleId: snowflake()
      .notNull()
      .references(() => roles.id, { onDelete: 'cascade' }),
  },
  (table) => [
    // Resolving permissions always starts with "which roles does this person have here": the
    // primary key itself serves it, starting with (guild_id, user_id). There was a separate
    // index on those two columns, redundant (migration 0039 removed it, as the database's index
    // advisor suggested).
    primaryKey({ columns: [table.guildId, table.userId, table.roleId] }),
  ],
);

export const channelOverwrites = pgTable(
  'channel_overwrites',
  {
    channelId: snowflake()
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    /** A role or a member: the type is given by `targetType`, not the id. */
    targetId: snowflake().notNull(),
    targetType: overwriteTarget().notNull(),
    allow: bigint({ mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    deny: bigint({ mode: 'bigint' })
      .notNull()
      .default(sql`0`),
    /**
     * Discord's bits with no Klang counterpart in this overwrite's allow and deny, as a bot
     * wrote them (0.0.25), with the same rule as `roles.compat_permissions`: they grant
     * nothing, and changing the overwrite from the app sets them back to NULL.
     */
    compatAllow: bigint({ mode: 'bigint' }),
    compatDeny: bigint({ mode: 'bigint' }),
  },
  (table) => [primaryKey({ columns: [table.channelId, table.targetId] })],
);

export const invites = pgTable(
  'invites',
  {
    /**
     * Eight characters from an unambiguous alphabet (docs/02). The primary key is the code
     * itself: it's what travels in the URL and what's looked up.
     */
    code: varchar({ length: 16 }).primaryKey(),
    guildId: snowflake()
      .notNull()
      .references(() => guilds.id, { onDelete: 'cascade' }),
    /** Where whoever uses it comes in. */
    channelId: snowflake()
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    inviterId: snowflake().references(() => users.id, { onDelete: 'set null' }),
    /** 0 = no limit. */
    maxUses: integer().notNull().default(0),
    uses: integer().notNull().default(0),
    /** 0 = doesn't expire. It's also stored already computed in `expiresAt`. */
    maxAgeSeconds: integer().notNull().default(0),
    expiresAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('invites_guild_id_idx').on(table.guildId)],
);

export const bans = pgTable(
  'bans',
  {
    guildId: snowflake()
      .notNull()
      .references(() => guilds.id, { onDelete: 'cascade' }),
    userId: snowflake()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    moderatorId: snowflake().references(() => users.id, { onDelete: 'set null' }),
    reason: text(),
    /** NULL = forever. */
    expiresAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.guildId, table.userId] })],
);

export const auditLogs = pgTable(
  'audit_logs',
  {
    id: snowflake().primaryKey(),
    guildId: snowflake()
      .notNull()
      .references(() => guilds.id, { onDelete: 'cascade' }),
    /** NULL if the account that did it was deleted. The entry stays. */
    actorId: snowflake().references(() => users.id, { onDelete: 'set null' }),
    action: auditAction().notNull(),
    /** To whom or what: a user, a role, a channel. No FK, because it varies. */
    targetId: snowflake(),
    /** What changed, as `{ field: { before, after } }`. */
    changes: jsonb().$type<Record<string, { before: unknown; after: unknown }>>(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  // It's always read the same way: the latest of this server. The id already orders by time.
  (table) => [index('audit_logs_guild_id_idx').on(table.guildId, table.id)],
);

/**
 * A server's own emojis (docs/02, server emojis; migration 0027).
 *
 * The image lives at `emojis/<id>` in storage: the id is enough to paint it, so an emoji shows
 * in any channel or DM even if the viewer isn't in its server. 25, 50 or 100 per server
 * depending on its tier (`getEntitlements().maxEmojis`).
 */
export const guildEmojis = pgTable(
  'guild_emojis',
  {
    /** Snowflake; the same one the upload key carries and the one that travels in `<:name:id>`. */
    id: snowflake().primaryKey(),
    guildId: snowflake()
      .notNull()
      .references(() => guilds.id, { onDelete: 'cascade' }),
    /** `[A-Za-z0-9_]{2,32}`, unique in its server case-insensitively (`citext`). */
    name: citext().notNull(),
    /** Whether it moves (a GIF, an animated WebP or an APNG): the file says so, not the extension. */
    animated: boolean().notNull().default(false),
    /** Who uploaded it. If their account is deleted, the emoji stays. */
    userId: snowflake().references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // Unique per server, and it's also the index of "this server's emojis".
    uniqueIndex('guild_emojis_guild_id_name_idx').on(table.guildId, table.name),
  ],
);

/**
 * A server's own stickers (docs/02, server stickers; migration 0055), copied from
 * emojis.
 *
 * The image lives at `stickers/<id>` in storage: the id is enough to paint it, so a sticker
 * shows in any channel or DM even if the viewer isn't in its server. 5, 15 or 30 per server
 * depending on its tier (`getEntitlements().maxStickers`).
 */
export const guildStickers = pgTable(
  'guild_stickers',
  {
    /** Snowflake; the same one the upload key carries and `messages.sticker_id`. */
    id: snowflake().primaryKey(),
    guildId: snowflake()
      .notNull()
      .references(() => guilds.id, { onDelete: 'cascade' }),
    /** 2 to 30 characters, unique in its server case-insensitively (`citext`). */
    name: citext().notNull(),
    /** A related Unicode emoji: to search and suggest it, as in Discord. */
    emoji: text().notNull(),
    /** The alt text, up to 100 characters. NULL if it has none. */
    description: text(),
    /** Whether it moves (a GIF, an animated WebP or an APNG): the file says so, not the extension. */
    animated: boolean().notNull().default(false),
    /** Who uploaded it. If their account is deleted, the sticker stays. */
    userId: snowflake().references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // Unique per server, and it's also the index of "this server's stickers".
    uniqueIndex('guild_stickers_guild_id_name_idx').on(table.guildId, table.name),
  ],
);
