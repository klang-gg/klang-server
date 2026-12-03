import {
  FRIEND_REQUESTS_FROM,
  PRESENCE_AUDIENCES,
  type CustomStatusEmoji,
  type ProfileLink,
} from '@klang/shared';
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

import { citext, snowflake } from './columns.js';
// A cycle on purpose (temas.ts imports `users`): both references are lazy.
import { themes } from './themes.js';

/** The user's preference, not their real presence (which lives only in Valkey). */
export const userStatus = pgEnum('user_status', ['online', 'idle', 'dnd', 'invisible']);

export const theme = pgEnum('theme', ['dark', 'light', 'system']);

/**
 * Message list density (docs/08-diseno.md).
 *
 * `cozy` with avatar and grouping by author; `compact` one line per message. Heavy users all
 * end up on compact.
 */
export const density = pgEnum('density', ['cozy', 'compact']);

/**
 * Settings › Privacy › "Who can send you direct messages" (docs/02, who can message you).
 * The recipient decides; friends always can.
 */
export const directMessagesFrom = pgEnum('direct_messages_from', [
  'everyone',
  'mutual_servers',
  'friends',
]);

/** Settings › Privacy › "Who can send you friend requests" (Klang 0.0.28, R1; docs/02). */
export const friendRequestsFrom = pgEnum('friend_requests_from', FRIEND_REQUESTS_FROM);

/** Settings › Privacy › "Who can see your status" (Klang 0.0.28, R6; docs/02). */
export const presenceAudience = pgEnum('presence_audience', PRESENCE_AUDIENCES);

export const users = pgTable(
  'users',
  {
    id: snowflake().primaryKey(),

    username: citext().notNull(),
    displayName: text().notNull(),
    avatarUrl: text(),
    bannerUrl: text(),
    accentColor: integer(),
    bio: text(),

    /*
     * More profile (Klang 0.0.28, migration 0077; docs/02, "Perfil y privacidad"). All
     * nullable: an API from before 0.0.28 never names them.
     */
    /** P2: up to 40, global. */
    pronouns: text(),
    /**
     * P1: the custom status, the person's and not the session's (it isn't `status`, below). At
     * least a text (up to 128) or an emoji. NULL `expires_at`: it doesn't expire; when it passes,
     * the gateway clears it and announces it.
     */
    customStatusText: text(),
    customStatusEmoji: jsonb().$type<CustomStatusEmoji>(),
    customStatusExpiresAt: timestamp({ withTimezone: true }),
    /** P4: two RGB integers, primary and secondary. Set with Plus or Pro; it stays if the plan ends (Q2). */
    profileColors: integer().array(),
    /** P5: up to 3 `{ url, label }`, `https` only (validated with Zod in the API). */
    profileLinks: jsonb().$type<ProfileLink[]>(),

    isAnonymous: boolean().notNull().default(false),
    /**
     * The user of an application (0.0.25, docs/02, bots and applications): same id as the
     * application, a `<id>@bots.invalid` filler email, no `accounts` or `sessions` rows, and
     * signing in with it is refused. Shown with the BOT tag everywhere.
     */
    bot: boolean().notNull().default(false),
    /** Whether they have 2FA set up (Better Auth `twoFactor` plugin). Mandatory for the staff. */
    twoFactorEnabled: boolean().notNull().default(false),

    // NOT NULL even if the user is anonymous: Better Auth requires an email per row. While the
    // account isn't claimed it carries a unique filler in the reserved `.invalid` domain
    // (RFC 2606), which by definition is never deliverable. The source of truth for whether
    // the account is claimed is `is_anonymous`.
    email: citext().notNull(),
    emailVerified: boolean().notNull().default(false),

    status: userStatus().notNull().default('online'),
    /**
     * The number of their Overture Pass the profile shows, or NULL (no live pass, or hidden).
     * A copy of `overture_passes` so as not to query it on every profile (docs/02).
     */
    overtureBadge: smallint(),
    flags: snowflake()
      .notNull()
      // The literal goes in SQL: drizzle-kit can't serialise a JS BigInt when computing the
      // migration diff.
      .default(sql`0`),

    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    /** Soft delete: messages stay and are painted as "Deleted user". */
    deletedAt: timestamp({ withTimezone: true }),
    /**
     * Account deletion requested (GDPR, phase 9): when it will really happen. Until then, the
     * account can't be used, and signing in again allows cancelling it.
     */
    deletionScheduledFor: timestamp({ withTimezone: true }),
  },
  (table) => [
    uniqueIndex('users_username_key').on(table.username),
    uniqueIndex('users_email_key').on(table.email),
    // The purge looks for the ones already due: few rows among many.
    index('users_deletion_scheduled_for_idx')
      .on(table.deletionScheduledFor)
      .where(sql`${table.deletionScheduledFor} IS NOT NULL`),
  ],
);

export const userSettings = pgTable(
  'user_settings',
  {
    userId: snowflake()
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),

    theme: theme().notNull().default('dark'),
    density: density().notNull().default('cozy'),
    /** One of `IDIOMAS` (packages/shared/src/languages.ts), or null: "like the device". */
    locale: text(),

    inputDeviceId: text(),
    outputDeviceId: text(),
    inputVolume: integer().notNull().default(100),
    outputVolume: integer().notNull().default(100),

    pttEnabled: boolean().notNull().default(false),
    pttKeybind: text(),
    noiseSuppression: boolean().notNull().default(true),

    notificationPreferences: jsonb().notNull().default({}),
    developerMode: boolean().notNull().default(false),

    /**
     * Settings › Privacy › "Show what you’re playing". Off, the gateway doesn't share the game
     * (docs/03) and the desktop app stops looking for it.
     */
    showActivity: boolean().notNull().default(true),
    /**
     * Settings › Privacy › "Show what you’ve played" (migration 0028). Off, the gateway doesn't
     * record what you play when you finish and the profile doesn't show it (docs/02,
     * `user_recent_games`).
     */
    showRecentGames: boolean().notNull().default(true),
    /**
     * Settings › Privacy › "Show me in server insights" (migration 0029). Off, they don't show
     * by name in any server's rankings or statistics lists; they count in the totals without
     * a name (docs/02).
     */
    showInServerStats: boolean().notNull().default(true),

    /** Who can DM you. By default, anyone (docs/02). */
    directMessagesFrom: directMessagesFrom().notNull().default('everyone'),

    /*
     * More privacy (Klang 0.0.28, migration 0077; docs/02, "Perfil y privacidad"). The defaults
     * leave everything as it was, except the message requests, on for everyone (Q4), which only
     * apply to new DMs.
     */
    /** R1: who can send you a friend request. */
    friendRequestsFrom: friendRequestsFrom().notNull().default('everyone'),
    /** R2: the first DM of someone who isn't your friend goes to Requests. */
    messageRequests: boolean().notNull().default(true),
    /** R6: who sees your status, your game and your custom status. */
    presenceAudience: presenceAudience().notNull().default('everyone'),
    /** R5: show the mutual servers and friends on your profile to others. */
    showMutuals: boolean().notNull().default(true),

    /*
     * Appearance (docs/02, themes). The theme shown is, in order: one of yours or installed
     * (`theme_id`), one of our eight (`theme_preset`, its `KLANG_THEMES` id) or, with both
     * null, Klang's in its mode (`theme`). The API never leaves both set. If the theme is
     * deleted, `theme_id` goes back to null by itself.
     */
    themePreset: text(),
    themeId: snowflake().references(() => themes.id, { onDelete: 'set null' }),
    /** Your accent colour, above the theme's (RGB integer), or null: the theme's. */
    uiAccent: integer(),
    /** Font size and corner radius, in % (85-130 and 0-150). */
    fontScale: smallint().notNull().default(100),
    cornerRadius: smallint().notNull().default(100),
  },
  (table) => [
    // One theme at a time: either one of ours or one of the people's.
    check(
      'user_settings_single_theme',
      sql`${table.themePreset} IS NULL OR ${table.themeId} IS NULL`,
    ),
    // "Who has it set?", when deleting a theme (the FK's `set null` scans it).
    index('user_settings_theme_id_idx')
      .on(table.themeId)
      .where(sql`${table.themeId} IS NOT NULL`),
  ],
);
