/**
 * Platform moderation (phase 6, docs/02): the staff, reports, platform sanctions,
 * investigations and the staff log.
 *
 * It belongs to the whole application, apart from each server's moderation (`bans`,
 * `audit_logs`). And Better Auth's 2FA, mandatory for the staff.
 */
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

import { snowflake } from './columns.js';
import { users } from './users.js';

/** Better Auth's 2FA (`twoFactor` plugin): its fields as they are. */
export const twoFactors = pgTable(
  'two_factors',
  {
    id: snowflake().primaryKey(),
    secret: text().notNull(),
    backupCodes: text().notNull(),
    userId: snowflake()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    verified: boolean().notNull().default(true),
    failedVerificationCount: integer().notNull().default(0),
    lockedUntil: timestamp({ withTimezone: true }),
  },
  (table) => [
    index('two_factors_user_id_idx').on(table.userId),
    index('two_factors_secret_idx').on(table.secret),
  ],
);

export const staffRole = pgEnum('staff_role', ['moderator', 'admin']);

/** The platform staff. Moderator: reports and sanctions. Admin, also, the rest. */
export const staffMembers = pgTable('staff_members', {
  userId: snowflake()
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  role: staffRole().notNull(),
  /** Who gave them the role; NULL for the first one, given from the command line. */
  createdBy: snowflake(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

export const reportTargetType = pgEnum('report_target_type', [
  'message',
  'user',
  'guild',
  'appeal',
  /** Klang 0.0.28 (D.10, migration 0077): the bot's application, not its user. */
  'application',
]);
export const reportReason = pgEnum('report_reason', [
  'spam',
  'harassment',
  'illegal',
  'child_safety',
  'self_harm',
  'other',
]);
export const reportStatus = pgEnum('report_status', ['open', 'resolved', 'dismissed']);

/**
 * How a report ended (docs/02, reports: the outcome; migration 0066). `decision_upheld` and
 * `decision_reversed` only in appeals. NULL while open and in the ones closed before 0.0.22.
 */
export const reportOutcome = pgEnum('report_outcome', [
  'content_removed',
  'warning',
  'restriction',
  'other_action',
  'no_violation',
  'duplicate',
  'decision_upheld',
  'decision_reversed',
]);

export const reports = pgTable(
  'reports',
  {
    id: snowflake().primaryKey(),
    reporterId: snowflake().notNull(),
    targetType: reportTargetType().notNull(),
    /** The message's author, the reported user or the server's owner. */
    targetUserId: snowflake(),
    guildId: snowflake(),
    channelId: snowflake(),
    messageId: snowflake(),
    /** Only in an appeal: the sanction being appealed. */
    sanctionId: snowflake(),
    reason: reportReason().notNull(),
    comment: text().notNull().default(''),
    /** Copy of what was reported when reported: if the author deletes it, the evidence stays. */
    snapshot: jsonb().$type<Record<string, unknown>>(),
    /** It comes from the reason: the most serious, first. */
    priority: smallint().notNull(),
    status: reportStatus().notNull().default('open'),
    assignedTo: snowflake(),
    /** The internal note of the closing (what was done and why): never for the reporter. */
    resolution: text(),
    resolvedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    // Migration 0066 (docs/02, reports: the outcome, duplicates, the comment and the legal hold).
    outcome: reportOutcome(),
    /** The original report, in a duplicate. No FK, like the rest of the moderation. */
    duplicateOf: snowflake(),
    /** The comment for whoever reported (art. 16.5 DSA), without the other person's data. */
    publicComment: text(),
    /** Kept until then even if it's due for deletion (a legal request). */
    legalHoldUntil: timestamp({ withTimezone: true }),
    legalHoldReason: text(),
    legalHoldBy: snowflake(),
  },
  (table) => [
    index('reports_queue_idx').on(table.status, table.priority, table.id),
    index('reports_target_user_id_idx').on(table.targetUserId),
    index('reports_reporter_id_idx').on(table.reporterId),
    // Closing an original closes its open duplicates.
    index('reports_duplicate_of_idx')
      .on(table.duplicateOf)
      .where(sql`${table.duplicateOf} IS NOT NULL`),
    // "Is there an open report about this account?": what opens its named relationships.
    index('reports_open_target_user_idx')
      .on(table.targetUserId)
      .where(sql`${table.status} = 'open'`),
    // The deletion job (two years after resolving), when it's written.
    index('reports_resolved_at_idx')
      .on(table.resolvedAt)
      .where(sql`${table.resolvedAt} IS NOT NULL`),
    check(
      'reports_duplicate_check',
      sql`(${table.outcome} = 'duplicate') = (${table.duplicateOf} IS NOT NULL)`,
    ),
    check(
      'reports_legal_hold_check',
      sql`(${table.legalHoldUntil} IS NULL) = (${table.legalHoldReason} IS NULL)`,
    ),
    check('reports_public_comment_check', sql`char_length(${table.publicComment}) <= 1000`),
  ],
);

export const sanctionType = pgEnum('sanction_type', [
  'warning',
  'suspension',
  'ban',
  'guild_suspension',
  /** From 0.0.22 (migration 0066): removing content, a light decision with a notice. */
  'content_removal',
  /** Not being able to use some features until a date (`limits`). */
  'feature_limit',
  /**
   * From 0.0.25 (migration 0072): the staff suspends a bot's application. `user_id` is the
   * bot (the application's id) and the notice goes to the application's owner.
   */
  'application_suspension',
]);

/** docs/18, the three treatments: how much detail the notice gives. */
export const decisionTreatment = pgEnum('decision_treatment', [
  'standard',
  'protected',
  'restricted',
]);
/** Where a decision comes from: a report, the staff's own review or an appeal. */
export const decisionSource = pgEnum('decision_source', ['report', 'staff_review', 'appeal']);
/** What a `feature_limit` takes away (docs/02, limiting features). */
export const featureLimitKind = pgEnum('feature_limit_kind', [
  'direct_messages',
  'friend_requests',
  'reports',
  'purchases',
]);
/** In a restricted case: whether the authority was told, or it wasn't needed. */
export const authorityNotice = pgEnum('authority_notice', ['sent', 'not_required']);

export const platformSanctions = pgTable(
  'platform_sanctions',
  {
    id: snowflake().primaryKey(),
    /** To whom: a user or a server (one of the two). */
    userId: snowflake(),
    guildId: snowflake(),
    type: sanctionType().notNull(),
    /** What the affected person is shown: the why. */
    reason: text().notNull(),
    reportId: snowflake(),
    createdBy: snowflake().notNull(),
    expiresAt: timestamp({ withTimezone: true }),
    revokedAt: timestamp({ withTimezone: true }),
    revokedBy: snowflake(),
    /** When the person confirmed they had read it (only counts for warnings). */
    acknowledgedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    // The decision (migration 0066; docs/02, staff decisions and the 0.0.22 panel). `reason`
    // is from then on the staff's note for the person ('' in the restricted ones).
    /** The catalog code (`REASON_CATALOG`); NULL only in the rows from before 0.0.22. */
    reasonCode: text(),
    treatment: decisionTreatment().notNull().default('standard'),
    source: decisionSource().notNull().default('staff_review'),
    /** Something automatic spotted it first; a person always decides (art. 17.3.c DSA). */
    automatedDetection: boolean().notNull().default(false),
    /** The facts, as data: the notice is composed from them (`decisionFactsSchema`). */
    facts: jsonb().$type<Record<string, unknown>>(),
    /** Only in a `feature_limit`: what they can't do. */
    limits: featureLimitKind().array(),
    /** The notice as it was given, composed in its language. Never rewritten (only `lifted`). */
    notice: jsonb().$type<Record<string, unknown>>(),
    noticeLocale: text(),
    /** Who the notice goes to: the person, or the server's owner at that moment. */
    noticeRecipientId: snowflake(),
    noticeSentAt: timestamp({ withTimezone: true }),
    /** Only restricted: the staff confirms the evidence is kept. */
    evidencePreserved: boolean(),
    authorityNotice: authorityNotice(),
    authorityReference: text(),
  },
  (table) => [
    index('platform_sanctions_user_id_idx').on(table.userId),
    index('platform_sanctions_guild_id_idx').on(table.guildId),
    // A person's decisions (`GET /users/@me/decisions`), and the server owners'.
    index('platform_sanctions_recipient_idx')
      .on(table.noticeRecipientId, table.id.desc())
      .where(sql`${table.noticeRecipientId} IS NOT NULL`),
    check('platform_sanctions_reason_code_check', sql`${table.reasonCode} ~ '^[a-z][a-z_]{2,39}$'`),
    check(
      'platform_sanctions_source_check',
      sql`${table.source} <> 'report' OR ${table.reportId} IS NOT NULL`,
    ),
    // The new types are compared as text: Postgres doesn't let a transaction use an enum value
    // it adds (0066 adds them and these checks together).
    check(
      'platform_sanctions_limits_check',
      sql`(${table.type}::text = 'feature_limit') = (${table.limits} IS NOT NULL AND cardinality(${table.limits}) > 0)`,
    ),
    check(
      'platform_sanctions_limit_expiry_check',
      sql`${table.type}::text <> 'feature_limit' OR ${table.expiresAt} IS NOT NULL`,
    ),
    check(
      'platform_sanctions_restricted_check',
      sql`${table.treatment} <> 'restricted' OR (${table.reason} = '' AND ${table.evidencePreserved} IS TRUE AND ${table.authorityNotice} IS NOT NULL)`,
    ),
    check(
      'platform_sanctions_authority_reference_check',
      sql`char_length(${table.authorityReference}) <= 200`,
    ),
  ],
);

export const signupBlockKind = pgEnum('signup_block_kind', ['ip', 'device']);

/**
 * Coming back with another account (docs/02, signup_blocks; migration 0054): no accounts
 * are created from the devices of someone with a ban or a suspension while the block lasts
 * (30 days at most), and from 0.0.26 (migration 0075) the new accounts from their IPs are
 * created but flagged (`signup_flags`); a shared IP flags nothing. Only creating: signing in to
 * an account that already exists, yes.
 *
 * No FK, like sanctions: it survives the account deletion and expires by itself.
 */
export const signupBlocks = pgTable(
  'signup_blocks',
  {
    id: snowflake().primaryKey(),
    kind: signupBlockKind().notNull(),
    /** IPv4 as is, the /64 prefix of an IPv6, or the device mark. */
    value: text().notNull(),
    /** Who was sanctioned. */
    userId: snowflake().notNull(),
    sanctionId: snowflake().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    liftedAt: timestamp({ withTimezone: true }),
    liftedBy: snowflake(),
    /**
     * Migration 0075 (0.0.26): an IP that counted as shared when recorded (`isSharedIp`, at least
     * 3 other devices in 30 days). It's kept for the staff to see, and flags nothing.
     */
    shared: boolean().notNull().default(false),
    /** Migration 0075: how many other devices used the IP in the 30 days before; null for a device. */
    otherDevices: integer(),
  },
  (table) => [
    // The only signup query: is there an active one for this IP or this device?
    index('signup_blocks_active_idx')
      .on(table.kind, table.value, table.expiresAt)
      .where(sql`${table.liftedAt} IS NULL`),
    uniqueIndex('signup_blocks_sanction_value_key').on(table.sanctionId, table.kind, table.value),
    index('signup_blocks_user_id_idx').on(table.userId),
    index('signup_blocks_expires_at_idx').on(table.expiresAt),
  ],
);

/**
 * A new account created from the IP of someone sanctioned (docs/02, `signup_flags`; migration
 * 0075, Klang 0.0.26): it was created, and it waits for the staff to look at it. One per account
 * (the first block that matched). Apart from `users` so the hot row doesn't grow for something
 * rare, and so the panel's list has its own indexes.
 *
 * The account with an FK (it goes with the account's deletion, as the purge deletes it); the
 * block, the sanction and whoever was sanctioned without one, like the rest of the platform's
 * moderation: the block is deleted a week after expiring, and the flag still says what matched.
 */
export const signupFlags = pgTable(
  'signup_flags',
  {
    id: snowflake().primaryKey(),
    userId: snowflake()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    blockId: snowflake().notNull(),
    /** The block's value: the IPv4 or the IPv6 /64. */
    value: text().notNull(),
    sanctionId: snowflake().notNull(),
    sanctionedUserId: snowflake().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    clearedAt: timestamp({ withTimezone: true }),
    clearedBy: snowflake(),
  },
  (table) => [
    uniqueIndex('signup_flags_user_id_key').on(table.userId),
    // The panel's two lists, newest first by id (a snowflake): to review and reviewed.
    index('signup_flags_pending_idx')
      .on(table.id)
      .where(sql`${table.clearedAt} IS NULL`),
    index('signup_flags_cleared_idx')
      .on(table.id)
      .where(sql`${table.clearedAt} IS NOT NULL`),
    // The cleanup: reviewed ones 30 days after, the rest 90 days after the sign-up.
    index('signup_flags_created_at_idx').on(table.createdAt),
    index('signup_flags_cleared_at_idx').on(table.clearedAt),
  ],
);

/**
 * A sign-up the API refused because its device had a block (docs/02, `signup_attempts`;
 * migration 0075, Klang 0.0.26): for answering whoever writes to the contact address. The minimum, and
 * 30 days. Not linked to an account: there is none.
 */
export const signupAttempts = pgTable(
  'signup_attempts',
  {
    id: snowflake().primaryKey(),
    /** Which block matched, of what kind and from which sanction (no FK: they're cleaned up apart). */
    blockId: snowflake().notNull(),
    kind: signupBlockKind().notNull(),
    sanctionId: snowflake().notNull(),
    /** In lower case; null for an anonymous sign-up (it has no email). */
    email: text(),
    /** IPv4 as is, IPv6 by its /64 (`ipBucketKey`); null if the request had none. */
    ip: text(),
    /** The device mark, if it came well formed. */
    deviceId: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // The panel's search, newest first.
    index('signup_attempts_email_idx')
      .on(table.email, table.id)
      .where(sql`${table.email} IS NOT NULL`),
    index('signup_attempts_ip_idx')
      .on(table.ip, table.id)
      .where(sql`${table.ip} IS NOT NULL`),
    index('signup_attempts_created_at_idx').on(table.createdAt),
  ],
);

/**
 * A staff member's access to a conversation or (migration 0066) to an account's named
 * relationships, with a reason and for a limited time. One of the two.
 */
export const investigations = pgTable(
  'investigations',
  {
    id: snowflake().primaryKey(),
    staffId: snowflake().notNull(),
    channelId: snowflake(),
    /** An investigation on an account (docs/02, the relationships of an account). */
    userId: snowflake(),
    reason: text().notNull(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('investigations_staff_channel_idx').on(table.staffId, table.channelId),
    index('investigations_staff_user_idx')
      .on(table.staffId, table.userId)
      .where(sql`${table.userId} IS NOT NULL`),
    check(
      'investigations_target_check',
      sql`(${table.channelId} IS NULL) <> (${table.userId} IS NULL)`,
    ),
  ],
);

export const staffAction = pgEnum('staff_action', [
  'login',
  'staff_update',
  'report_view',
  'report_resolve',
  'report_dismiss',
  'content_view',
  'investigation_open',
  'user_view',
  'guild_view',
  'sanction_create',
  'sanction_revoke',
  'message_remove',
  'avatar_remove',
  /** The closed beta (phase 9): creating and revoking codes. */
  'beta_invite_create',
  'beta_invite_revoke',
  /** Billing in the panel (docs/02): seeing payment data and acting on Stripe or gifting. */
  'billing_view',
  'subscription_cancel',
  'subscription_revoke',
  'order_refund',
  'plan_grant_create',
  'plan_grant_revoke',
  /** The game catalogue in the panel (migration 0021): creating, editing and maintenance. */
  'game_create',
  'game_update',
  'game_task_start',
  /**
   * Removing what someone uploaded or wrote and shows in public (migration 0022): a profile's
   * banner, a server's banner and icon, the bio and the display name (it goes back to their
   * username).
   */
  'banner_remove',
  'guild_banner_remove',
  'guild_icon_remove',
  'bio_remove',
  'display_name_reset',
  /** Discovery (migration 0024): removing a server or letting it back, and featuring it. */
  'discovery_hide',
  'discovery_unhide',
  'discovery_feature',
  'discovery_unfeature',
  /** The Overture Pass (migration 0037): revoking it without a refund. */
  'overture_revoke',
  /**
   * The conversation with context (migration 0046): seeing what a conversation is (its
   * metadata, like a user's detail page) and closing an investigation before it expires.
   */
  'channel_view',
  'investigation_close',
  /** Coming back with another account (migration 0054): lifting a signup block by hand. */
  'signup_block_lift',
  /** The 0.0.22 panel (migration 0066; docs/02, new actions in `staff_action`). */
  'report_legal_hold',
  'report_legal_hold_lift',
  'staff_note_create',
  'relationships_view',
  'relationships_remove',
  'messages_delete_all',
  'sessions_revoke',
  'shared_accounts_view',
  'guild_joins_pause',
  'guild_joins_resume',
  'platform_banner_create',
  'platform_banner_cancel',
  /** Removing an incoming webhook from the panel (migration 0068, docs/02, incoming webhooks). */
  'webhook_remove',
  /**
   * Bots in the panel (migration 0072, Klang 0.0.25): the closed beta's list, and viewing,
   * suspending and reactivating an application. Before 0072, U5 logged them as
   * `beta_invite_*`, `sanction_*` and `user_view` with their `target_type`.
   */
  'bot_developer_add',
  'bot_developer_remove',
  'application_view',
  'application_suspend',
  'application_unsuspend',
  /**
   * Asking to join the bots beta (migration 0073, Klang 0.0.25, U15): an admin approves or
   * rejects a request. On the account (`target_type = 'user'`), the request in `details`.
   */
  'bot_beta_request_approve',
  'bot_beta_request_reject',
  /**
   * The signup blocks of 0.0.26 (migration 0075): clearing a flagged new account (on the
   * account) and searching the rejected sign-ups (without a target: the query isn't stored).
   */
  'signup_flag_clear',
  'signup_attempts_search',
  /**
   * Verifying bots (migration 0077, Klang 0.0.28, D.10): an admin approves or rejects an
   * application's verification request. On the application (`target_type = 'application'`), the
   * catalog reason of a rejection in `details`.
   */
  'application_verification_approve',
  'application_verification_reject',
]);

/**
 * The staff log: append-only. A trigger in the migration rejects `UPDATE` and `DELETE`
 * (docs/02).
 */
export const staffAuditLogs = pgTable(
  'staff_audit_logs',
  {
    id: snowflake().primaryKey(),
    staffId: snowflake().notNull(),
    action: staffAction().notNull(),
    /** `user`, `guild`, `channel`, `message`, `report`, `sanction`… */
    targetType: text(),
    targetId: snowflake(),
    reason: text(),
    details: jsonb().$type<Record<string, unknown>>(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('staff_audit_logs_staff_id_idx').on(table.staffId, table.id),
    // Migration 0066: with `id`, so a target's tab is read in order without sorting.
    index('staff_audit_logs_target_idx').on(table.targetType, table.targetId, table.id),
    index('staff_audit_logs_action_idx').on(table.action, table.id),
  ],
);

export const staffNoteTarget = pgEnum('staff_note_target', ['report', 'decision']);

/**
 * Internal notes on a report or a decision (docs/02, `staff_notes`; migration 0066): only
 * appended. Triggers reject `UPDATE` and `TRUNCATE`, and `DELETE` of one not yet expired.
 */
export const staffNotes = pgTable(
  'staff_notes',
  {
    id: snowflake().primaryKey(),
    staffId: snowflake().notNull(),
    targetType: staffNoteTarget().notNull(),
    targetId: snowflake().notNull(),
    body: text().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
  },
  (table) => [
    index('staff_notes_target_idx').on(table.targetType, table.targetId, table.id),
    index('staff_notes_expires_at_idx').on(table.expiresAt),
    check('staff_notes_body_check', sql`char_length(${table.body}) BETWEEN 1 AND 1000`),
    check(
      'staff_notes_expiry_check',
      sql`${table.expiresAt} <= ${table.createdAt} + interval '366 days'`,
    ),
  ],
);

/**
 * The scheduled global banner (docs/02, `platform_banners`; migration 0066): one at a time,
 * at most 14 days. Never edited: cancelled and created again.
 */
export const platformBanners = pgTable(
  'platform_banners',
  {
    id: snowflake().primaryKey(),
    /** By language (`{ en, es?, … }`), `en` mandatory. */
    text: jsonb().$type<Record<string, string>>().notNull(),
    linkUrl: text(),
    startsAt: timestamp({ withTimezone: true }).notNull(),
    endsAt: timestamp({ withTimezone: true }).notNull(),
    createdBy: snowflake().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    cancelledAt: timestamp({ withTimezone: true }),
    cancelledBy: snowflake(),
  },
  (table) => [
    index('platform_banners_live_idx')
      .on(table.endsAt)
      .where(sql`${table.cancelledAt} IS NULL`),
    check(
      'platform_banners_window_check',
      sql`${table.endsAt} > ${table.startsAt} AND ${table.endsAt} <= ${table.startsAt} + interval '14 days'`,
    ),
    check('platform_banners_text_check', sql`${table.text} ? 'en'`),
    check('platform_banners_link_check', sql`char_length(${table.linkUrl}) <= 500`),
  ],
);
