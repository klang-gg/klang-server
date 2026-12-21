/**
 * Gateway events (docs/03-protocolo-gateway.md).
 *
 * The list of names is complete already, even though most aren't emitted yet: that
 * way the client and the server share a single spelling and nobody writes
 * `MESSAGE_CREATED` on their own. The Zod payloads get defined as each phase
 * implements them.
 */
import {
  activitySchema,
  automodActionSchema,
  automodRuleSchema,
  automodRuleTypeSchema,
  autocompleteChoiceSchema,
  COMMAND_LIMITS,
  VOICE_STATUS_MAX_LENGTH,
  serverEmojiSchema,
  serverOvertureSchema,
  callSchema,
  pinnedConversationSchema,
  favoriteGifSchema,
  gifIdSchema,
  guildMemberSchema,
  guildPositionsSchema,
  messageCallSchema,
  messageSchema,
  modalComponentSchema,
  mySubscriptionSchema,
  NOTE_MAX_LENGTH,
  notificationSchema,
  publicProfileSchema,
  presenceStatusSchema,
  publicUserSchema,
  relationshipSchema,
  pollResultSchema,
  roleSchema,
  serverStickerSchema,
  sanctionNoticeSchema,
  serverMetaSchema,
  serverSchema,
  muteSchema,
  guildNotificationLevelSchema,
  snowflakeSchema,
  muteScopeSchema,
  customThemeSchema,
  channelTicketSchema,
  threadSchema,
  threadDeletePayloadSchema,
  threadMemberUpdatePayloadSchema,
  decisionNoticeSchema,
  featureLimitSchema,
  platformBannerSchema,
  userActivitySchema,
  userCustomStatusSchema,
  customStatusSchema,
  userGameSchema,
  userSettingsSchema,
  voiceStateSchema,
  instanceInfoSchema,
} from '@klang/shared';
import { z } from 'zod';

export const GatewayEvent = {
  READY: 'READY',
  RESUMED: 'RESUMED',

  USER_UPDATE: 'USER_UPDATE',
  /**
   * Your settings have changed (in this session or another): the language, the theme,
   * showing what you play… Whole and only to you, so all your open sessions apply them
   * right away.
   */
  USER_SETTINGS_UPDATE: 'USER_SETTINGS_UPDATE',
  /** Your added games changed: desktop detection uses them right away. */
  USER_GAMES_UPDATE: 'USER_GAMES_UPDATE',
  /**
   * You've deleted your game history (Settings › Privacy), in this session or another: only
   * to you, so the "Activity" tab of your profile empties in all of them.
   */
  USER_RECENT_GAMES_DELETE: 'USER_RECENT_GAMES_DELETE',
  /**
   * You've changed the order of your rail (in this session or another): your servers, top
   * to bottom. Only to you, so your other tabs and the desktop app reorder.
   */
  USER_GUILD_POSITIONS_UPDATE: 'USER_GUILD_POSITIONS_UPDATE',
  /**
   * You've muted or unmuted a server, a DM, a group or a channel (in this session or
   * another): docs/03, muting. Only to you, so all your tabs and the desktop app
   * apply it right away.
   */
  USER_MUTE_UPDATE: 'USER_MUTE_UPDATE',
  /**
   * You've changed your notification level in a server (in this session or another): docs/03,
   * notification level (Klang 0.0.24). Only to you, so all your tabs and the desktop app
   * apply it right away.
   */
  USER_NOTIFICATION_LEVEL_UPDATE: 'USER_NOTIFICATION_LEVEL_UPDATE',
  /**
   * You've pinned or unpinned a DM or a group in your list (in this session or another):
   * docs/03, pinned conversations. Only to you.
   */
  USER_CONVERSATION_PIN_UPDATE: 'USER_CONVERSATION_PIN_UPDATE',
  /**
   * You've changed "Allow direct messages from server members" in a server (Klang 0.0.28, R3), in
   * this session or another: `{ guildId, allowDms }`. Only to you: it never travels in your member
   * (`GUILD_MEMBER_UPDATE` goes to the whole server).
   */
  USER_GUILD_PRIVACY_UPDATE: 'USER_GUILD_PRIVACY_UPDATE',
  /** One of your themes (your own or installed) is new or has changed. Only to you. */
  USER_THEME_UPDATE: 'USER_THEME_UPDATE',
  /** One of your themes is no longer in your library. Only to you. */
  USER_THEME_DELETE: 'USER_THEME_DELETE',
  /**
   * You've written, changed or deleted your note about someone (in this session or another):
   * only to you, never to the person in the note (docs/02, `user_notes`).
   */
  USER_NOTE_UPDATE: 'USER_NOTE_UPDATE',
  /**
   * The public profile of someone you share something with (a server, a DM, a group, a
   * friendship) has changed: name, avatar, banner, bio, colour or badges.
   */
  USER_PROFILE_UPDATE: 'USER_PROFILE_UPDATE',
  PRESENCE_UPDATE: 'PRESENCE_UPDATE',
  RELATIONSHIP_ADD: 'RELATIONSHIP_ADD',
  RELATIONSHIP_UPDATE: 'RELATIONSHIP_UPDATE',
  RELATIONSHIP_REMOVE: 'RELATIONSHIP_REMOVE',

  GUILD_CREATE: 'GUILD_CREATE',
  GUILD_UPDATE: 'GUILD_UPDATE',
  GUILD_DELETE: 'GUILD_DELETE',
  GUILD_MEMBER_ADD: 'GUILD_MEMBER_ADD',
  GUILD_MEMBER_UPDATE: 'GUILD_MEMBER_UPDATE',
  GUILD_MEMBER_REMOVE: 'GUILD_MEMBER_REMOVE',
  GUILD_MEMBERS_CHUNK: 'GUILD_MEMBERS_CHUNK',
  GUILD_ROLE_CREATE: 'GUILD_ROLE_CREATE',
  GUILD_ROLE_UPDATE: 'GUILD_ROLE_UPDATE',
  GUILD_ROLE_DELETE: 'GUILD_ROLE_DELETE',
  GUILD_BAN_ADD: 'GUILD_BAN_ADD',
  GUILD_BAN_REMOVE: 'GUILD_BAN_REMOVE',
  /**
   * A server's emojis have changed (one was uploaded, renamed or deleted): the whole
   * list, to the whole server. See docs/03, emojis.
   */
  GUILD_EMOJIS_UPDATE: 'GUILD_EMOJIS_UPDATE',
  /**
   * A server's stickers have changed (one was uploaded, edited or deleted): the whole
   * list, to the whole server, like emojis. See docs/03, stickers.
   */
  GUILD_STICKERS_UPDATE: 'GUILD_STICKERS_UPDATE',
  /**
   * AutoMod for bots (Klang 0.0.27, U12; docs/03, the bot gateway): a rule created, changed or
   * deleted (`AutomodRule`), and a rule's action that ran (`AutomodExecutionPayload`). Only on
   * the `user:{botId}` channel of each bot in the server that can manage it (`MANAGE_GUILD`):
   * people's clients read the rules when they open Settings › AutoMod and never get these.
   */
  AUTOMOD_RULE_CREATE: 'AUTOMOD_RULE_CREATE',
  AUTOMOD_RULE_UPDATE: 'AUTOMOD_RULE_UPDATE',
  AUTOMOD_RULE_DELETE: 'AUTOMOD_RULE_DELETE',
  AUTOMOD_ACTION_EXECUTION: 'AUTOMOD_ACTION_EXECUTION',
  /**
   * For bots only (Klang 0.0.28, U6; docs/03, the bot gateway): a row written in a server's audit
   * log (`AuditLogEntryPayload`), on the `user:{botId}` channel of each bot in the server that
   * can read the log (`VIEW_AUDIT_LOG`), and only for the actions Discord has a number for.
   * People read the log when they open it, and never get this.
   */
  AUDIT_LOG_ENTRY_CREATE: 'AUDIT_LOG_ENTRY_CREATE',
  /**
   * For bots only (Klang 0.0.28, U6): who started or stopped following a thread
   * (`ThreadMembersPayload`), on the `user:{botId}` channel of each bot in the server that sees
   * the thread's channel. People get only their own, as `THREAD_MEMBER_UPDATE`.
   */
  THREAD_MEMBERS_UPDATE: 'THREAD_MEMBERS_UPDATE',

  CHANNEL_CREATE: 'CHANNEL_CREATE',
  CHANNEL_UPDATE: 'CHANNEL_UPDATE',
  CHANNEL_DELETE: 'CHANNEL_DELETE',
  CHANNEL_PINS_UPDATE: 'CHANNEL_PINS_UPDATE',
  /**
   * The ticket of a server channel has changed who handles it (it was claimed or handed
   * to someone else): docs/03, tickets. To whoever sees the channel.
   */
  CHANNEL_TICKET_UPDATE: 'CHANNEL_TICKET_UPDATE',

  /**
   * Public threads (Klang 0.0.24, docs/03, threads). A thread was opened, renamed or locked, or
   * deleted: to whoever sees its channel (`visibleIn` = the channel, in the envelope). The
   * create and update carry the whole thread; the delete, its id and its channel.
   */
  THREAD_CREATE: 'THREAD_CREATE',
  THREAD_UPDATE: 'THREAD_UPDATE',
  THREAD_DELETE: 'THREAD_DELETE',
  /**
   * You followed or unfollowed a thread (`{ threadId, following }`), from any of your sessions
   * or on your own (writing in it, being mentioned in it). Through your channel. Also, with
   * `revived: true`, a thread you follow that a message brought back after 7 days without any:
   * it goes back under its channel, unread, without asking for anything.
   */
  THREAD_MEMBER_UPDATE: 'THREAD_MEMBER_UPDATE',

  MESSAGE_CREATE: 'MESSAGE_CREATE',
  MESSAGE_UPDATE: 'MESSAGE_UPDATE',
  MESSAGE_DELETE: 'MESSAGE_DELETE',
  MESSAGE_DELETE_BULK: 'MESSAGE_DELETE_BULK',
  /**
   * You've read a channel up to a message (in this session or another): docs/03, multiple
   * sessions. Only to you, so the unread dot and the mentions go off
   * in all your tabs and in the desktop app. With Discord's name.
   */
  MESSAGE_ACK: 'MESSAGE_ACK',
  /** The same with several channels at once ("Mark as read" on a server or a category). */
  MESSAGE_ACK_BULK: 'MESSAGE_ACK_BULK',
  MESSAGE_REACTION_ADD: 'MESSAGE_REACTION_ADD',
  MESSAGE_REACTION_REMOVE: 'MESSAGE_REACTION_REMOVE',
  /**
   * Someone who manages messages has removed all the reactions of one emoji from a message
   * (docs/03, messages). With Discord's name.
   */
  MESSAGE_REACTION_REMOVE_EMOJI: 'MESSAGE_REACTION_REMOVE_EMOJI',
  /** The same with all the message's reactions, of every emoji. */
  MESSAGE_REACTION_REMOVE_ALL: 'MESSAGE_REACTION_REMOVE_ALL',
  /**
   * Someone has voted, changed or removed their vote in a poll (docs/03, polls):
   * their answers and the whole results, with the tally's `version`.
   */
  MESSAGE_POLL_VOTE_UPDATE: 'MESSAGE_POLL_VOTE_UPDATE',
  /** A poll has closed (when it expired, or earlier, by whoever created it). */
  MESSAGE_POLL_END: 'MESSAGE_POLL_END',
  TYPING_START: 'TYPING_START',

  VOICE_STATE_UPDATE: 'VOICE_STATE_UPDATE',
  /**
   * A voice channel's status has changed (it was set, changed or cleared, or it was
   * deleted on its own when the channel emptied): docs/03, voice. To whoever sees the channel.
   */
  VOICE_CHANNEL_STATUS_UPDATE: 'VOICE_CHANNEL_STATUS_UPDATE',
  VOICE_TOKEN: 'VOICE_TOKEN',
  CALL_CREATE: 'CALL_CREATE',
  CALL_UPDATE: 'CALL_UPDATE',
  CALL_DELETE: 'CALL_DELETE',
  /**
   * Your screen share is above the quality your plan allows (docs/05, enforced screen
   * share quality): first warning, only to you. If it continues
   * after `graceSeconds`, it's revoked (`SCREEN_SHARE_REVOKED`).
   */
  SCREEN_SHARE_QUALITY_WARNING: 'SCREEN_SHARE_QUALITY_WARNING',
  /**
   * Your screen share was revoked for staying above your plan after the warning: only to
   * you. You can't share again until `until` (`6070`). The `VOICE_STATE_UPDATE` with
   * `selfStream: false` reaches everyone as always.
   */
  SCREEN_SHARE_REVOKED: 'SCREEN_SHARE_REVOKED',
  /**
   * Your camera is above the quality your plan allows (docs/05, enforced camera
   * quality; only in DM and group calls): first warning, only to you.
   * If it continues after `graceSeconds`, it's revoked (`CAMERA_REVOKED`). Since 0.0.18.
   */
  CAMERA_QUALITY_WARNING: 'CAMERA_QUALITY_WARNING',
  /**
   * Your camera was revoked for staying above your plan after the warning: only to you.
   * LiveKit unpublishes it (you lose the permission to publish it in the room) and it isn't
   * granted to you again until `until`, not in the token either. Since 0.0.18.
   */
  CAMERA_REVOKED: 'CAMERA_REVOKED',

  /** To the sanctioned person: the why. If it bars them from the app, their connection is closed. */
  SANCTION_APPLIED: 'SANCTION_APPLIED',
  /** You've acknowledged a warning (in another tab): it stops taking over the app here too. */
  WARNING_ACKNOWLEDGED: 'WARNING_ACKNOWLEDGED',
  /**
   * A staff decision that neither bars you from the app nor is a warning (0.0.22): removing
   * your content, a feature limit, your server's suspension. Only to whom the notice goes;
   * again when it's lifted, with `revokedAt` and its `lifted` section. Apart from
   * `SANCTION_APPLIED` on purpose: a web before 0.0.22 treats any of those that isn't a warning
   * as "you've been sanctioned".
   */
  DECISION_NOTICE: 'DECISION_NOTICE',
  /** Your feature limits in force, the whole list, when one is set or lifted (0.0.22). */
  FEATURE_LIMITS_UPDATE: 'FEATURE_LIMITS_UPDATE',
  /**
   * The global banners, live and upcoming, the whole list (0.0.22): to **every** ready session,
   * through `platform:broadcast` (`PLATFORM_BROADCAST_CHANNEL`), which only the API publishes.
   */
  PLATFORM_BANNERS_UPDATE: 'PLATFORM_BANNERS_UPDATE',

  /**
   * The account was deleted or has a deletion pending (GDPR, phase 9). It doesn't reach
   * the client: the gateway receives it on the person's channel and closes all their
   * connections with 4011.
   */
  ACCOUNT_DELETED: 'ACCOUNT_DELETED',

  /**
   * Sessions of the person were closed (Better Auth ones). It doesn't reach the client
   * either: the gateway closes with 4012 their connections of those sessions. With
   * `keepSessionId`, all but that one (changing the password while signing out the others,
   * "Log out all others"); with `keepSessionId: null`, all of them (resetting the
   * password by email); with `sessionIds`, only those (closing one from Settings › Security).
   */
  SESSIONS_REVOKED: 'SESSIONS_REVOKED',

  /**
   * Your list of open sessions changed (0.0.23): one was signed out, closed from Settings ›
   * Security, or a new sign-in happened somewhere. `{}`: Settings › Security fetches the list
   * again if it's open. The API publishes it on a new session; on `SESSIONS_REVOKED` the gateway
   * sends it to the connections that stay.
   */
  SESSIONS_UPDATE: 'SESSIONS_UPDATE',

  /**
   * Between gateways, never to the client (0.0.22): the person has more than
   * `MAX_SESSIONS_PER_USER` gateway sessions open, and the instance that has these closes
   * them with 4014. `{ sessionIds }`, gateway session ids (those of the `HELLO`).
   */
  GATEWAY_SESSIONS_EVICTED: 'GATEWAY_SESSIONS_EVICTED',

  /** Notifications (docs/00): a new one for you, and the ones you've read (in any tab). */
  NOTIFICATION_CREATE: 'NOTIFICATION_CREATE',
  NOTIFICATIONS_READ: 'NOTIFICATIONS_READ',

  SUBSCRIPTION_UPDATE: 'SUBSCRIPTION_UPDATE',
  GUILD_TIER_UPDATE: 'GUILD_TIER_UPDATE',

  /** You've saved or removed a GIF (in another tab or device): only to you. */
  GIF_FAVORITE_ADD: 'GIF_FAVORITE_ADD',
  GIF_FAVORITE_REMOVE: 'GIF_FAVORITE_REMOVE',

  /** You've saved or removed a message (docs/02, `saved_messages`): only to you. */
  SAVED_MESSAGE_ADD: 'SAVED_MESSAGE_ADD',
  SAVED_MESSAGE_REMOVE: 'SAVED_MESSAGE_REMOVE',

  /**
   * A server's stats dashboards have changed (docs/02, stats): the shared ones, to
   * whoever sees the stats (the gateway filters by `VIEW_GUILD_INSIGHTS`); yours, only to
   * your sessions. It doesn't carry the dashboard: whoever has it open asks for it again.
   */
  STATS_DASHBOARDS_UPDATE: 'STATS_DASHBOARDS_UPDATE',

  /**
   * A server's raid alert has paused joins (docs/02, raid protection): only to
   * whoever has `MANAGE_GUILD` (the gateway filters it), for their notice with "Resume
   * joins". The pause state reaches everyone with `GUILD_UPDATE`.
   */
  GUILD_RAID_ALERT: 'GUILD_RAID_ALERT',

  /**
   * Something changed in a channel's incoming webhooks (Klang 0.0.23, docs/03, webhooks): one
   * was created, edited, regenerated, moved or deleted. To whoever sees the channel (it carries
   * `channelId`, so the gateway filters it by `VIEW_CHANNEL`), and with nothing secret: whoever
   * has the Integrations list open asks for it again; everyone else does nothing.
   */
  WEBHOOKS_UPDATE: 'WEBHOOKS_UPDATE',

  /**
   * The bots' commands (Klang 0.0.26, docs/03, commands and interactions). The first five go
   * only to **whoever used the command** (`user:{id}`, all their sessions; `nonce` tells the tab
   * that used it), never to the channel.
   *
   * The app answered in time with a message (callback 4), or the message of a "thinking…" came
   * (or the app deleted it unwritten), or (0.0.27) it acknowledged or updated a component's
   * message (6, 7) or opened a modal (9): the "sending…" or "thinking…" state ends. The message
   * itself arrives **before**, as `MESSAGE_CREATE`/`MESSAGE_UPDATE` (to the channel), their
   * ephemeral ones, or `INTERACTION_MODAL` (docs/03, the order of each answer).
   */
  INTERACTION_SUCCESS: 'INTERACTION_SUCCESS',
  /**
   * The app answered in time with "thinking…" (callback 5): "Dado is thinking…" in the message's
   * place, until a message of that interaction arrives, `INTERACTION_SUCCESS` or
   * `INTERACTION_FAILURE`.
   */
  INTERACTION_DEFERRED: 'INTERACTION_DEFERRED',
  /** The app didn't answer in 3 s, or its answer wasn't valid: "The app didn't respond". */
  INTERACTION_FAILURE: 'INTERACTION_FAILURE',
  /** The suggestions for the option being typed (callback 8), already in the person's language. */
  INTERACTION_AUTOCOMPLETE_RESULT: 'INTERACTION_AUTOCOMPLETE_RESULT',
  /**
   * The app answered with a modal (callback 9, Klang 0.0.27): a form to fill in. Like the others,
   * to `user:{id}`, but only the tab whose `nonce` it carries opens it; the person's other tabs
   * ignore it. Sending it is a `POST /api/v1/interactions` with `kind: 'modal_submit'`. An
   * `INTERACTION_SUCCESS` of the same interaction follows it.
   */
  INTERACTION_MODAL: 'INTERACTION_MODAL',
  /**
   * An ephemeral message (`flags: 64`): only the person who used the command sees it. Never
   * stored: it lives in Valkey the interaction's 15 minutes and disappears on reload (P5).
   */
  EPHEMERAL_MESSAGE_CREATE: 'EPHEMERAL_MESSAGE_CREATE',
  EPHEMERAL_MESSAGE_UPDATE: 'EPHEMERAL_MESSAGE_UPDATE',
  EPHEMERAL_MESSAGE_DELETE: 'EPHEMERAL_MESSAGE_DELETE',
  /**
   * The commands someone can use in a server (or the DM with a bot) changed: a bot registered or
   * deleted some, their permissions changed, or a bot came in or went. To the whole server
   * (`guild:{id}`), with nothing else: whoever has its list cached drops it and asks again
   * (`GET /api/v1/channels/:id/commands`) the next time they open the picker.
   */
  APPLICATION_COMMANDS_UPDATE: 'APPLICATION_COMMANDS_UPDATE',
} as const;

export type GatewayEvent = (typeof GatewayEvent)[keyof typeof GatewayEvent];

/**
 * `READY`: the snapshot the client starts with.
 *
 * The arrays of guilds, relationships, unreads and private channels already exist in
 * the shape, even if until Phases 3 and 4 they arrive empty: the client is written once
 * against the final shape and doesn't need touching up afterwards.
 */
export const readyPayloadSchema = z.object({
  sessionId: z.string(),
  resumeUrl: z.string(),
  user: publicUserSchema,
  settings: userSettingsSchema,
  relationships: z.array(z.unknown()),
  readStates: z.array(z.unknown()),
  guilds: z.array(serverSchema),
  /** Who is in which voice channel, across all of the person's servers, DMs and groups. */
  voiceStates: z.array(voiceStateSchema),
  /** The ongoing calls in their DMs and groups (with who they're ringing). */
  calls: z.array(callSchema),
  privateChannels: z.array(z.unknown()),
  /** Your individual subscription (docs/06), or null if you've never had one. */
  subscription: mySubscriptionSchema.nullable(),
  /** How many unread notifications you have (up to `UNREAD_CAP + 1`, for the "99+"). */
  unreadNotifications: z.number().int().min(0),
  /**
   * Staff warnings you haven't acknowledged yet: they take over the app until you do. From
   * 0.0.22 with the whole `DecisionNotice` (its composed notice).
   */
  pendingWarnings: z.array(sanctionNoticeSchema.or(decisionNoticeSchema)),
  /**
   * What your friends and the people in your DMs and groups are playing now: only those
   * who are playing something, share it and aren't invisible. A server's members' arrive
   * with their pages (`GUILD_MEMBERS_CHUNK`).
   */
  activities: z.array(userActivitySchema),
  /**
   * Klang 0.0.28 (P1): the custom statuses of the same people as `activities` (your friends and the
   * people in your DMs and groups), only of those who have one, aren't offline or invisible, and
   * let you see them (R6, `isPresenceVisibleTo`). Yours goes in `user.customStatus`. Optional to
   * read: a gateway from before 0.0.28 doesn't send it (nobody has one).
   */
  customStatuses: z.array(userCustomStatusSchema).optional(),
  /**
   * What you have muted now (docs/03, muting): servers, DMs and groups (`guild`) and
   * server channels (`channel`). Without the ones that have already expired.
   */
  mutes: z.array(muteSchema),
  /**
   * Your notification level in each server where it isn't the default "only mentions"
   * (docs/03, notification level; Klang 0.0.24). Optional to read: a 0.0.23 gateway doesn't
   * send it, and without it every server is "only mentions".
   */
  notificationLevels: z.array(guildNotificationLevelSchema).optional(),
  /**
   * The DMs and groups you have pinned at the top of your list (docs/03, pinned
   * conversations), with since when: at most `PINNED_CONVERSATIONS_LIMIT`, the last
   * pinned first.
   */
  pinnedConversations: z.array(pinnedConversationSchema),
  /**
   * 0.0.22 (docs/03, decisions, limits and banner), optional to read: your feature limits in
   * force (the same as `FEATURE_LIMITS_UPDATE`) and the global banners, live and upcoming (the
   * same as `PLATFORM_BANNERS_UPDATE`, from the gateway's memory, without a query).
   */
  featureLimits: z.array(featureLimitSchema).optional(),
  banners: z.array(platformBannerSchema).optional(),
  /**
   * Klang 0.0.30 (docs/03, the instance; docs/14): the edition and what this instance has, so the
   * web knows without asking anything else on starting: Klang Cloud's is always the same
   * (`CLOUD_INSTANCE`); a self-hosted install's says it has no billing and what the operator set.
   * Optional to read: a 0.0.29 gateway doesn't send it, and without it it's Klang Cloud. Since
   * 0.0.31 it also says whether bots exist here (`bots`, from `BOTS_ENABLED`, optional to read).
   */
  instance: instanceInfoSchema.optional(),
});

/** The Valkey channel of what goes to every session (0.0.22): only the API publishes on it. */
export const PLATFORM_BROADCAST_CHANNEL = 'platform:broadcast';

/** At most this many banners travel at once (docs/02, `platform_banners`: today, one). */
export const BANNERS_MAX = 5;

export const decisionNoticePayloadSchema = z.object({ decision: decisionNoticeSchema });
export const featureLimitsUpdatePayloadSchema = z.object({ limits: z.array(featureLimitSchema) });
export const platformBannersUpdatePayloadSchema = z.object({
  banners: z.array(platformBannerSchema).max(BANNERS_MAX),
});
export type DecisionNoticePayload = z.infer<typeof decisionNoticePayloadSchema>;
export type FeatureLimitsUpdatePayload = z.infer<typeof featureLimitsUpdatePayloadSchema>;
export type PlatformBannersUpdatePayload = z.infer<typeof platformBannersUpdatePayloadSchema>;

/**
 * `GUILD_BAN_ADD` and `GUILD_BAN_REMOVE`, only to whoever can ban (docs/03). `user` is the banned
 * person (0.0.25): the bot gateway needs it for Discord's `{ guild_id, user }`, and by then they're
 * no longer a member it could look up. An 0.0.24 API publishes it without `user`.
 */
export const guildBanPayloadSchema = z.object({
  guildId: snowflakeSchema,
  userId: snowflakeSchema,
  user: publicUserSchema.optional(),
});
export type GuildBanPayload = z.infer<typeof guildBanPayloadSchema>;

/** `AUTOMOD_RULE_CREATE`, `_UPDATE` and `_DELETE` (0.0.27, U12): the rule, as the API gives it. */
export const automodRulePayloadSchema = automodRuleSchema;
export type AutomodRulePayload = z.infer<typeof automodRulePayloadSchema>;

/**
 * `AUTOMOD_ACTION_EXECUTION` (0.0.27, U12): one of a rule's actions ran on what `userId` wrote
 * in `channelId`. `content` is what they wrote and `match` what matched (empty if nothing in
 * particular, as a mention cap). Only to bots that can manage the server (docs/03).
 */
export const automodExecutionPayloadSchema = z.object({
  guildId: snowflakeSchema,
  channelId: snowflakeSchema,
  userId: snowflakeSchema,
  ruleId: snowflakeSchema,
  ruleType: automodRuleTypeSchema,
  action: automodActionSchema,
  content: z.string(),
  match: z.string(),
});
export type AutomodExecutionPayload = z.infer<typeof automodExecutionPayloadSchema>;

/**
 * `AUDIT_LOG_ENTRY_CREATE` (0.0.28, U6): the row as it was written (`audit_logs`, ids as text).
 * The bot gateway turns it into Discord's entry with the server's roles it has in memory.
 */
export const auditLogEntryPayloadSchema = z.object({
  guildId: snowflakeSchema,
  id: snowflakeSchema,
  actorId: snowflakeSchema.nullable(),
  action: z.string(),
  targetId: snowflakeSchema.nullable(),
  changes: z.record(z.string(), z.object({ before: z.unknown(), after: z.unknown() })).nullable(),
});
export type AuditLogEntryPayload = z.infer<typeof auditLogEntryPayloadSchema>;

/**
 * `THREAD_MEMBERS_UPDATE` (0.0.28, U6): who started following a thread (with when) and who
 * stopped, and how many follow it now (counted up to 50, as Discord's `member_count`).
 */
export const threadMembersPayloadSchema = z.object({
  guildId: snowflakeSchema,
  threadId: snowflakeSchema,
  parentId: snowflakeSchema,
  memberCount: z.number().int().min(0),
  added: z.array(z.object({ userId: snowflakeSchema, joinedAt: z.string() })),
  removedIds: z.array(snowflakeSchema),
});
export type ThreadMembersPayload = z.infer<typeof threadMembersPayloadSchema>;

/**
 * `MESSAGE_DELETE_BULK`: several messages of one channel turned into tombstones at once (the
 * staff deleting all of an account's messages, 0.0.22). The same as a `MESSAGE_DELETE` each.
 */
export const messageDeleteBulkPayloadSchema = z.object({
  ids: z.array(snowflakeSchema).min(1).max(500),
  channelId: snowflakeSchema,
  guildId: snowflakeSchema,
});
export type MessageDeleteBulkPayload = z.infer<typeof messageDeleteBulkPayloadSchema>;

export const notificationCreatePayloadSchema = notificationSchema;
/** `ids: null` means "all". */
export const notificationsReadPayloadSchema = z.object({
  ids: z.array(snowflakeSchema).nullable(),
});
export const warningAcknowledgedPayloadSchema = z.object({ id: snowflakeSchema });
export type NotificationsReadPayload = z.infer<typeof notificationsReadPayloadSchema>;
export type WarningAcknowledgedPayload = z.infer<typeof warningAcknowledgedPayloadSchema>;

/** A video quality: width, height and fps (the one in `maxScreenShareQuality`). */
const videoQualitySchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  fps: z.number().int().positive(),
});

/**
 * `SCREEN_SHARE_QUALITY_WARNING`: where it's being shared, the quality your plan allows and
 * how long is left before it's revoked if it doesn't come down.
 */
export const screenShareQualityWarningPayloadSchema = z.object({
  guildId: snowflakeSchema,
  channelId: snowflakeSchema,
  allowed: videoQualitySchema,
  graceSeconds: z.number().int().positive(),
});
export type ScreenShareQualityWarningPayload = z.infer<
  typeof screenShareQualityWarningPayloadSchema
>;

/** `SCREEN_SHARE_REVOKED`: where it was revoked, the allowed quality and until when (ISO). */
export const screenShareRevokedPayloadSchema = z.object({
  guildId: snowflakeSchema,
  channelId: snowflakeSchema,
  allowed: videoQualitySchema,
  until: z.string(),
});
export type ScreenShareRevokedPayload = z.infer<typeof screenShareRevokedPayloadSchema>;

/** `CAMERA_QUALITY_WARNING`: the same as the screen share one, with your camera's quality. */
export const cameraQualityWarningPayloadSchema = screenShareQualityWarningPayloadSchema;
export type CameraQualityWarningPayload = z.infer<typeof cameraQualityWarningPayloadSchema>;

/** `CAMERA_REVOKED`: where it was revoked, the allowed quality and until when (ISO). */
export const cameraRevokedPayloadSchema = screenShareRevokedPayloadSchema;
export type CameraRevokedPayload = z.infer<typeof cameraRevokedPayloadSchema>;

export const resumedPayloadSchema = z.object({
  /** How many events were replayed from the buffer. Useful for debugging and metrics. */
  replayed: z.number().int().min(0),
});

export const userUpdatePayloadSchema = publicUserSchema;

/** The whole settings, as `PATCH /users/@me/settings` returns them. */
export const userSettingsUpdatePayloadSchema = userSettingsSchema;

/**
 * Another person's profile, to repaint them wherever they appear without reloading
 * (docs/03). Only what is visible of them: no email and no status. They also get their
 * own `USER_UPDATE`.
 */
export const userProfileUpdatePayloadSchema = publicProfileSchema;
export type UserProfileUpdatePayload = z.infer<typeof userProfileUpdatePayloadSchema>;

/**
 * Someone has come online, changed status or left.
 *
 * The status is the **effective** one, not the chosen one: it includes `offline`, which
 * is where everyone goes when they close their last session and also what's shown for
 * someone who has gone invisible. The chosen status (`userStatusSchema`) travels towards
 * the server, in the `PRESENCE_UPDATE` opcode the client sends.
 *
 * The exception is the one the person themselves gets on their channel when they change
 * status by hand: that one carries the **chosen** one (`invisible` included), so their
 * other tabs paint the same as the one that changed it.
 *
 * **Friends** also get it on their own channel (October 2026, docs/03, presence
 * for friends), with an empty `guildIds`: the effective one, as for guilds, and on becoming
 * friends, the one at that moment (the API sends it). Whoever shares something with the
 * person receives it more than once; applying it again changes nothing.
 *
 * **Paths** (Klang 0.0.28, R6, docs/03, who sees your status): what arrives through each path can
 * differ, because "Who can see your status" decides per path, not per person. The path is read
 * from `guildIds` (`presencePathKey`, presence-paths.ts): one guild, that guild's channel (a
 * server, a DM or a group); empty, the friend's channel. The client keeps one presence per path
 * and person and shows the most visible (`mostVisiblePresence`); a friend who shares a server gets
 * both. About yourself, the paths don't count: your own channel brings your chosen status.
 */
export const presenceUpdatePayloadSchema = z.object({
  userId: snowflakeSchema,
  status: presenceStatusSchema,
  /**
   * In which guilds this person must be repainted. A DM is a guild too. Empty in what
   * reaches a friend on their channel: they aren't told about servers they're not in.
   */
  guildIds: z.array(snowflakeSchema),
  /**
   * What they're playing, or null. Always null if they show as offline (or invisible) or
   * if they don't share it (Privacy › "Show what you’re playing"): the gateway decides, not
   * the client. With `cover` (optional), the IGDB cover the gateway looks up (docs/03,
   * games).
   */
  activity: activitySchema.nullable(),
  /**
   * Their custom status (Klang 0.0.28, P1), or null: with the same rule as `activity` (null if
   * they show as offline or invisible, or if this path doesn't see them, R6). Optional to read: a
   * gateway from before 0.0.28 doesn't send it, and then there's none. A client hides it at its
   * `expiresAt` even if the event that clears it arrives late (`liveCustomStatus`).
   */
  customStatus: customStatusSchema.nullable().optional(),
});

/** Your added games, whole (at most `USER_GAMES_LIMIT`). */
export const userGamesUpdatePayloadSchema = z.object({ games: z.array(userGameSchema) });

/** Your game history was deleted entirely: it carries nothing else. */
export const userRecentGamesDeletePayloadSchema = z.object({});

/**
 * The order of your rail as it was saved: your placed servers, top to bottom. The ones
 * not listed (one just joined) go above all of them, as in the `READY`.
 */
export const userGuildPositionsUpdatePayloadSchema = guildPositionsSchema;

/**
 * One of your mutes, as it ended up: `muted` and until when (`until`: the time in ISO, or
 * `null` until you turn it back on), or `muted: false` and `until: null` if it was removed.
 */
export const userMuteUpdatePayloadSchema = z.object({
  scope: muteScopeSchema,
  id: snowflakeSchema,
  muted: z.boolean(),
  until: z.string().nullable(),
});
export type UserMuteUpdatePayload = z.infer<typeof userMuteUpdatePayloadSchema>;

/**
 * Your notification level in a server as it ended up (Klang 0.0.24): `all`, `mentions` (the
 * default, also when it's reset) or `nothing`.
 */
export const userNotificationLevelUpdatePayloadSchema = guildNotificationLevelSchema;
export type UserNotificationLevelUpdatePayload = z.infer<
  typeof userNotificationLevelUpdatePayloadSchema
>;

/**
 * You've pinned or unpinned a DM or a group, as it ended up: `pinnedAt` is since when (in
 * ISO), or `null` if it no longer is. Closing a DM or leaving a group doesn't send it: its
 * `CHANNEL_DELETE` already says so.
 */
export const userConversationPinUpdatePayloadSchema = z.object({
  guildId: snowflakeSchema,
  pinnedAt: z.string().nullable(),
});
export type UserConversationPinUpdatePayload = z.infer<
  typeof userConversationPinUpdatePayloadSchema
>;

/**
 * `USER_GUILD_PRIVACY_UPDATE` (Klang 0.0.28, R3): whether you allow DMs from the members of that
 * server, as it ended up. Only to you. In the `READY` and in every `GUILD_CREATE` it goes in `me`
 * (`me.allowDms`).
 */
export const userGuildPrivacyUpdatePayloadSchema = z.object({
  guildId: snowflakeSchema,
  allowDms: z.boolean(),
});
export type UserGuildPrivacyUpdatePayload = z.infer<typeof userGuildPrivacyUpdatePayloadSchema>;

/**
 * One of your themes (your own or installed) is new or has changed, whole: you created,
 * edited, published or installed it in another session. Only to you (docs/03, themes).
 */
export const userThemeUpdatePayloadSchema = z.object({ theme: customThemeSchema });

/** One of your themes is gone: you deleted it, removed it, or its owner deleted it. */
export const userThemeDeletePayloadSchema = z.object({ themeId: snowflakeSchema });

/**
 * Your note about `userId` as it was saved (already trimmed), or null if you deleted it.
 * Only on your channel: to your other sessions and to the one that changed it.
 */
export const userNoteUpdatePayloadSchema = z.object({
  userId: snowflakeSchema,
  note: z.string().max(NOTE_MAX_LENGTH).nullable(),
});
export type UserNoteUpdatePayload = z.infer<typeof userNoteUpdatePayloadSchema>;

/** Nothing: the list is fetched again (`GET /users/@me/sessions`), it doesn't travel here. */
export const sessionsUpdatePayloadSchema = z.strictObject({});
export type SessionsUpdatePayload = z.infer<typeof sessionsUpdatePayloadSchema>;

/**
 * Internal, from the API to the gateway (it doesn't reach the client): which sessions are
 * closed. Either all but one (`keepSessionId`; null, all of them), or only some (`sessionIds`).
 */
export const sessionsRevokedPayloadSchema = z.union([
  z.object({ keepSessionId: z.string().min(1).nullable() }),
  z.object({ sessionIds: z.array(z.string().min(1)).min(1).max(100) }),
]);

/**
 * Whether a connection of the session `authSessionId` is closed by this notice. Null is a
 * connection from a ticket issued before the session was stored: it's closed by "all" and
 * by "all but one", never by a list.
 */
export function isSessionRevoked(
  notice: z.infer<typeof sessionsRevokedPayloadSchema>,
  authSessionId: string | null,
): boolean {
  if ('sessionIds' in notice) {
    return authSessionId !== null && notice.sessionIds.includes(authSessionId);
  }
  return notice.keepSessionId === null || authSessionId !== notice.keepSessionId;
}

/** Internal, between gateways: the gateway sessions closed for going over the cap (4014). */
export const gatewaySessionsEvictedPayloadSchema = z.object({
  sessionIds: z.array(z.string().min(1).max(64)).min(1).max(100),
});
export type GatewaySessionsEvictedPayload = z.infer<typeof gatewaySessionsEvictedPayloadSchema>;

export type ReadyPayload = z.infer<typeof readyPayloadSchema>;
export type SessionsRevokedPayload = z.infer<typeof sessionsRevokedPayloadSchema>;
export type ResumedPayload = z.infer<typeof resumedPayloadSchema>;
export type UserUpdatePayload = z.infer<typeof userUpdatePayloadSchema>;
export type UserSettingsUpdatePayload = z.infer<typeof userSettingsUpdatePayloadSchema>;
export type PresenceUpdatePayload = z.infer<typeof presenceUpdatePayloadSchema>;
export type UserGamesUpdatePayload = z.infer<typeof userGamesUpdatePayloadSchema>;
export type UserGuildPositionsUpdatePayload = z.infer<typeof userGuildPositionsUpdatePayloadSchema>;
export type UserThemeUpdatePayload = z.infer<typeof userThemeUpdatePayloadSchema>;
export type UserThemeDeletePayload = z.infer<typeof userThemeDeletePayloadSchema>;

/**
 * `MESSAGE_CREATE` carries the `nonce` when the recipient is the author themselves: it's
 * what lets them reconcile the message they already painted in grey with the confirmed
 * one, without it showing up twice (docs/03).
 *
 * An AutoMod alert is just another `MESSAGE_CREATE`, of type `automod_alert` and with
 * `automod` (which rule, where, what matched), in the alerts channel the server chose
 * (docs/03, messages). What gets blocked has no event: it doesn't exist.
 *
 * A role panel is a message of type `role_panel` with `rolePanel` (docs/03, role
 * panels): it arrives with `MESSAGE_CREATE`, is edited with `MESSAGE_UPDATE` and pressing
 * its buttons has no event of its own (it's the `GUILD_MEMBER_UPDATE` of whoever presses).
 *
 * Tickets (docs/03, tickets) work the same: the panel is a `ticket_panel` with
 * `ticketPanel`; each thing that happens in a ticket, a `ticket_event` with `ticketEvent`,
 * and the welcome (`opened`) also carries `ticket` and comes back with a `MESSAGE_UPDATE`
 * on every action. The ticket channel appears and disappears from each person's view with
 * the rebuilt `GUILD_CREATE`, as when its overwrites are changed by hand.
 */
export const messageCreatePayloadSchema = messageSchema;
export const messageUpdatePayloadSchema = messageSchema;

/** A saved GIF, whole; and the id of the one removed. They only go to their owner. */
export const gifFavoriteAddPayloadSchema = favoriteGifSchema;
export const gifFavoriteRemovePayloadSchema = z.object({ id: gifIdSchema });
export type GifFavoriteRemovePayload = z.infer<typeof gifFavoriteRemovePayloadSchema>;

/** A message saved to or removed from your list, in any session of yours. */
export const savedMessagePayloadSchema = z.object({ messageId: snowflakeSchema });
export type SavedMessagePayload = z.infer<typeof savedMessagePayloadSchema>;

export const messageDeletePayloadSchema = z.object({
  id: snowflakeSchema,
  channelId: snowflakeSchema,
  guildId: snowflakeSchema,
  /**
   * `true`: it was already a tombstone and has been removed; the client takes it out of the
   * list instead of leaving "This message was deleted". Without it (or `false`), a
   * normal delete.
   */
  purged: z.boolean().optional(),
});

/**
 * `MESSAGE_ACK`: how far you've read a channel, as you asked for it (the database keeps the
 * greater of the two: it only moves forward). Reading clears the channel's mentions: it
 * carries no counter, because it always goes back to zero. It goes on your channel, without
 * `guildId`: it doesn't go through the `VIEW_CHANNEL` filter (the API has already checked
 * you see it) and it's as small as possible, because it's sent every time you read something.
 *
 * **"Mark unread"** (Klang 0.0.20, `POST /channels/:id/messages/:mid/unread`) is the same
 * event with `manual: true` and the recomputed `mentionCount`: there `messageId` is the new
 * pointer, **behind** what was read (the id right before the marked message), and each session
 * takes it as it comes instead of keeping the greater one, as Discord's `manual` ack. Both
 * fields are optional: a client from before 0.0.20 ignores them and applies it as a read that
 * doesn't move anything forward, so for it nothing changes (docs/03).
 */
export const messageAckPayloadSchema = z.object({
  channelId: snowflakeSchema,
  messageId: snowflakeSchema,
  manual: z.literal(true).optional(),
  mentionCount: z.number().int().min(0).optional(),
});
export type MessageAckPayload = z.infer<typeof messageAckPayloadSchema>;

/**
 * `MESSAGE_ACK_BULK`: several channels read at once (`PUT /users/@me/read-states`), in a
 * single event and not one per channel. Each one, like a `MESSAGE_ACK`.
 */
export const messageAckBulkPayloadSchema = z.object({
  readStates: z.array(messageAckPayloadSchema),
});
export type MessageAckBulkPayload = z.infer<typeof messageAckBulkPayloadSchema>;

export const messageReactionPayloadSchema = z.object({
  messageId: snowflakeSchema,
  channelId: snowflakeSchema,
  guildId: snowflakeSchema,
  userId: snowflakeSchema,
  emoji: z.string(),
});

/**
 * `MESSAGE_REACTION_REMOVE_EMOJI`: all the reactions with `emoji` of a message are gone
 * (someone with `MANAGE_MESSAGES` did it). `emoji`, with the key the message had stored,
 * as in `MESSAGE_REACTION_ADD`. It carries `channelId`, so the gateway filters it by
 * `VIEW_CHANNEL`.
 */
export const messageReactionRemoveEmojiPayloadSchema = z.object({
  messageId: snowflakeSchema,
  channelId: snowflakeSchema,
  guildId: snowflakeSchema,
  emoji: z.string(),
});
export type MessageReactionRemoveEmojiPayload = z.infer<
  typeof messageReactionRemoveEmojiPayloadSchema
>;

/** `MESSAGE_REACTION_REMOVE_ALL`: the message is left without any reaction. */
export const messageReactionRemoveAllPayloadSchema = z.object({
  messageId: snowflakeSchema,
  channelId: snowflakeSchema,
  guildId: snowflakeSchema,
});
export type MessageReactionRemoveAllPayload = z.infer<typeof messageReactionRemoveAllPayloadSchema>;

/**
 * A message was pinned or unpinned (or deleted while pinned). Only what changes: the
 * client applies it to the message it has and to the pinned list. A `MESSAGE_UPDATE` isn't
 * sent, since it carries the reactions with the `me` of whoever pins and would overwrite
 * everyone else's. It carries `channelId`, so the gateway filters it by `VIEW_CHANNEL`.
 */
export const channelPinsUpdatePayloadSchema = z.object({
  guildId: snowflakeSchema,
  channelId: snowflakeSchema,
  messageId: snowflakeSchema,
  /** When it was pinned, or null if it's no longer pinned. */
  pinnedAt: z.string().nullable(),
});

export type ChannelPinsUpdatePayload = z.infer<typeof channelPinsUpdatePayloadSchema>;

/**
 * A vote in a poll (docs/03, polls). It carries the **whole** results and not a
 * "+1": with the `version`, the client only applies the newest even if two votes reach it
 * out of order, and a repeated one doesn't count twice. `answerIds` is what `userId` has
 * voted now (empty: they removed their vote); if it's the viewer, it's their `me`. It
 * carries `channelId`, so the gateway filters it by `VIEW_CHANNEL`.
 */
export const pollVoteUpdatePayloadSchema = z.object({
  guildId: snowflakeSchema,
  channelId: snowflakeSchema,
  messageId: snowflakeSchema,
  userId: snowflakeSchema,
  answerIds: z.array(z.number().int()),
  /**
   * What this vote added and took away (0.0.27, U12): the bot gateway turns them into Discord's
   * `MESSAGE_POLL_VOTE_ADD` and `_REMOVE`, one per answer. A 0.0.26 API doesn't send them; the
   * web doesn't read them.
   */
  added: z.array(z.number().int()).optional(),
  removed: z.array(z.number().int()).optional(),
  results: z.array(pollResultSchema),
  voters: z.number().int().min(0),
  version: z.number().int().min(0),
});

export type PollVoteUpdatePayload = z.infer<typeof pollVoteUpdatePayloadSchema>;

/** A poll has closed: when, and the results it ends with. */
export const pollEndPayloadSchema = z.object({
  guildId: snowflakeSchema,
  channelId: snowflakeSchema,
  messageId: snowflakeSchema,
  endedAt: z.string(),
  results: z.array(pollResultSchema),
  voters: z.number().int().min(0),
  version: z.number().int().min(0),
});

export type PollEndPayload = z.infer<typeof pollEndPayloadSchema>;

export const typingStartPayloadSchema = z.object({
  /** The channel's guild: with it, the gateway filters it by VIEW_CHANNEL like a message. */
  guildId: snowflakeSchema,
  channelId: snowflakeSchema,
  userId: snowflakeSchema,
  /** Unix seconds. The indicator goes off on its own after 6.5 s (`TYPING_TTL_MS` in the web). */
  timestamp: z.number().int(),
});

export const relationshipPayloadSchema = relationshipSchema;

export const relationshipRemovePayloadSchema = z.object({
  userId: snowflakeSchema,
});

/**
 * A DM or a group, with its members and its channel.
 *
 * It works the same for creation, for changes (rename, icon, who joins or leaves) and
 * for what goes in the READY: it's the same conversation told whole every time.
 *
 * `recipients` are **the others**, never oneself, so the payload is built per
 * recipient. The conversation's title and the list of people come from there.
 */
export const channelPayloadSchema = z.object({
  guildId: snowflakeSchema,
  channelId: snowflakeSchema,
  type: z.enum(['dm', 'group']),
  name: z.string().nullable(),
  iconUrl: z.string().nullable(),
  /** Who runs the group. DMs have no owner, and a group can be left without one. */
  ownerId: snowflakeSchema.nullable(),
  /**
   * The others **in join order** (`joined_at` and, on ties, id): in a group, the first
   * one is who takes over if the owner leaves (docs/02, group owner).
   */
  recipients: z.array(publicUserSchema),
  /**
   * The last message: in the `READY` and when a closed conversation comes back (docs/03,
   * closing a DM), which is what places it in the list. Other events don't carry it.
   */
  lastMessageId: snowflakeSchema.nullable().optional(),
  /**
   * Klang 0.0.28 (R2, docs/03, "Solicitudes de mensaje"): only in a DM, and only for whoever
   * **receives** this payload: since when it's in their Requests (ISO), or null, in their normal
   * list. Each person's payload is built for them anyway (`recipients`), so the other one never
   * learns it. Accepting or replying sends a `CHANNEL_UPDATE` with null, only to them. Optional to
   * read: a gateway or an API from before 0.0.28 doesn't send it (null).
   */
  requestSince: z.string().nullable().optional(),
});

/** The old name is kept: creation is a case of the same payload. */
export const channelCreatePayloadSchema = channelPayloadSchema;

/**
 * On leaving a conversation, or closing it, knowing which one it was is enough.
 *
 * `closed`: this person has closed it (a DM, docs/03, closing a DM) and **is still in it**.
 * Without it, they're no longer a member, and the gateway drops their subscription to that guild.
 */
export const channelDeletePayloadSchema = z.object({
  guildId: snowflakeSchema,
  channelId: snowflakeSchema,
  closed: z.literal(true).optional(),
});

/**
 * Calls in DMs and groups. `CALL_CREATE` when it starts and `CALL_UPDATE` when who it's
 * ringing changes: both carry the whole call. `CALL_DELETE` when the last one leaves: it
 * carries what the `call_started` message records (its `call`), to correct it on the
 * client without asking for it again.
 */
export const callPayloadSchema = callSchema;

export const callDeletePayloadSchema = z.object({
  guildId: snowflakeSchema,
  channelId: snowflakeSchema,
  messageId: snowflakeSchema,
  call: messageCallSchema,
});

/**
 * `VOICE_CHANNEL_STATUS_UPDATE`: a voice channel's status as it ended up, or `null` if it
 * no longer has one. Only what changes, and not the rebuilt server view (`GUILD_CREATE`):
 * it doesn't change who sees what, and it's set and cleared with every call. It carries
 * `channelId`, so the gateway filters it by `VIEW_CHANNEL`. In the `READY` and in every
 * `GUILD_CREATE` it goes inside the channel (`voiceStatus`).
 */
export const voiceChannelStatusUpdatePayloadSchema = z.object({
  guildId: snowflakeSchema,
  channelId: snowflakeSchema,
  status: z
    .string()
    .max(VOICE_STATUS_MAX_LENGTH * 2)
    .nullable(),
});
export type VoiceChannelStatusUpdatePayload = z.infer<typeof voiceChannelStatusUpdatePayloadSchema>;

/**
 * `CHANNEL_TICKET_UPDATE`: the ticket of a server channel as it ended up (docs/02,
 * tickets), when who handles it changes without changing who sees it (claiming it,
 * handing it to someone else). What changes who sees it (opening, closing, reopening)
 * already arrives with the rebuilt view (`GUILD_CREATE`), which carries the ticket inside
 * the channel (`ticket`). Like a voice channel's status: only what changes, without
 * rebuilding the view of the whole server. It carries `channelId`, so the gateway filters
 * it by `VIEW_CHANNEL`.
 */
export const channelTicketUpdatePayloadSchema = z.object({
  guildId: snowflakeSchema,
  channelId: snowflakeSchema,
  ticket: channelTicketSchema,
});
export type ChannelTicketUpdatePayload = z.infer<typeof channelTicketUpdatePayloadSchema>;

export type CallPayload = z.infer<typeof callPayloadSchema>;
export type CallDeletePayload = z.infer<typeof callDeletePayloadSchema>;

export type MessagePayload = z.infer<typeof messageCreatePayloadSchema>;
export type MessageDeletePayload = z.infer<typeof messageDeletePayloadSchema>;
export type MessageReactionPayload = z.infer<typeof messageReactionPayloadSchema>;
export type TypingStartPayload = z.infer<typeof typingStartPayloadSchema>;
export type ChannelPayload = z.infer<typeof channelPayloadSchema>;
export type ChannelCreatePayload = ChannelPayload;
export type ChannelDeletePayload = z.infer<typeof channelDeletePayloadSchema>;

// --- Servers ---

/**
 * A whole server as seen by whoever receives it: only the channels they see, with their
 * permissions already resolved.
 *
 * It's sent on joining or creating a server and **also every time the permissions or the
 * structure change** (channels, roles, overwrites, someone's roles). Instead of a separate
 * event for each thing, each gateway rebuilds each person's view and sends it whole: that
 * way nobody keeps seeing a channel they can no longer see nor misses one that has just
 * opened up to them. The client applies it by replacing the one it had.
 */
export const guildCreatePayloadSchema = serverSchema;

/** Name, icon or owner: what is the same for everyone. */
export const guildUpdatePayloadSchema = serverMetaSchema;

/** You left, you were kicked or the server no longer exists. For you it's the same. */
export const guildDeletePayloadSchema = z.object({ id: snowflakeSchema });

/**
 * `GUILD_MEMBER_ADD` and `GUILD_MEMBER_UPDATE`: the whole member. With
 * `communicationDisabledUntil` (October 2026): until when they're timed out, or null. When
 * it expires nothing arrives: the client compares with the clock (docs/03, timeouts).
 *
 * From Klang 0.0.28 with the per-server profile (P3): `avatarUrl`, `bannerUrl` and `bio`, null
 * where they use the global one; changing it is a `GUILD_MEMBER_UPDATE`, like the nickname.
 * `user.status` here is **not** a presence (the API doesn't know the effective one, nor who may
 * see it, R6): the client never takes a presence from these events.
 */
export const guildMemberPayloadSchema = guildMemberSchema;

export const guildMemberRemovePayloadSchema = z.object({
  guildId: snowflakeSchema,
  userId: snowflakeSchema,
});

/**
 * The answer to a `REQUEST_MEMBERS`: a page, a search, who is online or some people. Only a page
 * (`query` null, without `online` or `userIds`) moves the client's cursor; `nextCursor` is null
 * when there's nothing left, and always in the other three.
 */
export const guildMembersChunkPayloadSchema = z.object({
  guildId: snowflakeSchema,
  members: z.array(guildMemberSchema),
  nextCursor: snowflakeSchema.nullable(),
  query: z.string().nullable(),
  nonce: z.string().nullable(),
  /**
   * Klang 0.0.32: it answers `online: true`, the server's members whom its path shows online (up
   * to `ONLINE_MEMBERS_LIMIT`). Missing in the other kinds, and in everything a gateway from
   * before 0.0.32 sends.
   */
  online: z.literal(true).optional(),
  /**
   * Klang 0.0.32: it answers `userIds`, which come back as they were asked (up to 100; `members`
   * has those of them who are members). Missing in the other kinds.
   */
  userIds: z.array(snowflakeSchema).optional(),
  /** What the ones on this page are playing (only those who play and share it). */
  activities: z.array(userActivitySchema),
  /**
   * Klang 0.0.28: the custom statuses of the ones on this page who have one and whom this server's
   * path shows (R6). Like the statuses of the page, it's this guild's path for the client.
   * Optional to read: a gateway from before 0.0.28 doesn't send it.
   */
  customStatuses: z.array(userCustomStatusSchema).optional(),
});

export const guildRolePayloadSchema = roleSchema;

/**
 * A server's emojis, whole (at most 100): the same ones that go in its `GUILD_CREATE`.
 * The list is sent and not the change, like Discord: the client replaces it and there's
 * no way to end up half-way.
 */
export const guildEmojisUpdatePayloadSchema = z.object({
  guildId: snowflakeSchema,
  emojis: z.array(serverEmojiSchema),
});
export type GuildEmojisUpdatePayload = z.infer<typeof guildEmojisUpdatePayloadSchema>;

/**
 * A server's stickers, whole (at most 30): the same ones that go in its `GUILD_CREATE`.
 * As with emojis, the list is sent and not the change.
 */
export const guildStickersUpdatePayloadSchema = z.object({
  guildId: snowflakeSchema,
  stickers: z.array(serverStickerSchema),
});
export type GuildStickersUpdatePayload = z.infer<typeof guildStickersUpdatePayloadSchema>;

export type GuildCreatePayload = z.infer<typeof guildCreatePayloadSchema>;
export type GuildUpdatePayload = z.infer<typeof guildUpdatePayloadSchema>;
export type GuildDeletePayload = z.infer<typeof guildDeletePayloadSchema>;
export type GuildMemberPayload = z.infer<typeof guildMemberPayloadSchema>;
export type GuildMemberRemovePayload = z.infer<typeof guildMemberRemovePayloadSchema>;
export type GuildMembersChunkPayload = z.infer<typeof guildMembersChunkPayloadSchema>;

/**
 * Your individual plan changed (purchase, renewal, failed payment, cancellation, refund,
 * or a plan the staff gives you or takes away: the `regalo` field). It only goes to you.
 * `subscription: null` means you have neither a subscription nor a gift.
 */
export const subscriptionUpdatePayloadSchema = z.object({
  subscription: mySubscriptionSchema.nullable(),
});
export type SubscriptionUpdatePayload = z.infer<typeof subscriptionUpdatePayloadSchema>;

/**
 * A server's tier changed. It goes to the whole server: it decides the voice and screen
 * share quality of everyone inside, and the limits the interface paints.
 */
export const guildTierUpdatePayloadSchema = z.object({
  guildId: snowflakeSchema,
  tier: z.number().int().min(0).max(2),
  tierExpiresAt: z.string().nullable(),
  /** Who provides the lifetime Tier 1 (Overture Pass), or null. Optional when reading. */
  overture: serverOvertureSchema.nullable().default(null),
});
export type GuildTierUpdatePayload = z.infer<typeof guildTierUpdatePayloadSchema>;

/**
 * `STATS_DASHBOARDS_UPDATE`: in which server, and whether it's the shared ones or yours.
 * With `refreshed`, the numbers have also changed (what came before was just backfilled):
 * whoever has a dashboard open recalculates it.
 */
export const statsDashboardsUpdatePayloadSchema = z.object({
  guildId: snowflakeSchema,
  shared: z.boolean(),
  refreshed: z.boolean().optional(),
});
export type StatsDashboardsUpdatePayload = z.infer<typeof statsDashboardsUpdatePayloadSchema>;

/** `WEBHOOKS_UPDATE`: in which channel of which server the webhooks changed. Nothing more. */
export const webhooksUpdatePayloadSchema = z.object({
  guildId: snowflakeSchema,
  channelId: snowflakeSchema,
});
export type WebhooksUpdatePayload = z.infer<typeof webhooksUpdatePayloadSchema>;

/**
 * `GUILD_RAID_ALERT`: in which server, how many people joined in how many seconds and
 * until when joins stay paused (ISO).
 */
export const guildRaidAlertPayloadSchema = z.object({
  guildId: snowflakeSchema,
  joins: z.number().int().min(0),
  windowSeconds: z.number().int().min(1),
  until: z.string(),
});
export type GuildRaidAlertPayload = z.infer<typeof guildRaidAlertPayloadSchema>;

/**
 * `THREAD_CREATE` and `THREAD_UPDATE`: the whole thread (docs/03, threads), without
 * `following` (they go the same to everyone). The client that has the channel's messages loaded
 * paints the “N replies” under the message it was born from (same id) without a
 * `MESSAGE_UPDATE`.
 */
export const threadCreatePayloadSchema = threadSchema;
export const threadUpdatePayloadSchema = threadSchema;
/** `THREAD_DELETE`: the thread, and its channel. Its message (same id) loses `HAS_THREAD`. */
export { threadDeletePayloadSchema, threadMemberUpdatePayloadSchema };
export type ThreadPayload = z.infer<typeof threadCreatePayloadSchema>;

// --- Commands and interactions (Klang 0.0.26) ------------------------------------------------

/**
 * What the interaction events carry: which interaction, the client's `nonce` (`null` if it
 * sent none), the channel and the application (its name and icon come from the cached list).
 */
const interactionStateFields = {
  id: snowflakeSchema,
  nonce: z.string().max(64).nullable(),
  channelId: snowflakeSchema,
  applicationId: snowflakeSchema,
};

/** `INTERACTION_SUCCESS`: answered with a message. */
export const interactionSuccessPayloadSchema = z.object(interactionStateFields);
export type InteractionSuccessPayload = z.infer<typeof interactionSuccessPayloadSchema>;

/** `INTERACTION_DEFERRED`: answered with "thinking…"; `ephemeral`, the message will be only yours. */
export const interactionDeferredPayloadSchema = z.object({
  ...interactionStateFields,
  ephemeral: z.boolean(),
});
export type InteractionDeferredPayload = z.infer<typeof interactionDeferredPayloadSchema>;

/**
 * `INTERACTION_FAILURE`: `timeout`, no answer in 3 s (or a "thinking…" never followed by a
 * message in its 15 minutes); `failed`, the app's interactions URL answered with an error or
 * something that isn't an answer.
 */
export const interactionFailurePayloadSchema = z.object({
  ...interactionStateFields,
  reason: z.enum(['timeout', 'failed']),
});
export type InteractionFailurePayload = z.infer<typeof interactionFailurePayloadSchema>;

/** `INTERACTION_AUTOCOMPLETE_RESULT`: up to 25 suggestions (an empty list: none). */
export const interactionAutocompleteResultPayloadSchema = z.object({
  id: snowflakeSchema,
  nonce: z.string().max(64).nullable(),
  channelId: snowflakeSchema,
  choices: z.array(autocompleteChoiceSchema).max(COMMAND_LIMITS.choices),
});
export type InteractionAutocompleteResultPayload = z.infer<
  typeof interactionAutocompleteResultPayloadSchema
>;

/**
 * `INTERACTION_MODAL` (Klang 0.0.27): the modal the app opened, for the tab with that `nonce`
 * (`id` is the interaction the modal answers: the `interactionId` of its `modal_submit`). Its
 * components are `modalComponentSchema`'s (labels around a text input, a select or, since 0.0.28,
 * a file upload, a radio group, a checkbox group or a checkbox; and text displays), with internal
 * ids; the older form already turned into labels.
 */
export const interactionModalPayloadSchema = z.object({
  ...interactionStateFields,
  customId: z.string(),
  title: z.string(),
  components: z.array(modalComponentSchema),
});
export type InteractionModalPayload = z.infer<typeof interactionModalPayloadSchema>;

/**
 * `EPHEMERAL_MESSAGE_CREATE` and `_UPDATE`: a whole `Message`, with `MessageFlag.EPHEMERAL`,
 * `applicationId` and `interactionMetadata`; the first one of an interaction carries its `nonce`.
 * Its id is a snowflake like any message's, but there's no row behind it: it can't be reacted to,
 * replied to, pinned, reported or fetched.
 */
export const ephemeralMessagePayloadSchema = messageSchema;
export type EphemeralMessagePayload = z.infer<typeof ephemeralMessagePayloadSchema>;

/** `EPHEMERAL_MESSAGE_DELETE`: the app deleted it (`DELETE …/messages/@original` or a follow-up). */
export const ephemeralMessageDeletePayloadSchema = z.object({
  id: snowflakeSchema,
  channelId: snowflakeSchema,
});
export type EphemeralMessageDeletePayload = z.infer<typeof ephemeralMessageDeletePayloadSchema>;

/** `APPLICATION_COMMANDS_UPDATE`: in which server (or DM) the usable commands changed. */
export const applicationCommandsUpdatePayloadSchema = z.object({ guildId: snowflakeSchema });
export type ApplicationCommandsUpdatePayload = z.infer<
  typeof applicationCommandsUpdatePayloadSchema
>;
