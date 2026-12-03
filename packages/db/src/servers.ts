/**
 * A server as one specific person sees it.
 *
 * Used by the API (when creating and joining) and the gateway (in `READY` and every time
 * permissions change), so it lives here and in neither of them: having it twice would be
 * having two ideas of which channels each person sees.
 *
 * It comes in two halves on purpose:
 *
 * - `loadServers` brings from Postgres what is **the same for everyone** —channels,
 *   roles, overwrites— only once, for one or fifty servers at a time.
 * - `serverViewFor` is pure: with that data and a person's roles it computes what they see
 *   and what they can do, in memory.
 *
 * That way, when a role changes in a server with two thousand connected, redoing everyone's
 * view costs four queries and not eight thousand.
 */
import {
  MAX_CHANNELS_PER_GUILD,
  MAX_EMOJIS_PER_SERVER,
  MAX_STICKERS_PER_SERVER,
  MAX_ROLES_PER_GUILD,
  Permission,
  computePermissions,
  has,
  toViewOverwrites,
  activeJoinsPause,
  type ChannelContext,
  type GuildContext,
  type MemberContext,
  type Overwrite,
  type ServerOverture,
  type Role,
  type JoinsPause,
  type ServerSecurity,
  type Server,
  type ServerChannel,
  type ChannelTicket,
} from '@klang/shared';
import { and, eq, inArray, isNull, ne, notExists } from 'drizzle-orm';

import type { Database } from './client.js';
import { inServerScope, scopeSize, serverIdsQuery, type ServerScope } from './server-scope.js';
import { toThread, type FollowedThread } from './threads.js';

import { schema } from './index.js';

/** Who provides a server's lifetime Tier 1 (docs/02, Overture Pass), or null. */
export function overtureOf(guild: {
  readonly overtureBoosterId: bigint | null;
  readonly overtureBoosterNumber: number | null;
}): ServerOverture | null {
  if (guild.overtureBoosterId === null || guild.overtureBoosterNumber === null) return null;
  return { userId: guild.overtureBoosterId.toString(), number: guild.overtureBoosterNumber };
}

/**
 * A server's raid protection as it travels in `Server` and `GUILD_UPDATE` (docs/02,
 * raid protection): the same for everyone. The pause, only if it still stands.
 */
export function securityOf(
  guild: Pick<
    typeof schema.guilds.$inferSelect,
    | 'verificationLevel'
    | 'minAccountAgeSeconds'
    | 'raidAlerts'
    | 'joinsPausedUntil'
    | 'joinsPausedByAlert'
    | 'joinsPausedByStaff'
  >,
  now: number = Date.now(),
): ServerSecurity & { readonly joinsPause: JoinsPause | null } {
  return {
    verificationLevel: guild.verificationLevel,
    minAccountAgeSeconds: guild.minAccountAgeSeconds,
    raidAlerts: guild.raidAlerts,
    joinsPause: activeJoinsPause(
      guild.joinsPausedUntil,
      guild.joinsPausedByAlert,
      now,
      guild.joinsPausedByStaff,
    ),
  };
}

export interface ServerData {
  readonly guild: typeof schema.guilds.$inferSelect;
  readonly channels: readonly (typeof schema.channels.$inferSelect)[];
  readonly roles: readonly (typeof schema.roles.$inferSelect)[];
  /** Its own emojis, oldest first (docs/02, server emojis). */
  readonly emojis: readonly (typeof schema.guildEmojis.$inferSelect)[];
  /** Its own stickers, oldest first (docs/02, server stickers). */
  readonly stickers?: readonly (typeof schema.guildStickers.$inferSelect)[];
  /** By channel, and within it by role or person. */
  readonly overwrites: ReadonlyMap<string, ReadonlyMap<string, Overwrite>>;
  /**
   * The ticket of each channel that is one (docs/02, tickets), by channel. Without it (data
   * built by hand), no channel is a ticket.
   */
  readonly tickets?: ReadonlyMap<string, ChannelTicket>;
  /**
   * The same overwrites as stored, by channel: with the target's type and the `compat_*` bits a
   * bot wrote (0.0.25). Only the bots' gateway reads them, to give each channel its
   * `permission_overwrites` (docs/12, 12.3) without going back to Postgres; the people's view
   * uses `overwrites`. Without it (data built by hand), none.
   */
  readonly overwriteRows?: ReadonlyMap<
    string,
    readonly (typeof schema.channelOverwrites.$inferSelect)[]
  >;
}

export interface MemberRecord {
  readonly roleIds: readonly string[];
  readonly nickname: string | null;
  readonly joinedAt: Date;
  /** Until when they're timed out (docs/04, timeouts), or null. It may be in the past. */
  readonly communicationDisabledUntil?: Date | null | undefined;
  /**
   * Klang 0.0.28 (R3): whether they allow DMs from this server's members. Only their own view
   * carries it (`me.allowDms`); never someone else's member. Without it, allowed.
   */
  readonly allowDms?: boolean | undefined;
  /**
   * Their own avatar, banner and bio in this server (Klang 0.0.28, P3), or null where they use
   * the global ones. Without them (data built by hand), the global ones.
   */
  readonly avatarUrl?: string | null | undefined;
  readonly bannerUrl?: string | null | undefined;
  readonly bio?: string | null | undefined;
}

/** A person's servers (not DMs or groups), in their rail order (`serverIdsQuery`). */
export async function serverIdsOf(db: Database, userId: bigint): Promise<bigint[]> {
  const rows = await serverIdsQuery(db, userId);
  return rows.map((row) => row.id);
}

/**
 * What is the same for everyone looking, for several servers at once: by their ids, or every
 * server of a person (`ServerScope`).
 *
 * Seven queries, all at once: one round trip to Postgres (Klang 0.0.27). The overwrites and the
 * tickets used to wait for the channels to ask by their ids; now they ask by the servers'
 * channels as a subquery, the same `type <> 'thread'` rows the channels query reads.
 */
export async function loadServers(
  db: Database,
  scope: ServerScope,
): Promise<Map<string, ServerData>> {
  const result = new Map<string, ServerData>();
  const size = scopeSize(scope);
  if (size === 0) return result;

  const inScope = (column: Parameters<typeof inServerScope>[1]) => inServerScope(db, column, scope);
  // The server channels (no threads) of the scope, for the overwrites and the tickets.
  // `type <> 'thread'` is also what lets it use `channels_guild_id_idx`, which is partial on it.
  const channelsInScope = (type?: 'text') =>
    db
      .select({ id: schema.channels.id })
      .from(schema.channels)
      .where(
        and(
          inScope(schema.channels.guildId),
          ne(schema.channels.type, 'thread'),
          type === undefined ? undefined : eq(schema.channels.type, type),
        ),
      );
  const [guilds, channels, roles, emojis, stickers, overwrites, tickets] = await Promise.all([
    db
      .select()
      .from(schema.guilds)
      .where(
        and(
          inScope(schema.guilds.id),
          eq(schema.guilds.type, 'server'),
          // A server suspended by the staff (phase 6) doesn't exist for anyone: neither in
          // READY nor in the views being redone, which send GUILD_DELETE to whoever saw it.
          notExists(
            db
              .select({ id: schema.platformSanctions.id })
              .from(schema.platformSanctions)
              .where(
                and(
                  eq(schema.platformSanctions.guildId, schema.guilds.id),
                  eq(schema.platformSanctions.type, 'guild_suspension'),
                  isNull(schema.platformSanctions.revokedAt),
                ),
              ),
          ),
        ),
      )
      .limit(size),
    // Without threads (docs/02, threads): a server can have thousands, and they aren't in its
    // channel list. `type <> 'thread'` is also what lets this use `channels_guild_id_idx`,
    // which is partial on it.
    db
      .select()
      .from(schema.channels)
      .where(and(inScope(schema.channels.guildId), ne(schema.channels.type, 'thread')))
      .limit(size * MAX_CHANNELS_PER_GUILD),
    db
      .select()
      .from(schema.roles)
      .where(inScope(schema.roles.guildId))
      .limit(size * MAX_ROLES_PER_GUILD),
    // Through the unique index (guild_id, name). The order, the upload one: the id is a snowflake.
    db
      .select()
      .from(schema.guildEmojis)
      .where(inScope(schema.guildEmojis.guildId))
      .orderBy(schema.guildEmojis.id)
      .limit(size * MAX_EMOJIS_PER_SERVER),
    // Stickers, the same: through the unique index (guild_id, name), in upload order.
    db
      .select()
      .from(schema.guildStickers)
      .where(inScope(schema.guildStickers.guildId))
      .orderBy(schema.guildStickers.id)
      .limit(size * MAX_STICKERS_PER_SERVER),
    // Each channel can have one overwrite per role and per person; the role cap is enough for
    // any reasonable server. By `channel_overwrites`' primary key, which starts by the channel.
    db
      .select()
      .from(schema.channelOverwrites)
      .where(inArray(schema.channelOverwrites.channelId, channelsInScope()))
      .limit(size * MAX_CHANNELS_PER_GUILD * MAX_ROLES_PER_GUILD),
    // Through their unique index `(channel_id)`, one row per channel at most. Only text ones
    // can be tickets.
    db
      .select({
        channelId: schema.tickets.channelId,
        number: schema.tickets.number,
        status: schema.tickets.status,
        claimedBy: schema.tickets.claimedBy,
        openedBy: schema.tickets.openedBy,
      })
      .from(schema.tickets)
      .where(inArray(schema.tickets.channelId, channelsInScope('text')))
      .limit(size * MAX_CHANNELS_PER_GUILD),
  ]);
  const ticketByChannel = new Map<string, ChannelTicket>(
    tickets.map((row) => [
      row.channelId.toString(),
      {
        number: row.number,
        status: row.status,
        claimedBy: row.claimedBy?.toString() ?? null,
        openedBy: row.openedBy?.toString() ?? null,
      },
    ]),
  );

  const byChannel = new Map<string, Map<string, Overwrite>>();
  const rowsByChannel = new Map<string, (typeof overwrites)[number][]>();
  for (const row of overwrites) {
    const key = row.channelId.toString();
    const channelOverwrites = byChannel.get(key) ?? new Map<string, Overwrite>();
    channelOverwrites.set(row.targetId.toString(), { allow: row.allow, deny: row.deny });
    byChannel.set(key, channelOverwrites);
    const rows = rowsByChannel.get(key);
    if (rows) rows.push(row);
    else rowsByChannel.set(key, [row]);
  }

  for (const guild of guilds) {
    const key = guild.id.toString();
    const guildChannels = channels.filter((channel) => channel.guildId === guild.id);

    result.set(key, {
      guild,
      channels: guildChannels,
      roles: roles.filter((role) => role.guildId === guild.id),
      emojis: emojis.filter((emoji) => emoji.guildId === guild.id),
      stickers: stickers.filter((sticker) => sticker.guildId === guild.id),
      overwrites: new Map(
        guildChannels.flatMap((channel) => {
          const channelOverwrites = byChannel.get(channel.id.toString());
          return channelOverwrites ? [[channel.id.toString(), channelOverwrites] as const] : [];
        }),
      ),
      tickets: new Map(
        guildChannels.flatMap((channel) => {
          const ticket = ticketByChannel.get(channel.id.toString());
          return ticket ? [[channel.id.toString(), ticket] as const] : [];
        }),
      ),
      overwriteRows: new Map(
        guildChannels.flatMap((channel) => {
          const rows = rowsByChannel.get(channel.id.toString());
          return rows ? [[channel.id.toString(), rows] as const] : [];
        }),
      ),
    });
  }

  return result;
}

/**
 * Each person's record in each server: their roles, their nickname, when they joined.
 *
 * Only real members show up. Whoever isn't in the map isn't inside, and no view is built for
 * them.
 */
export async function loadMemberRecords(
  db: Database,
  scope: ServerScope,
  userIds: readonly bigint[],
): Promise<Map<string, MemberRecord>> {
  const result = new Map<string, MemberRecord>();
  const size = scopeSize(scope);
  if (size === 0 || userIds.length === 0) return result;

  const [members, assignments] = await Promise.all([
    db
      .select()
      .from(schema.guildMembers)
      .where(
        and(
          inServerScope(db, schema.guildMembers.guildId, scope),
          inArray(schema.guildMembers.userId, [...userIds]),
        ),
      )
      .limit(size * userIds.length),
    db
      .select()
      .from(schema.memberRoles)
      .where(
        and(
          inServerScope(db, schema.memberRoles.guildId, scope),
          inArray(schema.memberRoles.userId, [...userIds]),
        ),
      )
      .limit(size * userIds.length * MAX_ROLES_PER_GUILD),
  ]);

  const rolesByKey = new Map<string, string[]>();
  for (const row of assignments) {
    const key = memberRecordKey(row.guildId, row.userId);
    rolesByKey.set(key, [...(rolesByKey.get(key) ?? []), row.roleId.toString()]);
  }

  for (const row of members) {
    const key = memberRecordKey(row.guildId, row.userId);
    result.set(key, {
      roleIds: rolesByKey.get(key) ?? [],
      nickname: row.nickname,
      joinedAt: row.joinedAt,
      communicationDisabledUntil: row.communicationDisabledUntil,
      allowDms: row.allowDms,
      avatarUrl: row.avatarUrl,
      bannerUrl: row.bannerUrl,
      bio: row.bio,
    });
  }

  return result;
}

export function memberRecordKey(guildId: bigint | string, userId: bigint | string): string {
  return `${guildId.toString()}:${userId.toString()}`;
}

/** `viewOverwrites` only if there's any: without view overwrites, the field doesn't travel. */
function viewOverwritesOf(
  overwrites: ReadonlyMap<string, Overwrite> | undefined,
): Pick<ServerChannel, 'viewOverwrites'> {
  const viewOverwrites = toViewOverwrites(overwrites);
  return viewOverwrites === undefined ? {} : { viewOverwrites };
}

/** `ticket` only on the channels that are a ticket: on the rest, the field doesn't travel. */
function ticketDe(data: ServerData, channelId: bigint): Pick<ServerChannel, 'ticket'> {
  const ticket = data.tickets?.get(channelId.toString());
  return ticket === undefined ? {} : { ticket };
}

function toRole(row: typeof schema.roles.$inferSelect): Role {
  return { id: row.id.toString(), permissions: row.permissions, position: row.position };
}

/**
 * What a person sees and can do in a server. Pure: no queries.
 *
 * Returns null if the server is broken (no `@everyone`): faced with a bug of ours, the safe
 * thing is to show nothing rather than make up a permissive role.
 *
 * Categories are shown if they're visible themselves **or** if something inside is: a closed
 * category with an open channel inside has to keep grouping it.
 */
export function serverViewFor(
  data: ServerData,
  userId: bigint | string,
  memberRecord: MemberRecord,
  /**
   * Only for the `READY` (docs/03, threads): the active threads this person follows here
   * (`followedThreadsOf`). Only those of a channel they see go in the view's `threads`.
   */
  followedThreads?: readonly FollowedThread[],
): Server | null {
  const everyone = data.roles.find((role) => role.isEveryone);
  if (!everyone) return null;

  const guildId = data.guild.id.toString();
  const ownRoleIds = new Set(memberRecord.roleIds);

  const guildContext: GuildContext = {
    type: 'server',
    ownerId: data.guild.ownerId?.toString() ?? null,
    everyoneRole: toRole(everyone),
  };
  // With their timeout: the view carries the permissions already cut while it lasts, and the
  // gateway redoes it when it ends (docs/04, timeouts).
  const member: MemberContext = {
    userId: userId.toString(),
    roles: data.roles
      .filter((role) => !role.isEveryone && ownRoleIds.has(role.id.toString()))
      .map(toRole),
    timedOutUntil: memberRecord.communicationDisabledUntil?.getTime() ?? null,
  };

  // Each channel inherits its category's overwrites, and its own ones win (docs/04,
  // category inheritance). A category has no parent: it goes without an inherited layer.
  // And if it's an open ticket, who opened it: a timed-out person can write in their own.
  const permissionsOf = (row: (typeof data.channels)[number]): bigint => {
    const ticket = data.tickets?.get(row.id.toString());
    const channel: ChannelContext = {
      overwrites: data.overwrites.get(row.id.toString()) ?? new Map(),
      parentOverwrites:
        row.parentId === null ? undefined : data.overwrites.get(row.parentId.toString()),
      ticketOpenedBy: ticket?.status === 'open' ? ticket.openedBy : null,
    };
    return computePermissions({ member, guild: guildContext, channel });
  };

  const withPermissions = data.channels.map((row) => ({
    row,
    permissions: permissionsOf(row),
  }));

  const visible = new Set(
    withPermissions
      .filter(
        ({ row, permissions }) =>
          row.type !== 'category' && has(permissions, Permission.VIEW_CHANNEL),
      )
      .map(({ row }) => row.id.toString()),
  );
  const categoriesWithContent = new Set(
    withPermissions
      .filter(({ row }) => visible.has(row.id.toString()) && row.parentId !== null)
      .map(({ row }) => row.parentId?.toString()),
  );

  // A thread is never in this list (`loadServers` doesn't bring them); the type says so.
  const channels: ServerChannel[] = withPermissions
    .filter(({ row, permissions }) =>
      row.type === 'category'
        ? has(permissions, Permission.VIEW_CHANNEL) || categoriesWithContent.has(row.id.toString())
        : visible.has(row.id.toString()),
    )
    .flatMap(({ row, permissions }) =>
      row.type === 'thread' ? [] : [{ row, permissions, type: row.type }],
    )
    .map(({ row, permissions, type }) => ({
      id: row.id.toString(),
      guildId,
      type,
      name: row.name,
      topic: row.topic,
      position: row.position,
      parentId: row.parentId?.toString() ?? null,
      lastMessageId: row.lastMessageId?.toString() ?? null,
      userLimit: row.type === 'voice' ? row.userLimit : null,
      // Slow mode, so the composer counts the wait (docs/02). A category has no conversation:
      // it doesn't carry it.
      ...(row.type === 'category' || row.rateLimitPerUser === 0
        ? {}
        : { rateLimitPerUser: row.rateLimitPerUser }),
      // The call status (docs/05), only if there is one: most channels don't have it.
      ...(row.type === 'voice' && row.voiceStatus !== null ? { voiceStatus: row.voiceStatus } : {}),
      permissions: permissions.toString(),
      // Who else sees it, for the member list (`whoSeesChannel`). Only for the channels this
      // person sees: nothing comes out of the rest.
      ...viewOverwritesOf(data.overwrites.get(row.id.toString())),
      // Its ticket, if it is one (docs/02, tickets): with it the list paints it as a ticket.
      ...ticketDe(data, row.id),
    }));

  return {
    id: guildId,
    name: data.guild.name ?? '',
    iconUrl: data.guild.iconUrl,
    bannerUrl: data.guild.bannerUrl,
    ownerId: data.guild.ownerId?.toString() ?? null,
    systemChannelId: data.guild.systemChannelId?.toString() ?? null,
    welcomeMessages: data.guild.welcomeMessages,
    memberCount: data.guild.memberCount,
    tier: data.guild.tier,
    tierExpiresAt: data.guild.tierExpiresAt?.toISOString() ?? null,
    overture: overtureOf(data.guild),
    ...securityOf(data.guild),
    permissions: computePermissions({ member, guild: guildContext }).toString(),
    channels,
    // The followed threads, of the channels they see: the view of a thread is its channel's.
    ...(followedThreads === undefined
      ? {}
      : {
          threads: followedThreads
            .filter(({ row }) => row.parentId !== null && visible.has(row.parentId.toString()))
            .map(({ row }) => toThread(row, true)),
        }),
    roles: [...data.roles]
      .sort((a, b) => b.position - a.position)
      .map((role) => ({
        id: role.id.toString(),
        guildId,
        name: role.name,
        color: role.color,
        permissions: role.permissions.toString(),
        position: role.position,
        hoist: role.hoist,
        mentionable: role.mentionable,
        isEveryone: role.isEveryone,
        // Only on a bot's managed role (0.0.25): the rest don't grow a byte.
        ...(role.applicationId === null ? {} : { applicationId: role.applicationId.toString() }),
      })),
    emojis: data.emojis.map((emoji) => ({
      id: emoji.id.toString(),
      name: emoji.name,
      animated: emoji.animated,
    })),
    stickers: (data.stickers ?? []).map((sticker) => ({
      id: sticker.id.toString(),
      name: sticker.name,
      emoji: sticker.emoji,
      animated: sticker.animated,
    })),
    me: {
      roleIds: [...memberRecord.roleIds],
      nickname: memberRecord.nickname,
      joinedAt: memberRecord.joinedAt.toISOString(),
      communicationDisabledUntil: memberRecord.communicationDisabledUntil?.toISOString() ?? null,
      // Only when off (R3): allowed is what a missing one means, and most never touch it.
      ...(memberRecord.allowDms === false ? { allowDms: false } : {}),
      // Your profile in this server (P3), only when there's one: the READY carries a `me` per
      // server and almost nobody has one. Missing is null, the global one (docs/03).
      ...(memberRecord.avatarUrl == null ? {} : { avatarUrl: memberRecord.avatarUrl }),
      ...(memberRecord.bannerUrl == null ? {} : { bannerUrl: memberRecord.bannerUrl }),
      ...(memberRecord.bio == null ? {} : { bio: memberRecord.bio }),
    },
  };
}

/** Shortcut for one server and one person: what the API uses when creating or joining. */
export async function serverFor(
  db: Database,
  guildId: bigint,
  userId: bigint,
): Promise<Server | null> {
  const [data, memberRecords] = await Promise.all([
    loadServers(db, [guildId]),
    loadMemberRecords(db, [guildId], [userId]),
  ]);

  const serverData = data.get(guildId.toString());
  const memberRecord = memberRecords.get(memberRecordKey(guildId, userId));
  if (!serverData || !memberRecord) return null;

  return serverViewFor(serverData, userId, memberRecord);
}
