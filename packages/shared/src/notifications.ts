/**
 * Notifications (docs/00 and docs/02): what's for you and shows in the bell.
 *
 * Only direct mentions and replies, friend requests, staff warnings and the outcome of your
 * reports. `@everyone` and `@role` stay in the channel's counter.
 */
import { z } from 'zod';

import { VERIFICATION_REJECTION_REASONS } from './app-verification.js';
import { DECISION_TYPES, REPORT_OUTCOMES } from './platform-decisions.js';
import { reportStatusSchema } from './platform-moderation.js';
import { publicUserSchema, snowflakeSchema } from './user.js';

export const NOTIFICATION_TYPES = [
  'mention',
  'reply',
  'friend_request',
  'friend_accept',
  'warning',
  'report_update',
  /**
   * A staff decision that isn't a warning (0.0.22): removing content, a feature limit, your
   * server's suspension. It shows without its content; opening it opens the notice.
   */
  'decision',
  /**
   * Your request to join the bots beta was approved or rejected (0.0.25, U15): `data.betaRequest`
   * and, in a rejection, `data.reason` if the staff gave one. Opening it opens `/developers`.
   */
  'bot_beta_request',
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

/** What's stored to paint it without more queries. All optional: it depends on the type. */
export const notificationDataSchema = z.object({
  /** Excerpt of the message (mentions and replies). */
  excerpt: z.string().optional(),
  /** Name of the channel and the server; without a server, it's a DM or a group. */
  channel: z.string().nullable().optional(),
  server: z.string().nullable().optional(),
  /** The why of a warning, or of a rejected request to join the bots beta. */
  reason: z.string().optional(),
  /** In a `bot_beta_request`: how the staff decided it (0.0.25). */
  betaRequest: z.enum(['approved', 'rejected']).optional(),
  /**
   * Also in a `bot_beta_request` (Klang 0.0.28, D.10): the verification of one of your
   * applications was decided, instead of `betaRequest`. Its name then, how it ended and, if it
   * was rejected, why (`VERIFICATION_REJECTION_REASONS`); the staff's note goes in `reason`.
   * Opening it opens the application's Verification tab. The type is the bots beta's one, so
   * no migration (docs/02, notifications).
   */
  verification: z
    .object({
      applicationId: snowflakeSchema,
      application: z.string(),
      outcome: z.enum(['approved', 'rejected']),
      rejection: z.enum(VERIFICATION_REJECTION_REASONS).optional(),
      /**
       * Klang 0.0.30: the bot was already verified and this was the review of its privileged
       * intents only (it stays verified either way).
       */
      intentsOnly: z.boolean().optional(),
    })
    .optional(),
  /**
   * Also in a `bot_beta_request` (Klang 0.0.30): one of your bots went past 100 servers and its
   * privileged intents the staff hadn't reviewed were turned off (as in Discord). Which ones;
   * opening it opens the application's Verification tab, where the review is asked.
   */
  intentsOff: z
    .object({
      applicationId: snowflakeSchema,
      application: z.string(),
      intents: z.array(z.enum(['guildMembers', 'messageContent'])),
    })
    .optional(),
  /** How a report ended up. */
  status: reportStatusSchema.optional(),
  /** Whether the report was an appeal of a sanction of yours. */
  appeal: z.boolean().optional(),
  /** How the report ended (0.0.22), and the staff's comment for whoever reported. */
  outcome: z.enum(REPORT_OUTCOMES).optional(),
  comment: z.string().optional(),
  /** In a `decision`: its type and catalog code (0.0.22). */
  type: z.enum(DECISION_TYPES).optional(),
  reasonCode: z.string().optional(),
  /** In a `decision`: it was lifted (the notice now says so on top). */
  lifted: z.boolean().optional(),
  /**
   * In a mention by an incoming webhook (0.0.23): its name and avatar as it published, since
   * there's no `actor` (docs/02, incoming webhooks).
   */
  webhook: z.object({ name: z.string(), avatarUrl: z.string().nullable() }).optional(),
  /**
   * In a `warning` (0.0.26): GitHub's secret scanning found one of your bot tokens in public
   * and Klang revoked it (docs/12, 12.5). The application, its name then, and where it was
   * found (`https` only; null if GitHub didn't say). `reason` carries the same notice already
   * written in your language, for the clients that don't know this field.
   */
  leakedToken: z
    .object({
      applicationId: snowflakeSchema,
      application: z.string(),
      url: z.string().nullable(),
    })
    .optional(),
});
export type NotificationData = z.infer<typeof notificationDataSchema>;

export const notificationSchema = z.object({
  id: snowflakeSchema,
  type: z.enum(NOTIFICATION_TYPES),
  /** Who causes it; null if it's the staff. */
  actor: publicUserSchema.nullable(),
  guildId: snowflakeSchema.nullable(),
  channelId: snowflakeSchema.nullable(),
  messageId: snowflakeSchema.nullable(),
  sanctionId: snowflakeSchema.nullable(),
  reportId: snowflakeSchema.nullable(),
  data: notificationDataSchema,
  read: z.boolean(),
  createdAt: z.string(),
});
export type Notification = z.infer<typeof notificationSchema>;

/** Mark specific ones as read, or all of them if it doesn't say which. */
export const readNotificationsSchema = z.object({
  ids: z.array(snowflakeSchema).max(100).optional(),
});

/** How many unread are counted at most: the badge says "99+" from there on. */
export const UNREAD_CAP = 99;
