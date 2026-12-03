/**
 * Bridge between the API and the gateway.
 *
 * **Tickets.** The client can't send its session in `IDENTIFY`: it lives in an HttpOnly
 * cookie the browser won't let it read. So the API, which does know who's calling, issues
 * a single-use, short-lived ticket; the gateway redeems it against Valkey and avoids
 * touching Postgres and knowing about Better Auth. It's the same pattern as the LiveKit
 * tokens: always issued by the server, with a short TTL.
 *
 * **Events.** Every change is written to Postgres first and only then published.
 * If publishing fails, the client recovers with RESUME or READY.
 */
import { randomBytes } from 'node:crypto';

import { GatewayEvent, PLATFORM_BROADCAST_CHANNEL } from '@klang/protocol';

import { INVALIDATION_CHANNEL, forgetInThisProcess, type CacheScope } from './access-cache.js';
import { logger } from './logger.js';
import { reportError } from './sentry.js';
import { valkey } from './valkey.js';

const TICKET_BYTES = 32;
const TICKET_TTL_SECONDS = 30;

export interface GatewayTicket {
  readonly token: string;
  readonly expiresInSeconds: number;
}

/** A user's tickets still to be redeemed, to revoke them with their sessions. */
function userTickets(userId: bigint): string {
  return `gw:tickets:${userId.toString()}`;
}

/**
 * The ticket also stores the Better Auth session it comes from: when the password is
 * changed closing the other sessions, the gateway closes the connections that don't
 * belong to the one that stays (`SESSIONS_REVOKED`).
 *
 * And it's noted down in the user's set (`gw:tickets:{userId}`), which lives as long as the
 * last one: closing a session, a sanction or deleting the account revoke the tickets not yet
 * redeemed (`revokeGatewayTickets`). Before, one asked for just before kept working for its
 * 30 s (docs/09, the 0.0.22 review).
 */
export async function issueGatewayTicket(
  userId: bigint,
  authSessionId: string,
): Promise<GatewayTicket> {
  const token = randomBytes(TICKET_BYTES).toString('base64url');

  await valkey
    .multi()
    .set(`gw:ticket:${token}`, `${userId.toString()}:${authSessionId}`, 'EX', TICKET_TTL_SECONDS)
    .sadd(userTickets(userId), token)
    .expire(userTickets(userId), TICKET_TTL_SECONDS)
    .exec();

  return { token, expiresInSeconds: TICKET_TTL_SECONDS };
}

/**
 * Deletes the user's gateway tickets not yet redeemed: all of them, only those of some
 * sessions (`sessionIds`) or all but one session's (`keepSessionId`). Called when closing
 * sessions, sanctioning and deleting the account, **after** the change is in Postgres: a
 * ticket asked for afterwards no longer gets past `requireSession`.
 */
export async function revokeGatewayTickets(
  userId: bigint,
  which: { readonly sessionIds?: readonly string[]; readonly keepSessionId?: string } = {},
): Promise<void> {
  const tokens = await valkey.smembers(userTickets(userId));
  if (tokens.length === 0) return;
  const values = await valkey.mget(tokens.map((token) => `gw:ticket:${token}`));
  const revoked = tokens.filter((_token, i) => {
    const value = values[i];
    if (value == null) return true;
    const sessionId = value.slice(value.indexOf(':') + 1);
    if (which.sessionIds !== undefined) return which.sessionIds.includes(sessionId);
    return sessionId !== which.keepSessionId;
  });
  if (revoked.length === 0) return;
  await valkey
    .multi()
    .del(...revoked.map((token) => `gw:ticket:${token}`))
    .srem(userTickets(userId), ...revoked)
    .exec();
}

/** Valkey channel with everything a user cares about, wherever they're connected. */
export function userChannel(userId: bigint): string {
  return `user:${userId.toString()}`;
}

/** Channel with everything that happens in a guild: messages, typing, reactions. */
export function guildChannel(guildId: bigint): string {
  return `guild:${guildId.toString()}`;
}

/**
 * A server's events that change who can do what in it: roles, overwrites, channels,
 * members, owner, the whole server. Publishing them drops that server's access cache
 * (access-cache.ts). When in doubt, on the list.
 */
const CHANGE_GUILD_ACCESS: ReadonlySet<GatewayEvent> = new Set([
  GatewayEvent.GUILD_CREATE,
  GatewayEvent.GUILD_UPDATE,
  GatewayEvent.GUILD_DELETE,
  GatewayEvent.GUILD_MEMBER_UPDATE,
  GatewayEvent.GUILD_MEMBER_REMOVE,
  GatewayEvent.GUILD_ROLE_CREATE,
  GatewayEvent.GUILD_ROLE_UPDATE,
  GatewayEvent.GUILD_ROLE_DELETE,
  GatewayEvent.GUILD_BAN_ADD,
  GatewayEvent.CHANNEL_CREATE,
  GatewayEvent.CHANNEL_UPDATE,
  GatewayEvent.CHANNEL_DELETE,
]);

/**
 * Events to a user that can change which conversations they reach or whether a DM is
 * open: friendships and blocks, their settings ("Who can send you direct messages"),
 * joining or leaving a server or a group (mutual servers), a sanction or the
 * account's deletion. They drop that user's own cache and the DMs they're in.
 */
const CHANGE_USER_ACCESS: ReadonlySet<GatewayEvent> = new Set([
  GatewayEvent.RELATIONSHIP_ADD,
  GatewayEvent.RELATIONSHIP_UPDATE,
  GatewayEvent.RELATIONSHIP_REMOVE,
  GatewayEvent.USER_SETTINGS_UPDATE,
  // "Allow direct messages from server members" (Klang 0.0.28, R3): who can DM them changes.
  GatewayEvent.USER_GUILD_PRIVACY_UPDATE,
  GatewayEvent.GUILD_CREATE,
  GatewayEvent.GUILD_DELETE,
  GatewayEvent.CHANNEL_CREATE,
  GatewayEvent.CHANNEL_UPDATE,
  GatewayEvent.CHANNEL_DELETE,
  GatewayEvent.SANCTION_APPLIED,
  GatewayEvent.ACCOUNT_DELETED,
]);

/**
 * Drops the access cache: in this process right away (the response of whoever changes
 * something already goes out with a clean cache) and in the other APIs through Valkey.
 */
export async function invalidateAccess(scope: CacheScope): Promise<void> {
  forgetInThisProcess(scope);
  const notice = JSON.stringify(scope);
  await valkey.publish(INVALIDATION_CHANNEL, notice);
}

/** The server an event to a user is about (`GUILD_DELETE` carries `id`). */
function eventGuild(data: unknown): string | null {
  if (typeof data !== 'object' || data === null) return null;
  const { id, guildId } = data as { id?: unknown; guildId?: unknown };
  if (typeof guildId === 'string') return guildId;
  return typeof id === 'string' ? id : null;
}

/**
 * The event as it goes to the gateways. `visibleIn`: the channel whose `VIEW_CHANNEL` the
 * gateway filters by when the payload carries none (a voice leave, docs/03); it stays in the
 * envelope and doesn't reach the client.
 */
function serializeEvent(event: GatewayEvent, data: unknown, visibleIn?: string): string {
  return JSON.stringify({ event, data, ...(visibleIn === undefined ? {} : { visibleIn }) });
}

export async function publishToGuild(
  guildId: bigint,
  event: GatewayEvent,
  data: unknown,
  options: {
    /**
     * `false` when the publisher knows this particular change doesn't touch access, even
     * though its event usually does: a new nickname is a `GUILD_MEMBER_UPDATE` and doesn't
     * change who sees what. By default the list above decides (when in doubt, it's dropped).
     */
    readonly changesAccess?: boolean;
    /** Only whoever sees this channel gets it (see `serializeEvent`). */
    readonly visibleIn?: string;
  } = {},
): Promise<void> {
  // Cache first, then the event: whoever receives it and asks no longer sees the old state.
  if (options.changesAccess ?? CHANGE_GUILD_ACCESS.has(event)) {
    await invalidateAccess({ guildId: guildId.toString() });
  }
  await valkey.publish(guildChannel(guildId), serializeEvent(event, data, options.visibleIn));
}

/**
 * A conversation's event (a message, a reaction, typing, a pin, a poll): in a thread, only to
 * whoever sees its channel (docs/03, threads). The gateway filters by `visibleIn`, the parent,
 * so it needs to know nothing about threads and caches the same permissions as the channel's.
 * `parent` is the access's (`ChannelAccess.parent`): `null` outside a thread.
 */
export async function publishToConversation(
  parent: { readonly id: bigint } | null,
  guildId: bigint,
  event: GatewayEvent,
  data: unknown,
): Promise<void> {
  await publishToGuild(
    guildId,
    event,
    data,
    parent === null ? {} : { visibleIn: parent.id.toString() },
  );
}

/**
 * To **every** ready session of every gateway (0.0.22): `platform:broadcast`, which each
 * gateway subscribes to once when starting and only the API publishes on (the global banner,
 * docs/03). Serialized once, like the rest.
 */
export async function publishToEveryone(event: GatewayEvent, data: unknown): Promise<void> {
  await valkey.publish(PLATFORM_BROADCAST_CHANNEL, serializeEvent(event, data));
}

export async function publishToUser(
  userId: bigint,
  event: GatewayEvent,
  data: unknown,
): Promise<void> {
  if (CHANGE_USER_ACCESS.has(event)) {
    const guildId = event === GatewayEvent.GUILD_DELETE ? eventGuild(data) : null;
    await invalidateAccess({
      userId: userId.toString(),
      ...(guildId === null ? {} : { guildId }),
    });
  }
  await valkey.publish(userChannel(userId), serializeEvent(event, data));
}

/**
 * Tells the gateways that a server's permissions have changed.
 *
 * Each instance caches resolved permissions for five minutes (docs/04). Without this
 * notice, removing someone's access to a channel would take up to five minutes to take
 * effect, and during that time they'd keep receiving everything said there.
 *
 * When in doubt, invalidate: recomputing costs microseconds and serving stale
 * permissions is a leak.
 *
 * In a server, the notice also makes each gateway rebuild the view for whoever it has
 * connected (a `GUILD_CREATE` with their fresh channels and permissions). That's why any
 * structural change —channels, roles, overwrites— goes through here. With `userId`, only
 * that user's view is rebuilt: that's what happens when giving them or removing a role.
 *
 * And whoever is in voice there and can no longer be (no `VIEW_CHANNEL` or `CONNECT`, out of
 * the group, a blocked DM) leaves the call (voice-access.ts, 0.0.22). A failure there doesn't
 * undo the change: it's logged and reported, and the gateway won't let them join again (op 4).
 */
/**
 * Like `invalidatePermissions`, but the gateways only rebuild the view of these people: one
 * notice each, which every gateway gathers in its 100 ms window into a single rebuild
 * (`viewChanged`). For what changes who sees one channel (a ticket), so the whole server
 * isn't rebuilt for everyone (docs/09, the 0.0.22 review). With `null` (too many to name),
 * the whole server.
 *
 * Unlike `invalidatePermissions`, nobody is re-checked in voice, on purpose: its only callers
 * are tickets, whose channel is always a text one (tickets.ts creates it as `text`, and a
 * channel's type never changes) and whose overwrites touch only that channel, so nobody's
 * access to a voice channel changes (the second 0.0.22 review asked; checked). Whatever
 * changes a voice channel goes through `invalidatePermissions`.
 */
export async function invalidatePermissionsFor(
  guildId: bigint,
  userIds: readonly bigint[] | null,
): Promise<void> {
  if (userIds === null) {
    await invalidatePermissions(guildId);
    return;
  }
  await invalidateAccess({ guildId: guildId.toString() });
  const pipeline = valkey.pipeline();
  for (const userId of new Set(userIds)) {
    pipeline.publish(
      'perms:invalidate',
      JSON.stringify({ guildId: guildId.toString(), userId: userId.toString() }),
    );
  }
  await pipeline.exec();
}

export async function invalidatePermissions(guildId: bigint, userId?: bigint): Promise<void> {
  // The API's one (conversations), for the whole server: a role or an overwrite changes
  // things for everyone who has it.
  await invalidateAccess({ guildId: guildId.toString() });
  // A gateway of 0.0.20 still running while 0.0.21 deploys listens to this name too.
  const notice = JSON.stringify({
    guildId: guildId.toString(),
    ...(userId === undefined ? {} : { userId: userId.toString() }),
  });
  await valkey.publish('perms:invalidate', notice);

  try {
    // Imported here and not at the top: voice-access needs voice.ts, which publishes through
    // this file, and the cycle at load time is avoided.
    const { evictWithoutVoiceAccess } = await import('./voice-access.js');
    await evictWithoutVoiceAccess(guildId, userId);
  } catch (error) {
    logger.error({ err: error, guildId: guildId.toString() }, 'failed to re-check who is in voice');
    reportError(error, { where: 'voice-access' });
  }
}
