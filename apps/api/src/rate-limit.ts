/**
 * Token bucket rate limit in Valkey (docs/01-arquitectura.md).
 *
 * The computation goes in a Lua script because it must be atomic: reading, refilling and
 * consuming in three separate trips leaves a window through which requests slip in when
 * they arrive at the same time, which is exactly when it matters.
 *
 * The bucket refills continuously, not in fixed windows. With fixed windows, whoever
 * asks right before and right after the cutoff gets twice the limit.
 */
import { ErrorCode, TOKEN_BUCKET_SCRIPT, type Bucket } from '@klang/shared';
import type { FastifyReply } from 'fastify';

import { env } from './env.js';
import { ApiError } from './errors.js';
import { valkey } from './valkey.js';

export type { Bucket };

/**
 * The limits come from the table in docs/01-arquitectura.md.
 *
 * `anonymous` isn't in that table and I propose it separately: entering without signing
 * up isn't a password attempt, so putting it in the login bucket would punish whole
 * offices behind the same NAT. It still has a cap because each anonymous signup writes
 * a row.
 *
 * Its capacity comes from the env: in production it's 10, and in development and CI it's
 * raised, because the test suite creates throwaway accounts and with the production limit
 * it runs out of quota halfway through.
 */
export const BUCKETS = {
  /**
   * Signing in, per IP **and account** (its normalised email or username) since 0.0.26: behind a
   * mobile carrier's CGNAT hundreds of people share one IPv4, and by IP alone someone else's
   * failures left everybody there without a try (docs/09, the login bucket and CGNAT). A sign-in
   * without an account in its body, by the bare IP, as before.
   */
  login: { name: 'login', capacity: 5, windowSeconds: 15 * 60 },
  /**
   * Signing in with a password, per IP whatever the account (0.0.26): the cap on trying one
   * password against many accounts from one IP, which the per-account buckets don't see. Higher
   * than `login` because it's shared by everybody behind that IP, successes included.
   */
  loginIp: { name: 'login-ip', capacity: 30, windowSeconds: 15 * 60 },
  /**
   * Creating an account with an email, per IP (0.0.26): its own bucket, so failed sign-ins don't
   * spend it. The same capacity the shared `login` gave it before.
   */
  signup: { name: 'signup', capacity: 5, windowSeconds: 15 * 60 },
  /**
   * Signing in with a password, per account (its normalised email or username), on top of the
   * per-IP one: with many IPs, the per-IP bucket alone let anyone try a password against one
   * account as fast as they had addresses (docs/09, the 0.0.22 review). A hundred an hour: it
   * caps guessing at about 2,400 a day per account, and since an empty bucket also stops the
   * owner (the 429 comes before the password is checked), it's high on purpose: keeping it
   * empty takes over a hundred attempts an hour, from at least five IPs (or /64s) with their
   * own 5 in 15 minutes, for as long as the lockout lasts. With 10 it took two. Signing in
   * right empties it (server.ts), so only failures add up.
   */
  loginAccount: { name: 'login-account', capacity: 100, windowSeconds: 60 * 60 },
  anonymous: {
    name: 'anonymous',
    capacity: env.ANONYMOUS_SIGNUPS_PER_HOUR,
    windowSeconds: 60 * 60,
  },
  global: { name: 'global', capacity: 50, windowSeconds: 10 },
  upload: { name: 'upload', capacity: 10, windowSeconds: 60 },
  /** Per channel and user, not global: talking in two places at once is normal. */
  message: { name: 'message', capacity: 5, windowSeconds: 5 },
  /** Editing or deleting a message (docs/01). */
  messageEdit: { name: 'message-edit', capacity: 10, windowSeconds: 10 },
  /**
   * Deleting up to 100 messages at once (a bot's bulk delete, 0.0.25): per actor. A purge
   * command does one or two; this stops a loop from emptying a channel by the thousand.
   */
  bulkDelete: { name: 'bulk-delete', capacity: 5, windowSeconds: 10 },
  reaction: { name: 'reaction', capacity: 10, windowSeconds: 10 },
  /**
   * Removing someone else's reaction (`DELETE …/reactions/:emoji/:userId`), by a
   * moderator: like reacting, one row and one event to the whole channel.
   */
  reactionRemoveOther: { name: 'reaction-remove-other', capacity: 10, windowSeconds: 10 },
  /**
   * Removing all of one emoji or all of a message's, by a moderator: a `DELETE` that can
   * take thousands of rows. Plenty to clean up a burst by hand; short for a loop sweeping
   * a channel.
   */
  reactionRemoveBulk: { name: 'reaction-remove-bulk', capacity: 10, windowSeconds: 60 },
  /**
   * Seeing who reacted with an emoji, per user. A chip's tooltip asks for it on hover
   * (once: events keep it up to date afterwards) and so does the dialog when scrolling, so
   * it's generous for going through a channel's chips and short for sweeping a server.
   */
  reactionUsers: { name: 'reaction-users', capacity: 60, windowSeconds: 60 },
  /**
   * Voting, changing or removing a vote in a poll (docs/02, polls), per user: like
   * a reaction, each vote is an event to the whole channel.
   */
  pollVote: { name: 'poll-vote', capacity: 10, windowSeconds: 10 },
  /** Seeing who voted for an answer, per user: each page is a query. */
  pollVoters: { name: 'poll-voters', capacity: 30, windowSeconds: 60 },
  /**
   * "Is typing", per channel and user. The client repeats it every 5 s while typing; this
   * allows twice that and cuts off whoever uses it to flood a server with events (each
   * notice reaches all its members).
   */
  typing: { name: 'typing', capacity: 5, windowSeconds: 10 },
  /** Creating a server: 5 a day per user (anonymous users can't, the route says so). */
  createGuild: { name: 'guild-create', capacity: 5, windowSeconds: 24 * 60 * 60 },
  /** Creating a channel: 20 every 10 min **per server**, whoever creates it. */
  createChannel: { name: 'channel-create', capacity: 20, windowSeconds: 10 * 60 },
  /** Creating an invite: 10 every 10 min **per server**. */
  createInvite: { name: 'invite-create', capacity: 10, windowSeconds: 10 * 60 },
  /**
   * Seeing where an invite leads, per user. Every invite card in a channel asks for it
   * (grouped by code on the client): generous for reading, short for guessing codes.
   */
  invitePreview: { name: 'invite-preview', capacity: 60, windowSeconds: 60 },
  /**
   * The same without a session, per IP: an invite's page for someone without an account
   * yet, and the web's Worker that sets its preview in WhatsApp, Discord or X (docs/01).
   * The Worker keeps it for a few minutes in Cloudflare's cache, so a link pasted a
   * thousand times is one request; and if it runs out, the page goes out without its
   * preview, nothing more.
   */
  invitePreviewPublic: { name: 'invite-preview-public', capacity: 30, windowSeconds: 60 },
  /**
   * Sending an invite to a friend from the invite dialog: 20 every 10 minutes. Plenty to
   * invite your group, not to hand it out to your whole friend list.
   */
  inviteSend: { name: 'invite-send', capacity: 20, windowSeconds: 10 * 60 },
  /**
   * Setting or changing a server's custom invite (Tier 2), per user: 10 every 10 minutes.
   * Plenty to find a free one; each attempt tells whether a name is taken, and it mustn't
   * be usable to go through them all.
   */
  customInvite: { name: 'custom-invite', capacity: 10, windowSeconds: 10 * 60 },
  /**
   * Pausing or resuming a server's joins (docs/02, raid protection), per user:
   * 20 every 10 minutes. More than enough in a raid (pause, look, resume, pause again);
   * short for a loop flooding the server with `GUILD_UPDATE`.
   */
  pauseJoins: { name: 'pause-joins', capacity: 20, windowSeconds: 10 * 60 },
  /**
   * Opening a **new** DM, per user: 10 every 10 minutes. Going back to an existing one
   * costs nothing. Since anyone can message you (docs/02, who can message you), it's
   * what stops opening conversations with strangers en masse.
   */
  dmCreate: { name: 'dm-create', capacity: 10, windowSeconds: 10 * 60 },
  /**
   * Closing a DM or leaving a group with `DELETE /channels/:id`, per user: 30 a minute.
   * Generous for cleaning up the list in one go; each one is an event to all your sessions
   * (and, when leaving a group, to the whole group).
   */
  closeConversation: { name: 'close-conversation', capacity: 30, windowSeconds: 60 },
  /** Friend requests: 20 an hour. */
  friendRequest: { name: 'friend-request', capacity: 20, windowSeconds: 60 * 60 },
  /**
   * The two-factor verification code, per IP. It's six digits: without a cap, all of them
   * get tried in a while. Separate from the password one so getting the code wrong doesn't
   * spend the sign-in attempts (and the other way round).
   */
  twoFactor: { name: 'two-factor', capacity: 10, windowSeconds: 15 * 60 },
  /**
   * The account's sensitive bits that Better Auth handles, per IP: turning 2FA on or off,
   * changing the password or the email, asking for recovery and resending verification.
   * What sends emails, because each one costs us and can be used to harass; and what asks
   * for the password, because each attempt is a guess against it.
   */
  account: { name: 'account', capacity: 10, windowSeconds: 15 * 60 },
  /**
   * Seeing and closing your open sessions (Settings › Security), per user. They only touch
   * your own stuff and don't ask for a password: generous for opening the section and
   * closing several in a row, short for a loop flooding the gateway with closes.
   */
  sessions: { name: 'sessions', capacity: 30, windowSeconds: 60 },
  /**
   * Reporting that one's own app is modified (docs/02, modified clients), per user:
   * the web sends it once per page load, so 10 an hour is plenty for reloading often and
   * cuts off whoever uses it to write in a loop.
   */
  modifiedClient: { name: 'modified-client', capacity: 10, windowSeconds: 60 * 60 },
  /** Joining voice: generous for whoever hops from channel to channel, short for a loop. */
  voice: { name: 'voice', capacity: 20, windowSeconds: 60 },
  /**
   * A viewer's reports on the quality of a screen share or, since 0.0.18, of a camera
   * (docs/05, enforced screen share quality), per user and with
   * both sources together: the client sends at most one per 20 s window and per stream,
   * and only if it goes over 720p30 (which only a modified client does).
   */
  viewerReport: { name: 'viewer-report', capacity: 10, windowSeconds: 60 },
  /**
   * Setting, changing or removing a voice channel's status, **per user and channel**
   * (docs/05, voice channel status): each change is an event to everyone who sees the
   * channel and an audit log row. Plenty to fix a typo, short for a loop.
   */
  voiceStatus: { name: 'voice-status', capacity: 10, windowSeconds: 5 * 60 },
  /** Searching GIFs: it searches while typing (debounced), and pages when scrolling. */
  gifs: { name: 'gifs', capacity: 30, windowSeconds: 30 },
  /**
   * Searching messages, per user: it searches on Enter, when changing a filter or the
   * order and when scrolling through results. Each search is a full-text query, which is
   * among the most expensive things you can ask of Postgres in this app.
   */
  search: { name: 'search', capacity: 20, windowSeconds: 30 },
  /**
   * What you have in common with someone (`GET /users/:id/mutuals`), per user: asked for
   * when opening a profile and valid for five minutes on the client. Generous for whoever
   * goes from profile to profile; short for whoever walks ids to see who knows whom.
   */
  mutuals: { name: 'mutuals', capacity: 30, windowSeconds: 60 },
  /**
   * What someone has played (`GET /users/:id/recent-games`), per user: asked for when
   * opening a profile, like mutuals, and with the same margin.
   */
  recentGames: { name: 'recent-games', capacity: 30, windowSeconds: 60 },
  /**
   * How many people are online in a server (`GET /guilds/:id/presence-count`), per user:
   * asked for when hovering its rail icon, and the client keeps it for a minute. Generous
   * for whoever goes down the rail top to bottom.
   */
  onlineCount: { name: 'online-count', capacity: 60, windowSeconds: 60 },
  /**
   * Reading your note about someone (`GET /users/@me/notes/:userId`), per user: asked for
   * when opening a profile, once per user and session. Generous for whoever goes from
   * profile to profile.
   */
  viewUserNotes: { name: 'view-user-notes', capacity: 60, windowSeconds: 60 },
  /**
   * Saving your note about someone, per user: it's saved when leaving the field, not on
   * every keystroke. Plenty for writing, short for a loop (each save notifies your sessions).
   */
  userNotes: { name: 'user-notes', capacity: 30, windowSeconds: 60 },
  /** Saving or removing a favorite GIF: plenty for whoever keeps saving, short for a loop. */
  gifFavorites: { name: 'gif-favorites', capacity: 30, windowSeconds: 60 },
  /**
   * Saving or removing a message from your saved messages (docs/02, `saved_messages`):
   * plenty for whoever keeps saving, short for a loop (each change notifies your sessions).
   */
  savedMessages: { name: 'saved-messages', capacity: 30, windowSeconds: 60 },
  /**
   * Link previews, per user: each link not in the cache is a request the server makes to
   * another site on behalf of whoever sends it. Going over isn't an error: the message
   * goes out anyway, without a preview (docs/09, link previews).
   */
  linkPreviews: { name: 'link-previews', capacity: 20, windowSeconds: 60 },
  /** The admin panel: generous, but capped (docs/01). */
  admin: { name: 'admin', capacity: 120, windowSeconds: 60 },
  /** Reporting: plenty for whoever reports for real, short for whoever uses it as a weapon. */
  report: { name: 'report', capacity: 10, windowSeconds: 60 * 60 },
  /** Opening Stripe's checkout or portal, or managing a subscription: each one is a call to Stripe. */
  billing: { name: 'billing', capacity: 10, windowSeconds: 60 },
  /**
   * Moving the Tier 1 a plan includes to another server (`PUT /billing/boost`), per user:
   * each move recomputes two servers' tier and tells both. Plenty to change your mind a few
   * times, short for a loop flooding two servers with events.
   */
  boost: { name: 'boost', capacity: 10, windowSeconds: 10 * 60 },
  /**
   * Opening the Overture Pass checkout, **per IP**: each one holds one of the 500 slots for
   * 15 minutes. Plenty for a household; short for whoever opens checkouts with a pile of
   * accounts to make it look sold out (docs/09, the 0.0.22 review).
   */
  overtureCheckoutIp: { name: 'overture-checkout-ip', capacity: 5, windowSeconds: 60 * 60 },
  /**
   * Redeeming a gift code (docs/06, Overture Pass): plenty for whoever has one, short for
   * whoever tries to guess them (31^10 combinations, and a miss costs one).
   */
  redeemGift: { name: 'redeem-gift', capacity: 10, windowSeconds: 60 * 60 },
  /** Choosing the pass's Tier 1 server or joining the Overture server. */
  overture: { name: 'overture', capacity: 20, windowSeconds: 60 },
  /**
   * A self-hosted install's image proxy and bot CDN, which the API serves itself (0.0.30,
   * docs/14; self-media.ts): per IP, what Cloudflare's rate limiting binding does for the Workers
   * (300 and 600 a minute). Without a cache in front, every request counts.
   */
  selfImageProxy: { name: 'self-image-proxy', capacity: 300, windowSeconds: 60 },
  selfMedia: { name: 'self-media', capacity: 600, windowSeconds: 60 },
  /** The public bits of /api/v1 (whether the beta is closed), per IP: asked when opening the web. */
  public: { name: 'public', capacity: 60, windowSeconds: 60 },
  /**
   * The Discovery list (docs/00): per IP without a session and per user with one. Asked for
   * when searching (debounced), when changing category or order and when scrolling.
   */
  discovery: { name: 'discovery', capacity: 60, windowSeconds: 60 },
  /** Joining a server from Discovery: generous for trying a few, short for a loop. */
  discoveryJoin: { name: 'discovery-join', capacity: 20, windowSeconds: 10 * 60 },
  /** Exporting your data (GDPR): two a day, the second in case the first gets cut off. */
  export: { name: 'export', capacity: 2, windowSeconds: 24 * 60 * 60 },
  /** Asking for the account's deletion: it carries a password, and a password can be guessed. */
  deleteAccount: { name: 'delete-account', capacity: 5, windowSeconds: 60 * 60 },
  /**
   * Transferring a server's ownership (docs/02, ownership transfer), per user: like
   * deleting the account, it carries a password (and the 2FA code), and each attempt is a
   * guess against them. Five an hour is plenty for getting it wrong a couple of times.
   */
  transferOwnership: { name: 'transfer-ownership', capacity: 5, windowSeconds: 60 * 60 },
  /**
   * "Mark as unread" from a message, per user: one row and one event to your sessions, like
   * reading, but it also reads up to `MARK_UNREAD_SCAN_LIMIT` messages to recompute the
   * counter. Plenty for marking a few in a row; short for a loop.
   */
  markUnread: { name: 'mark-unread', capacity: 30, windowSeconds: 60 },
  /**
   * Downloading the game catalog (the desktop, once a day and with an ETag): generous for
   * whoever opens and closes the app, short for whoever asks for it in a loop. It weighs a
   * few hundred KB.
   */
  gameCatalog: { name: 'game-catalog', capacity: 20, windowSeconds: 60 * 60 },
  /** Adding, renaming or removing games from your account. */
  myGames: { name: 'my-games', capacity: 30, windowSeconds: 10 * 60 },
  /**
   * Setting or removing your custom status (Klang 0.0.28, P1): each change is a presence
   * announced to all your servers and friends, like op 3's status (5 every 20 s in the gateway).
   */
  customStatus: { name: 'custom-status', capacity: 10, windowSeconds: 60 },
  /**
   * Reordering your rail: one call per server dropped. Generous for placing ten in a row,
   * short for whoever uses it to flood their own sessions with events.
   */
  railOrder: { name: 'rail-order', capacity: 30, windowSeconds: 60 },
  /**
   * Muting or unmuting a server, a DM, a group or a channel (docs/03, muting): each
   * one notifies all your sessions. Generous for muting a list of channels in a row, short
   * for whoever uses it to flood their own sessions.
   */
  mute: { name: 'mute', capacity: 30, windowSeconds: 60 },
  /**
   * Registering or forgetting this session's phone (docs/19, M2): the app does it when it starts
   * and when the system renews its token, a few times a day.
   */
  pushDevice: { name: 'push-device', capacity: 20, windowSeconds: 10 * 60 },
  /**
   * Pinning or unpinning a DM or a group (docs/03, pinned conversations): like muting,
   * each change notifies all your sessions. With ten pinned at most, thirty a minute is
   * enough to reorder them all twice.
   */
  pinConversation: { name: 'pin-conversation', capacity: 30, windowSeconds: 60 },
  /**
   * Creating, editing, publishing or deleting your own theme (docs/02, themes): the editor
   * saves when pressing "Save", not on every color, so this is plenty for working and
   * cuts off a loop.
   */
  themes: { name: 'themes', capacity: 30, windowSeconds: 10 * 60 },
  /** Installing or removing other people's themes. */
  installThemes: { name: 'install-themes', capacity: 30, windowSeconds: 10 * 60 },
  /**
   * Uploading, renaming or deleting a server emoji, **per server** (docs/02, server emojis): each
   * change sends the whole list to all its members. Generous for uploading a batch, short for a
   * loop. Asking for the upload URL also goes through `upload`.
   */
  emojis: { name: 'emojis', capacity: 30, windowSeconds: 10 * 60 },
  /** Uploading, editing or deleting a server sticker, per server: same as emojis. */
  stickers: { name: 'stickers', capacity: 30, windowSeconds: 10 * 60 },
  /**
   * Creating, editing, toggling or deleting an AutoMod rule, **per server** (docs/02,
   * AutoMod): each change drops the compiled rules of every API. Generous for setting up
   * a few, short for a loop.
   */
  automod: { name: 'automod', capacity: 30, windowSeconds: 10 * 60 },
  /**
   * Querying a server's stats, per user (docs/02, queries): each time a dashboard is
   * opened, each range change and each preview when adding a widget. Repeats come from the
   * one-minute cache, but they count anyway: it cuts off a loop.
   */
  stats: { name: 'stats', capacity: 60, windowSeconds: 60 },
  /**
   * Timing someone out or removing the timeout, per user (docs/04, timeouts): each time
   * it notifies the whole server and rebuilds the timed-out user's view. Plenty to
   * moderate an avalanche, short for a loop.
   */
  timeout: { name: 'timeout', capacity: 30, windowSeconds: 10 * 60 },
  /**
   * Changing or removing a nickname, yours or someone else's, **per user and server**
   * (docs/02, nicknames): each change is a `GUILD_MEMBER_UPDATE` to the whole server and an
   * audit log row. Plenty to try a few or fix the ones from an avalanche, short for a loop
   * flooding the server with events. What AutoMod stops counts too.
   */
  nickname: { name: 'nickname', capacity: 20, windowSeconds: 10 * 60 },
  /**
   * Setting or removing your avatar, banner or bio in a server (P3, 0.0.28), **per user and
   * server**: like a nickname, each one is a `GUILD_MEMBER_UPDATE` to the whole server. Asking
   * for the upload URL also counts `upload`.
   */
  guildProfile: { name: 'guild-profile', capacity: 20, windowSeconds: 10 * 60 },
  /**
   * Publishing, editing or deleting a role panel, **per server** (docs/02, role panels): each one
   * is a message that reaches the whole channel. Generous for setting up a few, short for a loop.
   */
  rolePanels: { name: 'role-panels', capacity: 30, windowSeconds: 10 * 60 },
  /**
   * Pressing a role panel button, per user: each press changes your roles, writes to the
   * audit log and rebuilds your view of the server. Like voting in a poll.
   */
  rolePanelClick: { name: 'role-panel-click', capacity: 10, windowSeconds: 10 },
  /**
   * Publishing, editing or deleting a ticket panel, **per server** (docs/02, tickets),
   * like the role ones.
   */
  ticketPanels: { name: 'ticket-panels', capacity: 30, windowSeconds: 10 * 60 },
  /**
   * Opening a ticket, per user: each one creates a channel with its overwrites and
   * rebuilds the server view for whoever sees it. Five a minute (docs/02).
   */
  tickets: { name: 'tickets', capacity: 5, windowSeconds: 60 },
  /**
   * Claiming, closing, reopening, deleting and adding or removing someone from a ticket,
   * per user: each one writes a line in the channel and almost all rebuild the server view.
   */
  ticketActions: { name: 'ticket-actions', capacity: 30, windowSeconds: 60 },
  /** Creating, editing, ordering or deleting stats dashboards, per user. Saved on drop, not on every pixel. */
  statsDashboards: { name: 'stats-dashboards', capacity: 60, windowSeconds: 10 * 60 },
  /** Viewing the gallery or a theme by its link: generous for browsing, short for walking all of it. */
  viewThemes: { name: 'view-themes', capacity: 60, windowSeconds: 60 },
  /**
   * The game catalog in the admin panel, per staff member: editing or creating a game and
   * changing its cover (each change rebuilds the compact catalog of every API).
   */
  gameEdit: { name: 'game-edit', capacity: 60, windowSeconds: 10 * 60 },
  /** Searching IGDB candidates from the panel: each search is two requests to IGDB. */
  gameIgdb: { name: 'game-igdb', capacity: 30, windowSeconds: 10 * 60 },
  /**
   * Launching a maintenance job (sync, search or refresh covers): strict, because each one
   * downloads 13 MB from Discord or makes hundreds of requests to IGDB. Besides, only one
   * runs at a time across every API (the lock).
   */
  gameMaintenance: { name: 'game-maintenance', capacity: 5, windowSeconds: 60 * 60 },
  /**
   * The 0.0.22 panel (docs/09, the panel in 0.0.22), per staff member, besides the panel's own:
   * deleting all of an account's messages (each one, thousands of tombstones), the internal
   * notes, removing all of an account's requests or friendships, seeing which accounts share an
   * IP or a device, and the global banner.
   */
  deleteAllMessages: { name: 'delete-all-messages', capacity: 5, windowSeconds: 60 * 60 },
  staffNotes: { name: 'staff-notes', capacity: 30, windowSeconds: 60 },
  removeAllRelationships: {
    name: 'remove-all-relationships',
    capacity: 10,
    windowSeconds: 60 * 60,
  },
  sharedAccounts: { name: 'shared-accounts', capacity: 30, windowSeconds: 60 * 60 },
  /** Searching the refused sign-ups by email or IP (0.0.26), per staff member. */
  signupAttemptsSearch: { name: 'signup-attempts-search', capacity: 60, windowSeconds: 60 * 60 },
  banners: { name: 'banners', capacity: 20, windowSeconds: 24 * 60 * 60 },
  /**
   * Viewing a Discord template's preview (docs/00, Discord import), per user:
   * generous for pasting a wrong link and then a right one, short for using us as an
   * errand boy against Discord. Creating the server goes through the create-server
   * bucket (5 a day).
   */
  discordTemplates: { name: 'discord-templates', capacity: 20, windowSeconds: 10 * 60 },
  /**
   * Requests to Discord, across every API (only those not served from the cache): Discord
   * limits by IP, and whoever goes over costs everyone their access.
   */
  discordGlobal: { name: 'discord-global', capacity: 30, windowSeconds: 60 },
  /**
   * Incoming webhooks (Klang 0.0.23, docs/02 and docs/01). Creating, editing, regenerating
   * and deleting them, per person: each one is an audit log row and a `WEBHOOKS_UPDATE` to the
   * channel. Plenty for setting up an integration, short for a loop.
   */
  webhookManage: { name: 'webhook-manage', capacity: 20, windowSeconds: 10 * 60 },
  /**
   * Publishing by a webhook's URL, **per webhook**: 5 every 2 s, the values Discord's
   * libraries observe and respect. Editing and deleting by token count in the same bucket.
   */
  webhookExecute: { name: 'webhook-execute', capacity: 5, windowSeconds: 2 },
  /** The same, **per channel** and whichever of its webhooks: 30 a minute, like Discord. */
  webhookChannel: { name: 'webhook-channel', capacity: 30, windowSeconds: 60 },
  /**
   * Requests to a webhook URL that doesn't work (unknown id or wrong token), **per IP**: only
   * the misses count, 30 a minute, and then 429. The token can't be guessed (64 random
   * characters); this stops anyone sweeping ids.
   */
  webhookInvalid: { name: 'webhook-invalid', capacity: 30, windowSeconds: 60 },
  /**
   * GitHub's secret scanning notices (0.0.26, U10; docs/12, 12.5), per IP and before the
   * signature is checked: GitHub sends a few, in batches; this stops anyone making us verify
   * signatures (or ask GitHub for its keys) in a loop.
   */
  secretScanning: { name: 'secret-scanning', capacity: 60, windowSeconds: 60 },
  /**
   * Opening threads (Klang 0.0.24, docs/02 and docs/01), from a message or standalone, **per
   * person**: 10 every 10 minutes. Writing in them goes through the messages' buckets; renaming,
   * locking, following and deleting, through `threadManage`.
   */
  threadCreate: { name: 'thread-create', capacity: 10, windowSeconds: 10 * 60 },
  /** Renaming, locking, deleting, following and unfollowing threads, per person. */
  threadManage: { name: 'thread-manage', capacity: 30, windowSeconds: 60 },
  /** A channel's thread lists (active, and inactive by pages), per person: each page is a query. */
  threadList: { name: 'thread-list', capacity: 30, windowSeconds: 60 },
  /**
   * The developer portal (Klang 0.0.25, docs/01): creating, editing and deleting applications,
   * and accepting the terms, **per person**. Creating one writes a user, an application and a
   * token; 20 every 10 minutes is plenty for setting one up and short for a loop.
   */
  applicationManage: { name: 'application-manage', capacity: 20, windowSeconds: 10 * 60 },
  /**
   * Asking to join the bots beta (Klang 0.0.25, U15; docs/01), **per person**: one request is
   * open at a time, so 5 a day only bounds the tries (a bad link, a short text, a loop).
   */
  botBetaRequest: { name: 'bot-beta-request', capacity: 5, windowSeconds: 86_400 },
  /**
   * Asking to verify a bot (Klang 0.0.28, D.10; docs/01), **per person**: one request is pending
   * at a time per application, so 10 a day only bounds the tries (a bad URL, a short reason).
   */
  verificationRequest: { name: 'verification-request', capacity: 10, windowSeconds: 86_400 },
  /**
   * Checking an interactions URL before saving it (0.0.26, U5; docs/01), **per application**,
   * from the portal or from `PATCH /api/v10/applications/@me` (the same bucket): each check is
   * two requests from our servers to a URL someone chose. 10 every 10 minutes is plenty for
   * setting one up and useless for using Klang to knock on someone else's door.
   */
  interactionsUrlCheck: { name: 'interactions-url-check', capacity: 10, windowSeconds: 10 * 60 },
  /** Resetting a bot's token, **per application**: 5 a day (docs/12, 12.5). */
  applicationTokenReset: { name: 'application-token-reset', capacity: 5, windowSeconds: 86_400 },
  /**
   * Installing and removing bots, **per person**: each one is a member, a role, an audit row and
   * a view rebuilt for the whole server.
   */
  botInstall: { name: 'bot-install', capacity: 10, windowSeconds: 60 },
  /**
   * Using a bot's command (Klang 0.0.26, `POST /api/v1/interactions` with `kind: 'command'`),
   * **per person**, wherever: each one is an event to a bot and, if it answers, a message. Like
   * writing (5 every 5 s per channel), a bit more, since a command may answer only to you.
   */
  interaction: { name: 'interaction', capacity: 10, windowSeconds: 10 },
  /**
   * Autocomplete (`kind: 'autocomplete'`), per person: the web asks once per pause while typing
   * an option, so a few a second for a while; a loop gets cut.
   */
  interactionAutocomplete: { name: 'interaction-autocomplete', capacity: 30, windowSeconds: 10 },
  /**
   * Pressing a bot's button or choosing in its menu (`kind: 'component'`, Klang 0.0.27), per
   * person: a page turned with "next" a few times in a row fits; a script pressing in a loop
   * doesn't. Each one is an interaction the bot gets and has to answer.
   */
  interactionComponent: { name: 'interaction-component', capacity: 20, windowSeconds: 10 },
  /** Sending a bot's modal (`kind: 'modal_submit'`, Klang 0.0.27), per person: one per form. */
  interactionModalSubmit: { name: 'interaction-modal', capacity: 5, windowSeconds: 10 },
  /**
   * The commands someone can use in a channel (`GET /api/v1/channels/:id/commands`), per person:
   * the web asks when opening the picker in a channel and keeps it until
   * `APPLICATION_COMMANDS_UPDATE`.
   */
  channelCommands: { name: 'channel-commands', capacity: 60, windowSeconds: 60 },
  /**
   * Changing who can use a bot's commands (Klang 0.0.26, U8; Integrations › a bot › Commands),
   * **per person**: each save is an audit row and an `APPLICATION_COMMANDS_UPDATE` to the whole
   * server. Plenty for setting up a bot's commands one by one, short for a loop.
   */
  commandPermissions: { name: 'command-permissions', capacity: 30, windowSeconds: 10 * 60 },
} as const satisfies Record<string, Bucket>;

interface Decision {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly retryAfterSeconds: number;
}

async function consume(bucket: Bucket, subject: string): Promise<Decision> {
  const result = (await valkey.eval(
    TOKEN_BUCKET_SCRIPT,
    1,
    `rl:${bucket.name}:${subject}`,
    String(bucket.capacity),
    String(bucket.capacity / bucket.windowSeconds),
    String(Date.now()),
  )) as [number, number, number];

  const [allowed, remaining, retryAfterSeconds] = result;
  return { allowed: allowed === 1, remaining, retryAfterSeconds };
}

/**
 * Spends a token if there's one left, without throwing: for what happens in the
 * background and, when over the limit, simply doesn't happen (link previews).
 */
export async function isAllowed(bucket: Bucket, subject: string): Promise<boolean> {
  return (await consume(bucket, subject)).allowed;
}

/**
 * Applies a bucket and writes the headers. Throws 429 if there are no tokens left: the
 * client must respect them with backoff and not retry in a loop.
 */
export async function enforce(bucket: Bucket, subject: string, reply: FastifyReply): Promise<void> {
  const decision = await consume(bucket, subject);

  reply.header('x-ratelimit-limit', String(bucket.capacity));
  reply.header('x-ratelimit-remaining', String(decision.remaining));
  reply.header('x-ratelimit-reset', String(decision.retryAfterSeconds));

  if (!decision.allowed) {
    reply.header('retry-after', String(decision.retryAfterSeconds));
    throw new ApiError(ErrorCode.RATE_LIMITED, 429, {
      retryAfterSeconds: decision.retryAfterSeconds,
    });
  }
}

/** Identity for the buckets that go by IP (ip.ts): an IPv6 by its /64. */
export { ipSubject } from './ip.js';

/**
 * Empties a bucket: a signed-in account's `loginAccount`, so only the failures in a row count
 * (server.ts).
 */
export async function forget(bucket: Bucket, subject: string): Promise<void> {
  await valkey.del(`rl:${bucket.name}:${subject}`);
}

/**
 * Where Better Auth keeps its own limits (auth.ts, `rateLimit`): in Valkey, with the same
 * token bucket, and not in each process's memory. In memory each API counted on its own and
 * a restart emptied it; ours (above) are the first line, and this one is the second, for a
 * path ours didn't recognise (docs/09, rate limits and paths). The key is Better Auth's
 * (IP and path), under `rl:auth:` so the e2e cleanup of `rl:*` empties it too.
 */
export const betterAuthRateLimitStorage = {
  consume: async (
    key: string,
    rule: { readonly window: number; readonly max: number },
  ): Promise<{ allowed: boolean; retryAfter: number | null }> => {
    const decision = await consume(
      { name: 'auth', capacity: rule.max, windowSeconds: rule.window },
      key,
    );
    return {
      allowed: decision.allowed,
      retryAfter: decision.allowed ? null : decision.retryAfterSeconds,
    };
  },
};
