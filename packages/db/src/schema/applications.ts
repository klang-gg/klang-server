/**
 * Bots and the public API (Klang 0.0.25, migration 0071; docs/02, "Bots y aplicaciones", and
 * docs/12, section 13).
 *
 * An application has one bot, and that bot is a `users` row with `bot = true` and the
 * application's own id: messages, members, roles, mentions, permissions, reports and timeouts
 * work for it without touching anything. What lives here is what a person doesn't have: the
 * application itself, its token (only a hash), where it's installed, and the closed beta's list.
 *
 * Every id is an internal snowflake. The compatible layer (`/api/v10`, the bot gateway) adds
 * `COMPAT_ID_OFFSET` on the way out (@klang/shared, snowflake.ts); nothing here stores one.
 */
import {
  APPLICATION_VERIFICATION_STATUSES,
  type CommandOption,
  type Localizations,
  type VerificationRequest,
} from '@klang/shared';
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

import { bytea, snowflake } from './columns.js';
import { guilds } from './guilds.js';
// A cycle on purpose (servers.ts imports `applications` for the managed role): both
// references are lazy.
import { roles } from './servers.js';
import { users } from './users.js';

/** A bot's verification by the staff (Klang 0.0.28, D.10; docs/02). */
export const applicationVerification = pgEnum(
  'application_verification',
  APPLICATION_VERIFICATION_STATUSES,
);

export const applications = pgTable(
  'applications',
  {
    /**
     * The same id as its bot's `users` row. A `users` row is never deleted in production (the
     * purge anonymises it), so the cascade only matters to the tests' cleanup.
     */
    id: snowflake()
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    /**
     * Who created it: a registered account (not a guest), on the beta's list in 0.0.25. The
     * cascade is for the tests too: the purge deals with an owner's applications itself.
     */
    ownerId: snowflake()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** 2 to 32 characters, with the webhook name rules (`webhookNameProblem`: never "klang"). */
    name: text().notNull(),
    /** Up to 400 characters. Shown on the bot's profile and on the install screen. */
    description: text().notNull().default(''),
    /** Its icon in storage (`app-icons/<id>/<snowflake>.<ext>`), also the bot's avatar; NULL: none. */
    iconKey: text(),
    /**
     * The privileged intents turned on, with Discord's application flag bits:
     * `GATEWAY_GUILD_MEMBERS_LIMITED` (1 << 15) and `GATEWAY_MESSAGE_CONTENT_LIMITED` (1 << 19),
     * free below 100 servers; after the staff's review (later), `GATEWAY_GUILD_MEMBERS`
     * (1 << 14) and `GATEWAY_MESSAGE_CONTENT` (1 << 18).
     */
    flags: integer().notNull().default(0),
    /** How many servers it can be in. Unverified, 100. */
    guildLimit: integer().notNull().default(100),
    /** The staff's verification (since 0.0.25; used from 0.0.28, D.10, with `verificationStatus`). */
    verifiedAt: timestamp({ withTimezone: true }),
    /*
     * The verification (Klang 0.0.28, D.10, migration 0077; docs/02, "Perfil y privacidad"):
     * `none` until the owner asks, `pending` while the staff reviews it, then `verified` (with
     * `verified_at`) or `rejected` (with a catalog reason in the staff log, docs/18).
     */
    verificationStatus: applicationVerification().notNull().default('none'),
    /** When the owner asked. */
    verificationRequestedAt: timestamp({ withTimezone: true }),
    /** What they sent (Q3, `verificationRequestSchema` of @klang/shared). */
    verificationRequest: jsonb().$type<VerificationRequest>(),
    /**
     * Suspended by the staff: the token stops working at once and the bot stays in its
     * servers, silent. The reason goes to the owner (the DSA decisions, docs/18).
     */
    suspendedAt: timestamp({ withTimezone: true }),
    suspensionReason: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    /**
     * Soft delete. Deleting it takes the bot out of every server with its roles, and its user
     * becomes a "Deleted user".
     */
    deletedAt: timestamp({ withTimezone: true }),
    /**
     * The interactions' Ed25519 key pair (0.0.26, migration 0074; docs/12, 6.2): the public key in
     * hex (64 characters, what the portal shows and the bot verifies with) and the private one,
     * encrypted like the webhook tokens (AES-256-GCM with `APP_SIGNING_KEY_KEY`, the application's
     * id as additional data; `@klang/shared/server-only`, `app-signing-key.ts`). Both or neither:
     * an application created before 0.0.26 has none until it's first needed (the portal's
     * General tab, or saving an interactions URL), and the code that needs one makes it then.
     */
    verifyKey: text(),
    signingKeyEncrypted: bytea(),
    /**
     * Where interactions go by HTTP (0.0.26): a `POST` signed with the private key. Saved only
     * after the URL passes Discord's check (a valid `PING` answers `PONG`, a badly signed one
     * `401`). NULL: they go through the bot gateway (`INTERACTION_CREATE`).
     */
    interactionsEndpointUrl: text(),
  },
  (table) => [
    // The portal's list and the beta's cap of 10 per person.
    index('applications_owner_id_idx').on(table.ownerId),
    // The panel's verification queue (migration 0077): the few pending, oldest first.
    index('applications_verification_pending_idx')
      .on(table.verificationRequestedAt)
      .where(sql`${table.verificationStatus} = 'pending'`),
  ],
);

export const applicationTokens = pgTable(
  'application_tokens',
  {
    /** One live token per application: resetting it replaces this row's hash. */
    applicationId: snowflake()
      .primaryKey()
      .references(() => applications.id, { onDelete: 'cascade' }),
    /**
     * SHA-256 of the whole token. The token itself is never stored: it's shown once, when
     * created or reset. With ~190 random bits there's nothing to guess, so no slow hash.
     */
    tokenHash: bytea().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    /** Written at most once an hour. */
    lastUsedAt: timestamp({ withTimezone: true }),
  },
  // The leak detection (0.0.26) looks a token up by its hash. The normal check goes by the
  // primary key: the bot's id travels in the token's first part.
  (table) => [uniqueIndex('application_tokens_token_hash_key').on(table.tokenHash)],
);

export const applicationInstallations = pgTable(
  'application_installations',
  {
    applicationId: snowflake()
      .notNull()
      .references(() => applications.id, { onDelete: 'cascade' }),
    /** Only of type `server`. */
    guildId: snowflake()
      .notNull()
      .references(() => guilds.id, { onDelete: 'cascade' }),
    /** Who installed it, for Settings › Integrations. */
    installerId: snowflake().references(() => users.id, { onDelete: 'set null' }),
    /** The bot's managed role (`roles.application_id`). */
    managedRoleId: snowflake().references(() => roles.id, { onDelete: 'set null' }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // The bot's cap of 100 servers counts by the primary key (`application_id` first).
    primaryKey({ columns: [table.applicationId, table.guildId] }),
    // Integrations' list and the server's cap of 25 bots.
    index('application_installations_guild_id_idx').on(table.guildId),
    // Deleting a role sets this to NULL: without an index, every role deleted anywhere would
    // scan the table. Partial: a NULL is never looked up.
    index('application_installations_managed_role_id_idx')
      .on(table.managedRoleId)
      .where(sql`${table.managedRoleId} IS NOT NULL`),
  ],
);

/**
 * The closed beta (0.0.25): the accounts that can create applications and install bots. The
 * staff keeps it from the panel. Neither `beta_invites` (they're for creating an account) nor a
 * `users.flags` badge (those are public) fit. Leaving the list suspends the person's
 * applications. When the beta ends, the table stops being read and goes in a later release.
 */
export const botDevelopers = pgTable('bot_developers', {
  userId: snowflake()
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  /** Who from the staff added them. */
  grantedBy: snowflake().references(() => users.id, { onDelete: 'set null' }),
  /** Why they're in. Only the staff sees it. */
  note: text().notNull().default(''),
  /**
   * The version of the developer terms they accepted (when creating their first application),
   * and when. NULL: not accepted yet. A major change raises the version and asks again.
   */
  termsVersion: text(),
  termsAcceptedAt: timestamp({ withTimezone: true }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

/**
 * Asking to join the closed beta (Klang 0.0.25, U15, migration 0073; docs/02,
 * `bot_beta_requests`): someone outside the list asks from `/developers`, and an admin approves it
 * (which adds them to `bot_developers`) or rejects it, with an optional reason the person reads.
 * One pending per account; after a rejection, another one 30 days after `decided_at`.
 */
export const botBetaRequestStatus = pgEnum('bot_beta_request_status', [
  'pending',
  'approved',
  'rejected',
]);

export const botBetaRequests = pgTable(
  'bot_beta_requests',
  {
    id: snowflake().primaryKey(),
    userId: snowflake()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** What they want to build: 20-1000 characters. */
    text: text().notNull(),
    /** A website, a repository or a server (`http` or `https` only). */
    link: text(),
    status: botBetaRequestStatus().notNull().default('pending'),
    /** Who from the staff decided, and when. */
    decidedBy: snowflake().references(() => users.id, { onDelete: 'set null' }),
    decidedAt: timestamp({ withTimezone: true }),
    /** Why it was rejected, if the staff said it. The person reads it. */
    reason: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // The panel's queue, by cursor: the id is the order of `created_at`.
    index('bot_beta_requests_pending_idx')
      .on(table.id)
      .where(sql`${table.status} = 'pending'`),
    // One open request per account, also with two requests at once.
    uniqueIndex('bot_beta_requests_open_key')
      .on(table.userId)
      .where(sql`${table.status} = 'pending'`),
    // Someone's latest (the 30 days), their export and the cascade.
    index('bot_beta_requests_user_id_idx').on(table.userId, table.id),
  ],
);

/**
 * The commands an application registers (Klang 0.0.26, migration 0074; docs/02,
 * `application_commands`; docs/12, 6.1 and 13): global (`guild_id` NULL) or one server's, of three
 * types (1 slash, 2 user, 3 message). What a bot sends is validated by `@klang/bot-api`
 * (`apiCommandInputSchema`) and stored in Klang's terms: the options in camelCase, the bits in
 * Klang's. The caps (100 slash, 15 user and 15 message commands per scope; 200 created a day per
 * server) are counted by the routes.
 */
export const applicationCommands = pgTable(
  'application_commands',
  {
    id: snowflake().primaryKey(),
    applicationId: snowflake()
      .notNull()
      .references(() => applications.id, { onDelete: 'cascade' }),
    /** NULL: a global command, in every server where the application is and in its DMs. */
    guildId: snowflake().references(() => guilds.id, { onDelete: 'cascade' }),
    /** `CommandType` (@klang/shared): 1 slash, 2 user, 3 message. */
    type: smallint().notNull(),
    name: text().notNull(),
    /** By Discord locale, every one a bot sends (32); a person sees the ones of our languages. */
    nameLocalizations: jsonb().$type<Localizations>(),
    /** Up to 100 characters; empty in user and message commands. */
    description: text().notNull().default(''),
    descriptionLocalizations: jsonb().$type<Localizations>(),
    /** `CommandOption[]` (@klang/shared), validated when saved. Empty for user and message ones. */
    options: jsonb().$type<CommandOption[]>().notNull().default([]),
    /**
     * What it requires, in **Klang's bits** (docs/04; `defaultMemberPermissionsFromApi` translates
     * Discord's): NULL everyone, 0 only administrators, else every bit in the channel.
     */
    defaultMemberPermissions: bigint({ mode: 'bigint' }),
    /** Discord's contexts (0 server, 1 the DM with the bot, 2 others). NULL: 0 and 1. */
    contexts: smallint().array(),
    nsfw: boolean().notNull().default(false),
    /** A new snowflake on every change: a person using an old version is told it's outdated. */
    version: snowflake().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // One name per application, scope and type, with NULL (global) as one more scope: NULLS NOT
    // DISTINCT (Postgres 15+). It's also the index of "an application's commands, global or of a
    // server" (`application_id, guild_id`, NULL included), which is how every list is read: the
    // ones a person can use in a server are the installed applications' globals plus that
    // server's, application by application.
    unique('application_commands_name_key')
      .on(table.applicationId, table.guildId, table.type, table.name)
      .nullsNotDistinct(),
    // A server's own commands (Integrations, and deleting a server cascades through it). Partial:
    // the globals never look this way.
    index('application_commands_guild_id_idx')
      .on(table.guildId)
      .where(sql`${table.guildId} IS NOT NULL`),
  ],
);

/**
 * Who can use an application's commands in a server, beyond `default_member_permissions`
 * (0.0.26, migration 0074; docs/02, `application_command_permissions`; docs/12, 6.1): Discord's
 * command permissions v2, by role and by channel (decision P3; `user` exists for later and no
 * route writes it yet). Up to 100 per command, counted by the routes.
 */
export const applicationCommandPermissionType = pgEnum('application_command_permission_type', [
  'role',
  'user',
  'channel',
]);

export const applicationCommandPermissions = pgTable(
  'application_command_permissions',
  {
    guildId: snowflake()
      .notNull()
      .references(() => guilds.id, { onDelete: 'cascade' }),
    /**
     * Which command, or **the application's id** for "all its commands" (Discord's rule): so no
     * foreign key. Deleting a command deletes its rows in the same transaction.
     */
    commandId: snowflake().notNull(),
    /**
     * Whose rows these are: lists them per application, and deleting the application clears them
     * (the foreign key below, named by hand: Drizzle's name passes Postgres's 63 characters).
     */
    applicationId: snowflake().notNull(),
    /**
     * The role, the person or the channel. Two special ids, as in Discord but internal: the
     * `@everyone` role's id is everyone, and the server's id with `channel` is "every channel"
     * (Discord's `guild_id - 1`, translated by the compatible layer). A row whose role or channel
     * was deleted is ignored and cleaned up with the next change.
     */
    targetId: snowflake().notNull(),
    targetType: applicationCommandPermissionType().notNull(),
    /** `true` lets them use it; `false` stops them. */
    allowed: boolean().notNull(),
  },
  (table) => [
    // Named by hand, like the foreign key: Drizzle's names pass Postgres's 63 characters.
    primaryKey({
      name: 'application_command_permissions_pk',
      columns: [table.guildId, table.commandId, table.targetId],
    }),
    foreignKey({
      name: 'application_command_permissions_application_fk',
      columns: [table.applicationId],
      foreignColumns: [applications.id],
    }).onDelete('cascade'),
    // An application's permissions in a server (`GET …/guilds/{guild}/commands/permissions`), and
    // the cascade from `applications`.
    index('application_command_permissions_application_idx').on(table.applicationId, table.guildId),
  ],
);
