/**
 * The API's internal error codes.
 *
 * They're **ours**, not the HTTP status. The API's error body is always
 * `{ code, message, details? }` and the HTTP status travels separately, in the response.
 *
 * Reserved ranges, so that adding codes doesn't force renumbering:
 *   0      generic
 *   1xxx   server failures
 *   2xxx   input validation
 *   3xxx   authentication
 *   4xxx   authorisation and permissions
 *   5xxx   resource not found
 *   6xxx   limits (rate limit and subscription plan)
 *   7xxx   gateway
 */
export const ErrorCode = {
  UNKNOWN_ERROR: 0,

  INTERNAL_ERROR: 1000,
  SERVICE_UNAVAILABLE: 1001,
  /** The payment provider (Stripe; Polar before 0.0.29) refused or failed what was asked (`details.stripe` says why). */
  BILLING_PROVIDER_ERROR: 1002,
  /** The message search went over its statement_timeout (docs/02, search). */
  SEARCH_TIMEOUT: 1003,
  /** Discord didn't answer (or took too long, or told us to wait) when asked for a template. */
  DISCORD_UNAVAILABLE: 1004,
  /**
   * The private evidence storage (`R2_EVIDENCE_BUCKET`, docs/02, the evidence of the restricted
   * cases) isn't set up here: an image in a restricted case can't be removed until it is.
   */
  EVIDENCE_STORAGE_UNAVAILABLE: 1005,

  INVALID_BODY: 2000,
  INVALID_QUERY: 2001,
  INVALID_PARAMS: 2002,
  INVALID_PAYLOAD: 2003,
  USERNAME_TAKEN: 2004,
  EMAIL_TAKEN: 2005,
  ACCOUNT_ALREADY_CLAIMED: 2006,
  CANNOT_ADD_SELF: 2007,
  GROUP_TOO_LARGE: 2008,
  /** You already have that subscription (or an individual plan): it's changed from Settings › Subscription. */
  ALREADY_SUBSCRIBED: 2009,
  /** You already have an Overture Pass: there's one per account (docs/06). */
  OVERTURE_ALREADY_OWNED: 2040,
  /**
   * That plan change can't be done now (docs/06, changing plans): it's cancelled (it's
   * resumed first), unpaid, or it's a combination that isn't offered. `details.reason`
   * says which.
   */
  SUBSCRIPTION_CHANGE_NOT_ALLOWED: 2041,
  /**
   * Deleting the account: they own servers with more people (`details.servers`). They transfer
   * them (`PUT /guilds/:id/owner`) or delete them first.
   */
  ACCOUNT_OWNS_SERVERS: 2010,
  /** Only text messages are pinned: a system notice isn't. */
  MESSAGE_NOT_PINNABLE: 2011,
  /** There's already an emoji with that name in the server (ignoring case). */
  EMOJI_NAME_TAKEN: 2012,
  /**
   * The poll is already closed (or has expired): no voting or removing the vote (docs/02,
   * polls). Away from its neighbours so as not to clash with other branches.
   */
  POLL_CLOSED: 2030,
  /** A message with a poll isn't edited, like in Discord. */
  POLL_NOT_EDITABLE: 2031,
  /** What Discord returned isn't a template we can read (or it's too big). */
  INVALID_DISCORD_TEMPLATE: 2013,
  /**
   * That custom invite is already taken by another server (docs/06), also one that keeps it
   * without Tier 2. Away from its neighbours so as not to clash with other branches.
   */
  CUSTOM_INVITE_TAKEN: 2050,
  /**
   * That custom invite can't be taken: it's a reserved word or has the shape of a generated
   * code (`details.reason`: `reserved` or `looksGenerated`, in Spanish on the wire until 0.0.22).
   */
  CUSTOM_INVITE_RESERVED: 2051,
  /**
   * A voice channel's status belongs to the ongoing call: it isn't set on an empty one
   * (docs/05, voice channel status). Away from its neighbours, like the poll ones.
   */
  VOICE_CHANNEL_EMPTY: 2052,
  /**
   * The client predates something that is now mandatory and has to reload: today, asking
   * for the voice token without `e2ee: true` (calls are end-to-end encrypted since 0.0.16,
   * docs/05). Away from its neighbours, like the poll ones.
   */
  CLIENT_OUTDATED: 2060,
  /**
   * Accounts aren't created from here now (docs/02, signup_blocks): the IP or the device
   * have a signup block because of a platform sanction. Better Auth returns it when creating
   * the account, with this name in its `code` (`SIGNUP_BLOCKED_ERROR`); the text doesn't say why.
   */
  SIGNUP_BLOCKED: 2070,
  /** There's already a global banner in that window (docs/02, `platform_banners`): one at a time. */
  BANNER_OVERLAP: 2080,
  /**
   * Deleting all of an account's messages: the count changed more than 10 % since the preview
   * (`details.count`, the one now). Look at it again before confirming.
   */
  MESSAGE_COUNT_CHANGED: 2081,
  /** A deletion of all of that account's messages is already running. */
  MESSAGES_DELETION_RUNNING: 2082,
  /**
   * An incoming webhook's request in a shape it doesn't take (Klang 0.0.23): GitHub's
   * `application/x-www-form-urlencoded` (choose `application/json` in GitHub), or a
   * `thread_name`/`thread_id`, since a webhook doesn't post in threads yet (docs/02, threads).
   */
  WEBHOOK_UNSUPPORTED_REQUEST: 2090,
  /**
   * Using a bot's command (Klang 0.0.26, `POST /api/v1/interactions`): the values don't fit the
   * command as it's stored (`details.problem`: `{ code, path }`, `CommandValueProblem`), or a
   * person, role, channel or message it names isn't one it can (not there, not visible, not of
   * the option's channel types: `details.problem.code` is `unknown_reference`).
   */
  INVALID_COMMAND_VALUES: 2110,
  /**
   * The command changed since the list it was picked from (its `version`): the web asks for the
   * list again (`GET /channels/:id/commands`) and lets them pick it again.
   */
  COMMAND_OUTDATED: 2111,
  /**
   * Pressing or choosing in a bot's component (Klang 0.0.27, `POST /api/v1/interactions` with
   * `kind: 'component'`): the values don't fit the select as it's stored (`details.problem`:
   * `{ code }`, `ComponentValueProblem`: not one of the options, too few or too many, or a person,
   * role or channel that isn't one it can name there).
   */
  INVALID_COMPONENT_VALUES: 2112,
  /**
   * Sending a modal (Klang 0.0.27, `kind: 'modal_submit'`): a field doesn't fit the modal as the
   * bot opened it (`details.problem`: `{ code, customId }`, `ModalFieldProblem`: unknown, a
   * required one missing, too short or too long, not one of the options…).
   */
  INVALID_MODAL_FIELDS: 2113,
  /**
   * An application's interactions URL (Klang 0.0.26, docs/12, 6.2) didn't pass the check, so it
   * isn't saved: `details.check` says which part (`InteractionsUrlCheck`) and, for `ping` and
   * `bad_signature`, `details.status` what it answered.
   */
  INTERACTIONS_URL_INVALID: 2120,
  /**
   * Public threads (Klang 0.0.24, docs/02): that message already has a thread (`details.threadId`
   * says which). A thread is opened once per message, as in Discord.
   */
  THREAD_ALREADY_EXISTS: 2100,
  /**
   * A thread can't be opened there: only in a server's text or voice channel, from a message
   * someone wrote (not a system notice, a tombstone or a message inside another thread).
   */
  THREAD_NOT_ALLOWED: 2101,

  UNAUTHENTICATED: 3000,
  INVALID_CREDENTIALS: 3001,
  SESSION_EXPIRED: 3002,
  EMAIL_NOT_VERIFIED: 3003,
  /** The staff panel requires 2FA to be set up. */
  TWO_FACTOR_REQUIRED: 3004,
  /** A platform sanction in force: the account can't use the app. */
  ACCOUNT_SANCTIONED: 3005,
  /** The account has a deletion pending (phase 9): it can only be viewed or cancelled. */
  ACCOUNT_PENDING_DELETION: 3006,
  /** The two-step verification code isn't valid. */
  INVALID_TWO_FACTOR_CODE: 3007,
  /**
   * The admin panel with a session that didn't pass the two-factor code (opened before
   * turning it on, or without asking for it): sign in again with the code (docs/09, 2FA).
   */
  TWO_FACTOR_SESSION_REQUIRED: 3008,
  /**
   * A staff decision limits that feature on your account until a date (docs/02, limiting
   * features): `details` `{ limit, until, decision }`. Proposed as 3008, which the 2FA one took.
   */
  FEATURE_LIMITED: 3009,

  MISSING_ACCESS: 4000,
  MISSING_PERMISSIONS: 4001,
  BLOCKED_BY_USER: 4002,
  NOT_FRIENDS: 4003,
  CHANNEL_FULL: 4004,
  NOT_IN_VOICE: 4005,
  /** Only for the platform staff. */
  NOT_STAFF: 4006,
  /** Seeing a conversation's content requires a report or an investigation. */
  NEEDS_INVESTIGATION: 4007,
  /** A registered account is needed (buying, for example): an anonymous one can't. */
  ACCOUNT_NOT_CLAIMED: 4008,
  /**
   * That person only accepts DMs from their friends and from whoever shares a server with
   * them, and you share none (docs/02, who can message you). "Friends only" is `4003`.
   */
  NO_MUTUAL_SERVER: 4009,
  /**
   * You're timed out in that server (docs/04, timeouts): `details.until` says until when.
   * What the timeout takes away is explained with this and not with a `4001`.
   */
  MEMBER_TIMED_OUT: 4010,
  /**
   * The server's AutoMod stopped the message (docs/02, AutoMod). `details.automod` says
   * which rule (`automodBlockSchema`), never which word.
   */
  AUTOMOD_BLOCKED: 4020,
  /** The Overture Pass isn't on sale now, or not to your account (in presale, only to earlier ones). */
  OVERTURE_NOT_AVAILABLE: 4030,
  /** A Plus gift code, for someone who already has Plus or Pro. */
  GIFT_CODE_NOT_ELIGIBLE: 4031,
  /**
   * A role panel can't carry that role (docs/04, role panels): it's `@everyone`, it
   * grants a dangerous permission, or it's at your height or above. `details` says which
   * (`roleId`) and why (`reason`, `UnavailableOptionReason`).
   */
  ROLE_NOT_GRANTABLE_BY_PANEL: 4040,
  /**
   * That panel button can no longer give its role (it became dangerous, was deleted, or
   * whoever answers for the panel can no longer give it): `details.reason` says why.
   */
  ROLE_PANEL_OPTION_UNAVAILABLE: 4041,
  /**
   * That ticket panel button doesn't open tickets now (its category was deleted, or whoever
   * answers for the panel is gone or lacks `MANAGE_GUILD`): `details.reason` says why
   * (`UnavailableTicketTypeReason`).
   */
  TICKET_OPTION_UNAVAILABLE: 4050,
  /**
   * The ticket can't be handed to that person (docs/04, tickets): they already handle it,
   * it's you, they're not in the server, they're not on that ticket's team or they're timed
   * out. `details.reason` says which (`TransferRefusalReason`) and `details.userId`, to whom.
   */
  TICKET_TRANSFER_NOT_ALLOWED: 4051,
  /**
   * That ticket isn't reopened: whoever opened it is no longer in the server (docs/02,
   * tickets; on leaving they're closed automatically). `details.userId`, who. If they rejoin, it reopens.
   */
  TICKET_OPENER_LEFT: 4052,
  /**
   * The server's verification level doesn't let you write yet (docs/04, verification
   * level): `details.verification` says the level, what you're missing
   * (`requirement`) and, if it's a matter of waiting, until when (`until`). It's explained with this and not with a `4001`.
   */
  VERIFICATION_REQUIRED: 4060,
  /**
   * Your account is too new to join that server (docs/02, raid protection):
   * `details.minAccountAgeSeconds`, what it requires, and `details.until`, when you can.
   */
  ACCOUNT_TOO_NEW: 4061,
  /**
   * That server has joins paused: `details.until`, until when (or `null`, until someone
   * resumes them). Invites stay valid for later.
   */
  JOINS_PAUSED: 4062,
  /**
   * The platform staff paused this server's joins (docs/02, pausing joins from the panel):
   * whoever manages it can't resume them nor pause them again while it lasts.
   */
  JOINS_PAUSED_BY_STAFF: 4063,
  /**
   * The server can't be handed to that person (docs/02, ownership transfer): it's you, they
   * aren't in the server, it's a guest account or a bot, or their account can't look after it.
   * `details.reason` says which (`OwnershipTransferRefusal`).
   */
  OWNERSHIP_TRANSFER_NOT_ALLOWED: 4070,
  /** The thread is locked (docs/02, threads): only whoever has `MANAGE_THREADS` writes in it. */
  THREAD_LOCKED: 4080,
  /**
   * Bots are in a closed beta (0.0.25, docs/02, bots and applications): only the accounts on
   * `bot_developers` see Developers, create applications and install bots.
   */
  NOT_A_BOT_DEVELOPER: 4090,
  /** The staff suspended that application: it can't be installed and its token doesn't work. */
  APPLICATION_SUSPENDED: 4091,
  /**
   * Creating an application needs the current developer terms accepted
   * (`DEVELOPER_TERMS_VERSION`, docs/legal): `details.termsVersion` says which version.
   */
  DEVELOPER_TERMS_REQUIRED: 4092,
  /**
   * Asking to join the bots beta (0.0.25, U15; docs/02, `bot_beta_requests`): this
   * account already has a request waiting for the staff. One at a time.
   */
  BOT_BETA_REQUEST_PENDING: 4093,
  /**
   * The staff rejected this account's last request less than `BOT_BETA_RETRY_DAYS` ago:
   * `details.retryAt` says from when it can ask again.
   */
  BOT_BETA_REQUEST_TOO_SOON: 4094,
  /** This account is already in the bots beta: nothing to ask for. */
  ALREADY_BOT_DEVELOPER: 4095,
  /** The staff already decided that request (approved or rejected): it can't be decided again. */
  BOT_BETA_REQUEST_DECIDED: 4096,
  /**
   * Friend requests refused by the receiver's "Who can send you friend requests" (Klang 0.0.28,
   * R1; friend-requests.ts, `FRIEND_REQUEST_ERROR_CODES`), one code per setting: nobody can
   * send them one, only friends of their friends, or only people they share a server with (where
   * they allow DMs). A block is still `4002`.
   */
  FRIEND_REQUESTS_CLOSED: 4100,
  FRIEND_REQUESTS_FRIENDS_OF_FRIENDS: 4101,
  FRIEND_REQUESTS_MUTUAL_SERVERS: 4102,
  /**
   * Asking to verify a bot (Klang 0.0.28, D.10; app-verification.ts). The owner's account or the
   * application still lacks something (`details.missing`: `email_verified`, `two_factor`,
   * `description`).
   */
  APPLICATION_VERIFICATION_NOT_ELIGIBLE: 4110,
  /** There's already a verification request waiting for the Klang team. */
  APPLICATION_VERIFICATION_PENDING: 4111,
  /** The application is already verified: nothing to ask for. */
  APPLICATION_ALREADY_VERIFIED: 4112,
  /** The staff already decided that verification request: it isn't pending any more. */
  APPLICATION_VERIFICATION_DECIDED: 4113,
  /**
   * Turning on a privileged intent the staff hasn't reviewed, for a bot in more than 100 servers
   * (Klang 0.0.30; `details.intents`, `details.max`): past them only the reviewed ones work, and
   * the owner asks for the review from the Verification tab.
   */
  APPLICATION_INTENT_REVIEW_REQUIRED: 4114,

  UNKNOWN_USER: 5000,
  UNKNOWN_GUILD: 5001,
  UNKNOWN_CHANNEL: 5002,
  UNKNOWN_MESSAGE: 5003,
  UNKNOWN_ROLE: 5004,
  UNKNOWN_INVITE: 5005,
  UNKNOWN_RELATIONSHIP: 5006,
  UNKNOWN_SANCTION: 5007,
  UNKNOWN_SUBSCRIPTION: 5008,
  UNKNOWN_ORDER: 5009,
  /** A staff-gifted plan (`plan_grants`) that doesn't exist or is no longer valid. */
  UNKNOWN_GRANT: 5010,
  /** A game of your account (`user_games`) that doesn't exist, or isn't yours. */
  UNKNOWN_GAME: 5011,
  /** A theme that doesn't exist, or that you can't see (private and neither yours nor installed). */
  UNKNOWN_THEME: 5012,
  /** A server emoji that doesn't exist, or isn't from that server. */
  UNKNOWN_EMOJI: 5013,
  /** A stats dashboard that doesn't exist, isn't from that server or is someone else's personal one. */
  UNKNOWN_DASHBOARD: 5014,
  /** The message has no poll, or isn't from that channel. */
  UNKNOWN_POLL: 5030,
  /** An AutoMod rule that doesn't exist, or isn't from that server. */
  UNKNOWN_AUTOMOD_RULE: 5020,
  /** A Discord template that doesn't exist or was deleted (Discord answers 404). */
  UNKNOWN_DISCORD_TEMPLATE: 5015,
  /** The gift code doesn't exist, was already used or was voided: it doesn't say which. */
  UNKNOWN_GIFT_CODE: 5031,
  UNKNOWN_OVERTURE_PASS: 5032,
  /** The message isn't a role panel, or isn't from that channel or that server. */
  UNKNOWN_ROLE_PANEL: 5040,
  /**
   * The message isn't a tickets panel, or isn't from that channel or that server, or the
   * ticket type isn't in the panel (`details.optionId`).
   */
  UNKNOWN_TICKET_PANEL: 5050,
  /** The channel isn't a ticket. */
  UNKNOWN_TICKET: 5051,
  /** An open session that doesn't exist, is already closed or isn't yours: it doesn't say which. */
  UNKNOWN_SESSION: 5016,
  /** A global banner that doesn't exist or is already cancelled. */
  UNKNOWN_BANNER: 5060,
  /** A report that doesn't exist (the panel). */
  UNKNOWN_REPORT: 5061,
  /**
   * An incoming webhook that doesn't exist, or a token that isn't its own: the execute routes
   * don't tell which (docs/02, incoming webhooks).
   */
  UNKNOWN_WEBHOOK: 5070,
  /** An application that doesn't exist, was deleted or isn't yours (0.0.25): it doesn't say which. */
  UNKNOWN_APPLICATION: 5080,
  /** A request to join the bots beta that doesn't exist (the panel). */
  UNKNOWN_BOT_BETA_REQUEST: 5081,
  /**
   * A bot's command that doesn't exist or can't be used here (Klang 0.0.26): its bot isn't in
   * the server, is suspended or doesn't see the channel, or the command isn't for this kind of
   * place. It doesn't say which.
   */
  UNKNOWN_COMMAND: 5082,
  /**
   * A bot's component that can't be used (Klang 0.0.27): its message is gone or isn't there, it
   * isn't that bot's, the component isn't in it or is disabled, the bot is gone or suspended, or
   * the ephemeral message isn't yours. It doesn't say which.
   */
  UNKNOWN_COMPONENT: 5083,
  /**
   * A modal that isn't open (Klang 0.0.27): the bot never opened it for you, it was already sent
   * (a modal is sent once), or its 15 minutes are over.
   */
  UNKNOWN_MODAL: 5084,

  RATE_LIMITED: 6000,
  PLAN_LIMIT_REACHED: 6001,
  /** You already have `USER_GAMES_LIMIT` games added. */
  GAME_LIMIT_REACHED: 6004,
  /** The channel already has the 50 pinned of the cap (docs/02, pins). */
  PINS_LIMIT_REACHED: 6003,
  /** You already have the 500 saved GIFs that fit (`MAX_FAVORITE_GIFS`). */
  GIF_FAVORITES_FULL: 6002,
  /** You already have the own themes your plan allows (`maxCustomThemes`). */
  THEME_LIMIT_REACHED: 6005,
  /** You already have the `MAX_INSTALLED_THEMES` themes from others installed. */
  THEMES_INSTALLED_FULL: 6006,
  /** The server already has the emojis its tier allows (`maxEmojis`: 25, 50 or 100). */
  EMOJI_LIMIT_REACHED: 6007,
  /** There are already the stats dashboards that fit (shared or yours, docs/02). */
  DASHBOARD_LIMIT_REACHED: 6008,
  /**
   * The channel has slowmode and it isn't your turn yet (docs/02, slowmode):
   * `details.retryAfterSeconds` says how long is left.
   */
  SLOWMODE_ACTIVE: 6009,
  /** The server already has the `AUTOMOD_MAX_RULES` AutoMod rules. */
  AUTOMOD_RULE_LIMIT_REACHED: 6020,
  /** No free Overture Pass seats left (sold or held by payments in progress). */
  OVERTURE_SOLD_OUT: 6030,
  /** The lifetime Tier 1 was changed less than 30 days ago (`details.hasta`). */
  OVERTURE_SERVER_COOLDOWN: 6031,
  /** That server already has a tier another way: the pass's Tier 1 adds nothing (`details.tier`). */
  OVERTURE_SERVER_HAS_TIER: 6032,
  /** The server already has the `MAX_ROLE_PANELS` role panels. */
  ROLE_PANEL_LIMIT_REACHED: 6040,
  /** The server already has `MAX_OPEN_TICKETS_PER_SERVER` open tickets (`details.max`). */
  TICKET_LIMIT_REACHED: 6050,
  /** You already have the open tickets of that type the panel allows (`details.max`). */
  TICKET_USER_LIMIT_REACHED: 6051,
  /** You already have `PINNED_CONVERSATIONS_LIMIT` pinned conversations (`details.max`). */
  CONVERSATION_PINS_LIMIT_REACHED: 6060,
  /**
   * Your screen share was revoked for sharing above your plan's quality, and you can't share
   * again yet (docs/05, enforced screen share quality):
   * `details.until` says until when.
   */
  SCREEN_SHARE_SUSPENDED: 6070,
  /** That person isn't sharing their screen in that channel (a viewer's report). */
  SCREEN_SHARE_NOT_ACTIVE: 6071,
  /**
   * That person doesn't have their camera published in that call (a viewer's report about a
   * camera, docs/05, enforced camera quality). Also in a server
   * voice channel, where there are no cameras (docs/00).
   */
  CAMERA_NOT_ACTIVE: 6072,
  /** You already have the 500 saved messages that fit (`MAX_SAVED_MESSAGES`). */
  SAVED_MESSAGES_FULL: 6080,
  /**
   * The server sticker ones (docs/02, server stickers), together in 6090-6099 even
   * though not all are about limits, so as not to clash with other branches. The server
   * already has the stickers its tier allows (`maxStickers`: 5, 15 or 30; `details.maximo`).
   */
  STICKER_LIMIT_REACHED: 6090,
  /**
   * A sticker that doesn't exist, that isn't from that server or (when sending it) that's
   * from a server the writer isn't in.
   */
  UNKNOWN_STICKER: 6091,
  /** There's already a sticker with that name in the server (ignoring case). */
  STICKER_NAME_TAKEN: 6092,
  /** The image goes over 320 × 320 (`details.width`, `details.height`, `details.max`). */
  STICKER_TOO_BIG: 6093,
  /** A message already has `MAX_REACTION_EMOJIS` different reactions. */
  REACTION_LIMIT_REACHED: 6100,
  /**
   * The channel already has `MAX_WEBHOOKS_PER_CHANNEL` webhooks (15) or the server
   * `MAX_WEBHOOKS_PER_GUILD` (50); `details.scope` says which (`channel` or `guild`) and
   * `details.max` how many.
   */
  WEBHOOK_LIMIT_REACHED: 6110,
  /**
   * The server already has `MAX_ACTIVE_THREADS_PER_GUILD` active threads (1000, as Discord):
   * one comes back to the list as soon as another goes 7 days without messages.
   */
  THREAD_LIMIT_REACHED: 6120,
  /**
   * The bots' product caps (0.0.25, docs/02, bots and applications), the same on every plan.
   * docs/12 proposed 6090-6092, which the stickers already had. You already have the
   * applications the beta allows (10, `details.max`).
   */
  APPLICATION_LIMIT_REACHED: 6130,
  /** The server already has the bots it can have (25, `details.max`). */
  GUILD_BOT_LIMIT_REACHED: 6131,
  /** The bot is already in as many servers as it can be (its `guild_limit`: 100 unverified). */
  BOT_GUILD_LIMIT_REACHED: 6132,
  /**
   * The bot isn't verified and is already in its 100 servers (Klang 0.0.28, D.10): it needs the
   * staff's verification to go into another (`details.max`). A verified one at its limit is
   * still `6132`.
   */
  BOT_VERIFICATION_REQUIRED: 6133,

  INVALID_SESSION: 7000,
  UNKNOWN_OPCODE: 7001,
  HEARTBEAT_TIMEOUT: 7002,
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/**
 * Default message of each code, in English: the API doesn't know who'll read it, and the
 * client shows its own, translated by the `code` (docs/01, languages). It never includes
 * internal data or stack traces. The staff panel, which is in Spanish, carries its own copy.
 */
export const ERROR_MESSAGES: Record<ErrorCode, string> = {
  [ErrorCode.UNKNOWN_ERROR]: 'An unknown error occurred.',

  [ErrorCode.INTERNAL_ERROR]: 'Internal server error.',
  [ErrorCode.SERVICE_UNAVAILABLE]: 'The service is temporarily unavailable.',
  [ErrorCode.BILLING_PROVIDER_ERROR]: 'The payment service couldn’t do it. See the details.',
  [ErrorCode.SEARCH_TIMEOUT]:
    'The search took too long. Narrow it down with a filter or some dates and try again.',
  [ErrorCode.DISCORD_UNAVAILABLE]: 'Discord didn’t answer. Try again in a moment.',
  [ErrorCode.EVIDENCE_STORAGE_UNAVAILABLE]:
    'The private evidence storage isn’t set up: this image can’t be removed in a restricted case yet.',

  [ErrorCode.INVALID_BODY]: 'The request body isn’t valid.',
  [ErrorCode.INVALID_QUERY]: 'The query parameters aren’t valid.',
  [ErrorCode.INVALID_PARAMS]: 'The route parameters aren’t valid.',
  [ErrorCode.INVALID_PAYLOAD]: 'The payload received isn’t valid.',
  [ErrorCode.USERNAME_TAKEN]: 'That username is taken. Try another one.',
  [ErrorCode.EMAIL_TAKEN]: 'There’s already an account with that email. Sign in.',
  [ErrorCode.ACCOUNT_ALREADY_CLAIMED]: 'This account is already registered.',
  [ErrorCode.CANNOT_ADD_SELF]: 'You can’t add yourself.',
  [ErrorCode.GROUP_TOO_LARGE]: 'A group can’t have more than ten people.',
  [ErrorCode.ALREADY_SUBSCRIBED]: 'You already have this subscription. Change it from Settings.',
  [ErrorCode.OVERTURE_ALREADY_OWNED]: 'You already have an Overture Pass.',
  [ErrorCode.SUBSCRIPTION_CHANGE_NOT_ALLOWED]:
    'That change can’t be made to this subscription now.',
  [ErrorCode.ACCOUNT_OWNS_SERVERS]:
    'You own servers with other people in them. Transfer or delete them before deleting your account.',
  [ErrorCode.MESSAGE_NOT_PINNABLE]: 'Only messages can be pinned, not conversation notices.',
  [ErrorCode.EMOJI_NAME_TAKEN]: 'There’s already an emoji with that name on this server.',
  [ErrorCode.POLL_CLOSED]: 'This poll has ended. Votes can’t change any more.',
  [ErrorCode.POLL_NOT_EDITABLE]: 'A poll can’t be edited.',
  [ErrorCode.INVALID_DISCORD_TEMPLATE]: 'That Discord template can’t be read.',
  [ErrorCode.CUSTOM_INVITE_TAKEN]: 'Another server already has that link. Try another one.',
  [ErrorCode.CUSTOM_INVITE_RESERVED]: 'That link is reserved. Try another one.',
  [ErrorCode.VOICE_CHANNEL_EMPTY]:
    'There’s nobody in that voice channel: a status is for the call going on.',
  [ErrorCode.CLIENT_OUTDATED]: 'There’s a new version of Klang. Reload to continue.',
  // Without an address: who to write to is each instance's (`CONTACT_EMAIL`), and the API adds it
  // (signup-blocks.ts).
  [ErrorCode.SIGNUP_BLOCKED]: 'You can’t create an account from here right now.',
  [ErrorCode.BANNER_OVERLAP]: 'There’s already a banner at that time. Cancel it first.',
  [ErrorCode.MESSAGE_COUNT_CHANGED]: 'The number of messages has changed. Check it again.',
  [ErrorCode.MESSAGES_DELETION_RUNNING]: 'Their messages are already being deleted.',
  [ErrorCode.WEBHOOK_UNSUPPORTED_REQUEST]: 'Klang webhooks can’t take that request.',
  [ErrorCode.INVALID_COMMAND_VALUES]: 'Some of the command’s options aren’t valid.',
  [ErrorCode.COMMAND_OUTDATED]: 'This command has changed. Choose it again.',
  [ErrorCode.INVALID_COMPONENT_VALUES]: 'That choice isn’t one of the options.',
  [ErrorCode.INVALID_MODAL_FIELDS]: 'Some of the form’s fields aren’t valid.',
  [ErrorCode.INTERACTIONS_URL_INVALID]: 'That interactions endpoint URL didn’t pass the check.',
  [ErrorCode.THREAD_ALREADY_EXISTS]: 'That message already has a thread.',
  [ErrorCode.THREAD_NOT_ALLOWED]: 'A thread can’t be opened there.',

  [ErrorCode.UNAUTHENTICATED]: 'You need to sign in.',
  [ErrorCode.INVALID_CREDENTIALS]: 'Incorrect credentials.',
  [ErrorCode.SESSION_EXPIRED]: 'The session has expired.',
  [ErrorCode.EMAIL_NOT_VERIFIED]: 'You need to verify your email address.',
  [ErrorCode.TWO_FACTOR_REQUIRED]: 'Turn on two-step verification to enter the panel.',
  [ErrorCode.FEATURE_LIMITED]: 'A decision of the Klang team limits this on your account for now.',
  [ErrorCode.ACCOUNT_SANCTIONED]: 'Your account has a sanction in force.',
  [ErrorCode.ACCOUNT_PENDING_DELETION]: 'Your account is scheduled for deletion.',
  [ErrorCode.TWO_FACTOR_SESSION_REQUIRED]:
    'Sign in again with your two-step verification code to enter the panel.',
  [ErrorCode.INVALID_TWO_FACTOR_CODE]:
    'That code isn’t valid. Check the current one in your authenticator app.',

  [ErrorCode.MISSING_ACCESS]: 'You don’t have access to this resource.',
  [ErrorCode.MISSING_PERMISSIONS]: 'You don’t have enough permissions.',
  [ErrorCode.BLOCKED_BY_USER]: 'You can’t message this person.',
  [ErrorCode.NOT_FRIENDS]: 'You need to be friends to message each other directly.',
  [ErrorCode.NO_MUTUAL_SERVER]:
    'This person only accepts direct messages from friends and people they share a server with.',
  [ErrorCode.MEMBER_TIMED_OUT]:
    'You’re timed out on this server. You can read, but not do this yet.',
  [ErrorCode.CHANNEL_FULL]: 'The voice channel is full.',
  [ErrorCode.NOT_IN_VOICE]: 'You’re not in that voice channel.',
  [ErrorCode.NOT_STAFF]: 'This is only for the platform team.',
  [ErrorCode.ACCOUNT_NOT_CLAIMED]: 'You need to sign up to do this.',
  [ErrorCode.AUTOMOD_BLOCKED]: 'This server’s AutoMod blocked the message.',
  [ErrorCode.OVERTURE_NOT_AVAILABLE]:
    'The Overture Pass isn’t available for your account right now.',
  [ErrorCode.GIFT_CODE_NOT_ELIGIBLE]: 'This code is for accounts that don’t have Plus or Pro.',
  [ErrorCode.ROLE_NOT_GRANTABLE_BY_PANEL]: 'A role panel can’t give that role.',
  [ErrorCode.ROLE_PANEL_OPTION_UNAVAILABLE]: 'This panel can no longer give this role.',
  [ErrorCode.TICKET_OPTION_UNAVAILABLE]: 'This button can’t open tickets right now.',
  [ErrorCode.TICKET_TRANSFER_NOT_ALLOWED]: 'This ticket can’t be handed over to that person.',
  [ErrorCode.TICKET_OPENER_LEFT]:
    'This ticket can’t be reopened: the person who opened it is no longer in the server.',
  [ErrorCode.VERIFICATION_REQUIRED]:
    'This server’s verification level doesn’t let you do this yet.',
  [ErrorCode.ACCOUNT_TOO_NEW]: 'Your account is too new to join this server.',
  [ErrorCode.JOINS_PAUSED]: 'This server has paused new joins.',
  [ErrorCode.JOINS_PAUSED_BY_STAFF]:
    'The Klang team paused joins on this server: only the team can resume them.',
  [ErrorCode.OWNERSHIP_TRANSFER_NOT_ALLOWED]: 'The server can’t be handed to that person.',
  [ErrorCode.THREAD_LOCKED]: 'This thread is locked. Only moderators can write in it.',
  [ErrorCode.NOT_A_BOT_DEVELOPER]: 'Bots are in a closed beta, and this account isn’t on the list.',
  [ErrorCode.APPLICATION_SUSPENDED]: 'The Klang team has suspended this application.',
  [ErrorCode.DEVELOPER_TERMS_REQUIRED]:
    'Accept the developer terms before creating an application.',
  [ErrorCode.BOT_BETA_REQUEST_PENDING]: 'You already have a request waiting for the Klang team.',
  [ErrorCode.BOT_BETA_REQUEST_TOO_SOON]:
    'Your last request was turned down recently. You can ask again 30 days after it.',
  [ErrorCode.ALREADY_BOT_DEVELOPER]: 'This account is already in the bots beta.',
  [ErrorCode.BOT_BETA_REQUEST_DECIDED]: 'That request has already been decided.',
  [ErrorCode.FRIEND_REQUESTS_CLOSED]: 'This person isn’t accepting friend requests.',
  [ErrorCode.FRIEND_REQUESTS_FRIENDS_OF_FRIENDS]:
    'This person only accepts friend requests from friends of their friends.',
  [ErrorCode.FRIEND_REQUESTS_MUTUAL_SERVERS]:
    'This person only accepts friend requests from people they share a server with.',
  [ErrorCode.APPLICATION_VERIFICATION_NOT_ELIGIBLE]:
    'To ask for verification you need a confirmed email, two-factor authentication and a description for the application.',
  [ErrorCode.APPLICATION_VERIFICATION_PENDING]:
    'This application already has a verification request waiting for the Klang team.',
  [ErrorCode.APPLICATION_ALREADY_VERIFIED]: 'This application is already verified.',
  [ErrorCode.APPLICATION_VERIFICATION_DECIDED]:
    'That verification request has already been decided.',
  [ErrorCode.APPLICATION_INTENT_REVIEW_REQUIRED]:
    'This bot is in more than 100 servers: this privileged intent needs the Klang team’s review first.',
  [ErrorCode.NEEDS_INVESTIGATION]:
    'Reading this conversation requires a report or an investigation opened with a reason.',

  [ErrorCode.UNKNOWN_USER]: 'Unknown user.',
  [ErrorCode.UNKNOWN_GUILD]: 'Unknown server.',
  [ErrorCode.UNKNOWN_CHANNEL]: 'Unknown channel.',
  [ErrorCode.UNKNOWN_MESSAGE]: 'Unknown message.',
  [ErrorCode.UNKNOWN_ROLE]: 'Unknown role.',
  [ErrorCode.UNKNOWN_INVITE]: 'Unknown or expired invite.',
  [ErrorCode.UNKNOWN_RELATIONSHIP]: 'There’s no relationship with that person.',
  [ErrorCode.UNKNOWN_SANCTION]: 'There’s no pending notice with that ID.',
  [ErrorCode.UNKNOWN_SUBSCRIPTION]: 'That subscription doesn’t exist.',
  [ErrorCode.UNKNOWN_ORDER]: 'That payment doesn’t exist.',
  [ErrorCode.UNKNOWN_GRANT]: 'That gifted plan doesn’t exist or is no longer in force.',
  [ErrorCode.UNKNOWN_GAME]: 'That game isn’t on your list.',
  [ErrorCode.UNKNOWN_THEME]: 'That theme doesn’t exist or isn’t shared anymore.',
  [ErrorCode.UNKNOWN_EMOJI]: 'That emoji doesn’t exist.',
  [ErrorCode.UNKNOWN_DASHBOARD]: 'That dashboard doesn’t exist.',
  [ErrorCode.UNKNOWN_POLL]: 'That poll doesn’t exist.',
  [ErrorCode.UNKNOWN_AUTOMOD_RULE]: 'That AutoMod rule doesn’t exist.',
  [ErrorCode.UNKNOWN_DISCORD_TEMPLATE]: 'That Discord template doesn’t exist or has been deleted.',
  [ErrorCode.UNKNOWN_GIFT_CODE]: 'That code doesn’t exist or has already been used.',
  [ErrorCode.UNKNOWN_OVERTURE_PASS]: 'That Overture Pass doesn’t exist.',
  [ErrorCode.UNKNOWN_ROLE_PANEL]: 'That role panel doesn’t exist.',
  [ErrorCode.UNKNOWN_TICKET_PANEL]: 'That ticket panel doesn’t exist.',
  [ErrorCode.UNKNOWN_TICKET]: 'That channel isn’t a ticket.',
  [ErrorCode.UNKNOWN_SESSION]: 'That session doesn’t exist or is already closed.',
  [ErrorCode.UNKNOWN_BANNER]: 'That banner doesn’t exist or is already cancelled.',
  [ErrorCode.UNKNOWN_REPORT]: 'That report doesn’t exist.',
  [ErrorCode.UNKNOWN_WEBHOOK]: 'Unknown Webhook',
  [ErrorCode.UNKNOWN_APPLICATION]: 'Unknown application.',
  [ErrorCode.UNKNOWN_BOT_BETA_REQUEST]: 'That request doesn’t exist.',
  [ErrorCode.UNKNOWN_COMMAND]: 'That command isn’t available here.',
  [ErrorCode.UNKNOWN_COMPONENT]: 'That button or menu isn’t available any more.',
  [ErrorCode.UNKNOWN_MODAL]: 'That form isn’t open any more.',

  [ErrorCode.RATE_LIMITED]: 'You’re sending requests too quickly.',
  [ErrorCode.PLAN_LIMIT_REACHED]: 'You’ve reached your plan’s limit.',
  [ErrorCode.GAME_LIMIT_REACHED]:
    'You already have a hundred games added. Remove one to add another.',
  [ErrorCode.PINS_LIMIT_REACHED]:
    'There are already 50 pinned messages here, which is the maximum. Unpin one to pin this.',
  [ErrorCode.GIF_FAVORITES_FULL]: 'You already have 500 saved GIFs. Remove one to save this.',
  [ErrorCode.THEME_LIMIT_REACHED]:
    'You already have as many themes as your plan allows. Delete one to create another.',
  [ErrorCode.THEMES_INSTALLED_FULL]:
    'You already have 100 themes installed. Remove one to install this.',
  [ErrorCode.EMOJI_LIMIT_REACHED]:
    'This server already has all the emojis its tier allows. Delete one or upgrade the server.',
  [ErrorCode.DASHBOARD_LIMIT_REACHED]:
    'There’s no room for more dashboards here. Delete one to create another.',
  [ErrorCode.AUTOMOD_RULE_LIMIT_REACHED]:
    'This server already has 10 AutoMod rules. Delete one to create another.',
  [ErrorCode.OVERTURE_SOLD_OUT]:
    'There are no Overture passes left right now. Some may free up if a payment isn’t finished.',
  [ErrorCode.OVERTURE_SERVER_COOLDOWN]: 'You can move your Tier 1 once every 30 days.',
  [ErrorCode.OVERTURE_SERVER_HAS_TIER]:
    'That server already has a tier, so your Tier 1 wouldn’t add anything there. Choose another one.',

  [ErrorCode.ROLE_PANEL_LIMIT_REACHED]:
    'This server already has 25 role panels. Delete one to create another.',
  [ErrorCode.TICKET_LIMIT_REACHED]:
    'This server already has 50 open tickets. Try again when some have been closed.',
  [ErrorCode.TICKET_USER_LIMIT_REACHED]:
    'You already have as many open tickets of this kind as this server allows.',
  [ErrorCode.CONVERSATION_PINS_LIMIT_REACHED]:
    'You already have ten pinned conversations. Unpin one to pin this one.',
  [ErrorCode.SCREEN_SHARE_SUSPENDED]:
    'Your screen share was stopped for going above the quality your plan allows. You can share again in a few minutes.',
  [ErrorCode.SCREEN_SHARE_NOT_ACTIVE]: 'That person isn’t sharing their screen in this channel.',
  [ErrorCode.CAMERA_NOT_ACTIVE]: 'That person doesn’t have their camera on in this call.',
  [ErrorCode.SAVED_MESSAGES_FULL]: 'You already have 500 saved messages. Remove one to save this.',
  [ErrorCode.STICKER_LIMIT_REACHED]:
    'This server already has all the stickers its tier allows. Delete one or upgrade the server.',
  [ErrorCode.UNKNOWN_STICKER]: 'That sticker doesn’t exist, or it’s from a server you’re not in.',
  [ErrorCode.STICKER_NAME_TAKEN]: 'There’s already a sticker with that name on this server.',
  [ErrorCode.STICKER_TOO_BIG]: 'A sticker can be 320 × 320 pixels at most.',
  [ErrorCode.REACTION_LIMIT_REACHED]:
    'This message already has 20 different reactions. React with one that’s already there.',
  [ErrorCode.WEBHOOK_LIMIT_REACHED]:
    'There are already as many webhooks as allowed here: 15 per channel and 50 per server.',
  [ErrorCode.THREAD_LIMIT_REACHED]:
    'This server already has 1000 active threads. Try again when some have gone quiet.',
  [ErrorCode.APPLICATION_LIMIT_REACHED]:
    'You already have 10 applications, the most allowed during the beta. Delete one to create another.',
  [ErrorCode.GUILD_BOT_LIMIT_REACHED]:
    'This server already has 25 bots. Remove one to add another.',
  [ErrorCode.BOT_GUILD_LIMIT_REACHED]: 'This bot is already in as many servers as it can be.',
  [ErrorCode.BOT_VERIFICATION_REQUIRED]:
    'This bot is already in 100 servers. It needs to be verified to join more.',
  [ErrorCode.SLOWMODE_ACTIVE]:
    'Slowmode is on in this channel. Wait a moment before sending again.',

  [ErrorCode.INVALID_SESSION]: 'Gateway session can’t be resumed.',
  [ErrorCode.UNKNOWN_OPCODE]: 'Unknown opcode.',
  [ErrorCode.HEARTBEAT_TIMEOUT]: 'The heartbeat didn’t arrive in time.',
};

/** Shape of the error body the API returns. */
export interface ApiErrorBody {
  code: ErrorCode;
  message: string;
  details?: unknown;
}
