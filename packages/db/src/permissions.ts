/**
 * Resolving permissions against the database.
 *
 * The algorithm lives in `@klang/shared` and is pure; this is what feeds it. It's in
 * `packages/db` and not in the API because the gateway needs it too —it filters the fanout by
 * `VIEW_CHANNEL`— and a package can't import from `apps/`. Having it twice
 * would be having two algorithms: the day one gets fixed, the other keeps under-filtering.
 */
import {
  MAX_OVERWRITES_PER_CHANNEL,
  computePermissions,
  isTimedOut,
  permissionsValidUntil,
  type ChannelContext,
  type VerificationSubject,
  type GuildContext,
  type MemberContext,
  type Overwrite,
  type Role,
} from '@klang/shared';
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

import type { Database } from './client.js';

import { schema } from './index.js';

export interface ResolveOptions {
  readonly userId: bigint;
  /** The guild, or the channel if the permissions **inside** a channel are wanted. */
  readonly guildId: bigint;
  readonly channelId?: bigint | undefined;
  /** Only in DMs: whether the viewer is blocked by the other person. */
  readonly blocked?: boolean | undefined;
}

export interface ResolvedPermissions {
  readonly permissions: bigint;
  readonly guild: GuildContext;
  readonly member: MemberContext;
}

/**
 * Fetches what's needed and computes.
 *
 * It's three queries at most, and in a DM or a group just one: there are no roles or
 * overwrites to fetch there, so they aren't even asked for.
 */
export async function resolvePermissions(
  db: Database,
  options: ResolveOptions,
): Promise<ResolvedPermissions | null> {
  const [[guild], [membership]] = await Promise.all([
    db
      .select({
        id: schema.guilds.id,
        type: schema.guilds.type,
        ownerId: schema.guilds.ownerId,
      })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, options.guildId))
      .limit(1),
    db
      .select({
        userId: schema.guildMembers.userId,
        communicationDisabledUntil: schema.guildMembers.communicationDisabledUntil,
      })
      .from(schema.guildMembers)
      .where(
        and(
          eq(schema.guildMembers.guildId, options.guildId),
          eq(schema.guildMembers.userId, options.userId),
        ),
      )
      .limit(1),
  ]);

  // Whoever isn't inside has no permissions, not even `@everyone`'s. Without this, someone
  // just kicked got the server's base permissions, and the gateway kept sending them what was
  // said in the public channels.
  if (!guild || !membership) return null;

  const userId = options.userId.toString();

  // In a DM or a group the table is fixed: being a member is all that's asked.
  if (guild.type !== 'server') {
    const guildContext: GuildContext = {
      type: guild.type,
      ownerId: guild.ownerId?.toString() ?? null,
      everyoneRole: { id: '0', permissions: 0n, position: 0 },
    };
    const member: MemberContext = { userId, roles: [] };

    return {
      permissions: computePermissions({
        member,
        guild: guildContext,
        ...(options.blocked === undefined ? {} : { blocked: options.blocked }),
      }),
      guild: guildContext,
      member,
    };
  }

  const [guildRoles, memberRoleRows] = await Promise.all([
    db
      .select({
        id: schema.roles.id,
        permissions: schema.roles.permissions,
        position: schema.roles.position,
        isEveryone: schema.roles.isEveryone,
      })
      .from(schema.roles)
      .where(eq(schema.roles.guildId, options.guildId))
      .limit(500),
    db
      .select({ roleId: schema.memberRoles.roleId })
      .from(schema.memberRoles)
      .where(
        and(
          eq(schema.memberRoles.guildId, options.guildId),
          eq(schema.memberRoles.userId, options.userId),
        ),
      )
      .limit(500),
  ]);

  const everyone = guildRoles.find((role) => role.isEveryone);
  // A server without @everyone is corrupt: it's treated as "you can do nothing" instead of
  // making up a permissive role, which would be opening it wide because of a bug of ours.
  if (!everyone) return null;

  const ownRoleIds = new Set(memberRoleRows.map((row) => row.roleId.toString()));
  const toRole = (row: (typeof guildRoles)[number]): Role => ({
    id: row.id.toString(),
    permissions: row.permissions,
    position: row.position,
  });

  const guildContext: GuildContext = {
    type: 'server',
    ownerId: guild.ownerId?.toString() ?? null,
    everyoneRole: toRole(everyone),
  };

  const member: MemberContext = {
    userId,
    roles: guildRoles
      .filter((role) => !role.isEveryone && ownRoleIds.has(role.id.toString()))
      .map(toRole),
    // The timeout (docs/04, timeouts): it comes from the same member row.
    timedOutUntil: membership.communicationDisabledUntil?.getTime() ?? null,
  };

  // Whose the channel's ticket is, only if needed: a timed-out person's own open ticket lets
  // them write (docs/04, timeouts). For everyone else nothing changes and it isn't asked.
  const channel =
    options.channelId === undefined
      ? undefined
      : await channelContextOf(db, options.channelId, { withTicket: isTimedOut(member) });

  return {
    permissions: computePermissions({
      member,
      guild: guildContext,
      ...(channel === undefined ? {} : { channel }),
    }),
    guild: guildContext,
    member,
  };
}

/**
 * What someone with only `@everyone` can do in a server channel: whoever just joined with an
 * invite. Used to decide what is shown of a channel to someone not yet inside (the view of an
 * invite to a voice channel): if `@everyone` doesn't see it, it's private and not even its
 * name is said.
 *
 * With the same algorithm (`computePermissions`), without roles and without being the owner.
 * Outside a server, or in one without `@everyone`, 0.
 */
export async function everyonePermissionsIn(
  db: Database,
  options: { readonly guildId: bigint; readonly channelId: bigint },
): Promise<bigint> {
  const [[guild], [everyone]] = await Promise.all([
    db
      .select({ type: schema.guilds.type })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, options.guildId))
      .limit(1),
    db
      .select({
        id: schema.roles.id,
        permissions: schema.roles.permissions,
        position: schema.roles.position,
      })
      .from(schema.roles)
      .where(and(eq(schema.roles.guildId, options.guildId), eq(schema.roles.isEveryone, true)))
      .limit(1),
  ]);
  if (guild?.type !== 'server' || !everyone) return 0n;

  return computePermissions({
    // Nobody real: 0 is the id of no owner and no overwrite.
    member: { userId: '0', roles: [] },
    guild: {
      type: 'server',
      ownerId: null,
      everyoneRole: {
        id: everyone.id.toString(),
        permissions: everyone.permissions,
        position: everyone.position,
      },
    },
    channel: await channelContextOf(db, options.channelId),
  });
}

/**
 * Several people's permissions in the same channel, at once.
 *
 * It's what the fanout needs: a message arrives and it has to be decided, for each connected
 * person, whether they can see it. Asking one by one would be a query per person and per
 * message; this way it's four for the whole channel, and the result is cached.
 */
export async function resolveForMany(
  db: Database,
  options: { guildId: bigint; channelId: bigint; userIds: readonly bigint[] },
): Promise<Map<string, bigint>> {
  const withValidity = await resolveForManyWithValidity(db, options);
  return new Map([...withValidity].map(([userId, entry]) => [userId, entry.permissions]));
}

/** Someone's permissions and until when they stay valid without anything changing (`vigenteHasta`). */
export interface PermissionsWithValidity {
  readonly permissions: bigint;
  /** The end of their timeout if timed out (ms), or `null`: until something invalidates it. */
  readonly validUntil: number | null;
}

/**
 * `resolveForMany` also saying until when each result is valid: what a cache needs so as not
 * to keep someone's timeout beyond its end (docs/04, cache).
 */
export async function resolveForManyWithValidity(
  db: Database,
  options: { guildId: bigint; channelId: bigint; userIds: readonly bigint[] },
): Promise<Map<string, PermissionsWithValidity>> {
  const result = new Map<string, PermissionsWithValidity>();
  if (options.userIds.length === 0) return result;

  const [[guild], members] = await Promise.all([
    db
      .select({ type: schema.guilds.type, ownerId: schema.guilds.ownerId })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, options.guildId))
      .limit(1),
    db
      .select({
        userId: schema.guildMembers.userId,
        communicationDisabledUntil: schema.guildMembers.communicationDisabledUntil,
      })
      .from(schema.guildMembers)
      .where(
        and(
          eq(schema.guildMembers.guildId, options.guildId),
          inArray(schema.guildMembers.userId, [...options.userIds]),
        ),
      )
      .limit(options.userIds.length),
  ]);

  if (!guild) return result;

  // Whoever isn't inside stays at 0, and not with `@everyone`'s permissions.
  const insideIds = new Set(members.map((row) => row.userId.toString()));
  const timeouts = new Map(
    members.map((row) => [
      row.userId.toString(),
      row.communicationDisabledUntil?.getTime() ?? null,
    ]),
  );
  const now = Date.now();
  for (const userId of options.userIds) {
    result.set(userId.toString(), { permissions: 0n, validUntil: null });
  }
  const userIds = options.userIds.filter((id) => insideIds.has(id.toString()));
  if (userIds.length === 0) return result;

  if (guild.type !== 'server') {
    const guildContext: GuildContext = {
      type: guild.type,
      ownerId: guild.ownerId?.toString() ?? null,
      everyoneRole: { id: '0', permissions: 0n, position: 0 },
    };

    for (const userId of userIds) {
      result.set(userId.toString(), {
        permissions: computePermissions({
          member: { userId: userId.toString(), roles: [] },
          guild: guildContext,
        }),
        validUntil: null,
      });
    }
    return result;
  }

  const [guildRoles, assignments, channel] = await Promise.all([
    db
      .select({
        id: schema.roles.id,
        permissions: schema.roles.permissions,
        position: schema.roles.position,
        isEveryone: schema.roles.isEveryone,
      })
      .from(schema.roles)
      .where(eq(schema.roles.guildId, options.guildId))
      .limit(500),
    db
      .select({ userId: schema.memberRoles.userId, roleId: schema.memberRoles.roleId })
      .from(schema.memberRoles)
      .where(
        and(
          eq(schema.memberRoles.guildId, options.guildId),
          inArray(schema.memberRoles.userId, [...userIds]),
        ),
      )
      .limit(5000),
    // The channel's ticket, only if someone is timed out (docs/04, timeouts).
    channelContextOf(db, options.channelId, {
      withTicket: userIds.some((id) =>
        isTimedOut({ timedOutUntil: timeouts.get(id.toString()) }, now),
      ),
    }),
  ]);

  const everyone = guildRoles.find((role) => role.isEveryone);
  if (!everyone) return result;

  const toRole = (row: (typeof guildRoles)[number]): Role => ({
    id: row.id.toString(),
    permissions: row.permissions,
    position: row.position,
  });

  const byId = new Map(guildRoles.map((role) => [role.id.toString(), role]));
  const byUser = new Map<string, string[]>();
  for (const row of assignments) {
    const key = row.userId.toString();
    byUser.set(key, [...(byUser.get(key) ?? []), row.roleId.toString()]);
  }

  const guildContext: GuildContext = {
    type: 'server',
    ownerId: guild.ownerId?.toString() ?? null,
    everyoneRole: toRole(everyone),
  };

  for (const userId of userIds) {
    const key = userId.toString();
    const roles = (byUser.get(key) ?? []).flatMap((id) => {
      const role = byId.get(id);
      // @everyone already comes in through the guild context: adding it again as a member
      // role wouldn't change the result, but it would change what's read when debugging.
      return role === undefined || role.isEveryone ? [] : [toRole(role)];
    });

    const member: MemberContext = {
      userId: key,
      roles,
      timedOutUntil: timeouts.get(key) ?? null,
    };
    result.set(key, {
      permissions: computePermissions({ member, guild: guildContext, channel, now }),
      validUntil: permissionsValidUntil(member, now),
    });
  }

  return result;
}

/**
 * A channel's overwrites and its category's, in a single query (and the ticket, if asked for,
 * in another one at the same time).
 *
 * Channels inherit from their category and the channel's win (docs/04, category
 * inheritance). The category is taken from the channel itself with a subquery, so moving a
 * channel to another category takes effect as soon as `parent_id` is written: there's no copy
 * to keep up to date, only the cache to invalidate.
 *
 * With `withTicket`, also and at the same time, who opened the channel's ticket if it's an
 * open one (`ticketOpenedBy`): it's what lets a timed-out person write in their own (docs/04,
 * timeouts). Only those resolving someone timed out ask for it, so it costs the rest nothing.
 *
 * A **thread** (docs/02 and docs/04, threads) has no overwrites of its own and doesn't inherit
 * like a channel in a category: its permissions are its parent channel's. So for a thread the
 * context is its parent's (the parent's overwrites, then its category's), plus `thread` with
 * whether it's locked, which `computePermissions` applies at the end (`threadPermissions`).
 * Which channel's overwrites count comes from the same subqueries: there's no extra round trip.
 *
 * It goes through the primary key `(channel_id, target_id)` of `channel_overwrites`, that of
 * `channels` and, the ticket, through the unique index `tickets (channel_id)`.
 */
export async function channelContextOf(
  db: Database,
  channelId: bigint,
  opts: { readonly withTicket?: boolean } = {},
): Promise<ChannelContext> {
  const c = schema.channels;
  const parent = alias(schema.channels, 'parent');
  // The channel whose overwrites count: the channel itself or, in a thread, its parent.
  const own = db
    .select({ id: sql<bigint>`case when ${c.type} = 'thread' then ${c.parentId} else ${c.id} end` })
    .from(c)
    .where(eq(c.id, channelId));
  // And its category: the channel's `parent_id` or, in a thread, its parent's.
  const category = db
    .select({
      id: sql<bigint>`case when ${c.type} = 'thread' then ${parent.parentId} else ${c.parentId} end`,
    })
    .from(c)
    .leftJoin(parent, and(eq(c.type, 'thread'), eq(parent.id, c.parentId)))
    .where(eq(c.id, channelId));
  const [[target], rows, ticket] = await Promise.all([
    db
      .select({ type: c.type, locked: c.locked, parentId: c.parentId })
      .from(c)
      .where(eq(c.id, channelId))
      .limit(1),
    db
      .select({
        channelId: schema.channelOverwrites.channelId,
        targetId: schema.channelOverwrites.targetId,
        allow: schema.channelOverwrites.allow,
        deny: schema.channelOverwrites.deny,
      })
      .from(schema.channelOverwrites)
      .where(
        or(
          inArray(schema.channelOverwrites.channelId, own),
          inArray(schema.channelOverwrites.channelId, category),
        ),
      )
      // At most `MAX_OVERWRITES_PER_CHANNEL` per channel (the route caps them), in two
      // channels: all of them fit. In order, so that it's always the same ones.
      .orderBy(schema.channelOverwrites.channelId, schema.channelOverwrites.targetId)
      .limit(2 * MAX_OVERWRITES_PER_CHANNEL),
    opts.withTicket === true
      ? db
          .select({ openedBy: schema.tickets.openedBy })
          .from(schema.tickets)
          .where(and(inArray(schema.tickets.channelId, own), eq(schema.tickets.status, 'open')))
          .limit(1)
      : Promise.resolve([]),
  ]);

  const isThread = target?.type === 'thread';
  const ownId = isThread ? target.parentId : channelId;
  const ownOverwrites = new Map<string, Overwrite>();
  const fromCategory = new Map<string, Overwrite>();
  for (const row of rows) {
    const layer = row.channelId === ownId ? ownOverwrites : fromCategory;
    layer.set(row.targetId.toString(), { allow: row.allow, deny: row.deny });
  }

  return {
    overwrites: ownOverwrites,
    parentOverwrites: fromCategory,
    ticketOpenedBy: ticket[0]?.openedBy?.toString() ?? null,
    ...(isThread ? { thread: { locked: target.locked } } : {}),
  };
}

/** A role as it comes out of `resolveChannelAccess` (bigints as text: JSON doesn't know them). */
interface RoleJson {
  readonly id: string;
  readonly permissions: string;
  readonly position: number;
  readonly isEveryone: boolean;
}

interface OverwriteJson {
  readonly channelId: string;
  readonly targetId: string;
  readonly allow: string;
  readonly deny: string;
}

export interface ResolvedChannelAccess {
  readonly channel: typeof schema.channels.$inferSelect;
  /**
   * Only if the channel is a thread (docs/02, threads): the channel it hangs from, whose
   * permissions, slowmode and AutoMod exemptions the thread uses. `null` everywhere else.
   */
  readonly parent: typeof schema.channels.$inferSelect | null;
  /**
   * The permissions inside the channel, or `null` if they have none: not a member, or the
   * server lacks `@everyone` (corrupt: nothing is made up). In a DM, **without** counting
   * whether it's closed: the caller decides that (`blocked`, with `permissionsWhenBlocked`).
   */
  readonly resolved: ResolvedPermissions | null;
  /** In a DM, the other person; otherwise, `null`. */
  readonly otherDmMember: bigint | null;
  /**
   * In a DM, whether either of the two has it closed (`guild_members.closed_at`, docs/02,
   * closing a DM): a message sent reopens it. Outside a DM, always `false`.
   */
  readonly closedBySomeone: boolean;
  /**
   * Klang 0.0.28 (R2, docs/02, "Perfil y privacidad"): in a DM, whether it's in **this person's**
   * message requests (their row's `request_since`). A message they send accepts it. Through the
   * `guild_members` key, in the same query as `closedBySomeone`. Outside a DM, always `false`.
   */
  readonly inOwnRequests: boolean;
  /**
   * What's needed to check the server's verification level (docs/04, verification
   * level): the level, the account and since when they're inside. `null` outside a
   * server, in one without a level or if not a member: there's nothing to check.
   */
  readonly verification: VerificationSubject | null;
}

/** The account and membership data `resolveChannelAccess` brings if the server has a level. */
interface VerificationJson {
  readonly anonymous: boolean;
  readonly emailVerified: boolean;
  readonly accountCreatedAt: string;
  readonly memberSince: string | null;
}

/**
 * Everything needed to decide whether someone can do something in a channel, **in a single
 * query**: the channel, its server, whether they're a member, `@everyone` and their roles, the
 * channel's and its category's overwrites and, in a DM, who the other person is.
 *
 * It's `resolvePermissions` with `channelId` plus what the API used to ask separately (the
 * channel, the membership, the type and the DM members): they were six consecutive round trips
 * to Postgres, and at 6 ms each they were noticeable on every message (docs/01, a message's
 * path). The calculation is the same, `computePermissions`, with the same data; the
 * tests compare both functions.
 *
 * The subqueries go with `sql` because Drizzle has neither `json_agg` nor scalar subqueries in
 * `select`; the tables and columns are the schema's. Indexes: the keys of `channels` and
 * `guilds`, that of `guild_members (guild_id, user_id)`, that of `member_roles` (starts with
 * guild_id, user_id), `roles` by `guild_id`, that of `channel_overwrites` and the unique one of
 * `tickets (channel_id)` (if it's their open ticket: what lets a timed-out person write in
 * their own, docs/04, timeouts). Roles and overwrites, capped (500 and 1000), as in
 * `resolvePermissions`.
 *
 * `null` if the channel doesn't exist.
 */
export async function resolveChannelAccess(
  db: Database,
  options: { readonly channelId: bigint; readonly userId: bigint },
): Promise<ResolvedChannelAccess | null> {
  const c = schema.channels;
  const g = schema.guilds;
  const gm = schema.guildMembers;
  const r = schema.roles;
  const mr = schema.memberRoles;
  const o = schema.channelOverwrites;
  const t = schema.tickets;
  const u = schema.users;
  // In a thread, its parent channel (docs/04, threads): the permissions are computed on it.
  const p = alias(schema.channels, 'parent');
  const { userId } = options;
  // The channel whose overwrites, and whose category's, count: the parent in a thread.
  const ownId = sql`coalesce(${p.id}, ${c.id})`;
  const categoryId = sql`(case when ${p.id} is null then ${c.parentId} else ${p.parentId} end)`;

  const [row] = await db
    .select({
      channel: c,
      parent: p,
      guildType: g.type,
      ownerId: g.ownerId,
      isMember: sql<boolean>`exists (select 1 from ${gm} where ${gm.guildId} = ${c.guildId} and ${gm.userId} = ${userId})`,
      // Until when they're timed out (docs/04, timeouts), in ms and as text: a bigint inside
      // `sql` arrives as text and this way the type doesn't have to be guessed.
      timedOutUntilMs: sql<
        string | null
      >`(select (extract(epoch from ${gm.communicationDisabledUntil}) * 1000)::bigint::text
        from ${gm} where ${gm.guildId} = ${c.guildId} and ${gm.userId} = ${userId} limit 1)`,
      // @everyone and the person's roles, nothing else: it's what the calculation uses.
      roles: sql<RoleJson[] | null>`(select json_agg(item) from (
        select json_build_object(
          'id', ${r.id}::text, 'permissions', ${r.permissions}::text,
          'position', ${r.position}, 'isEveryone', ${r.isEveryone}
        ) as item
        from ${r}
        where ${r.guildId} = ${c.guildId}
          and ${g.type} = 'server'
          and (${r.isEveryone} or ${r.id} in (
            select ${mr.roleId} from ${mr}
            where ${mr.guildId} = ${c.guildId} and ${mr.userId} = ${userId}
            limit 500
          ))
        limit 500
      ) as member_roles)`,
      overwrites: sql<OverwriteJson[] | null>`(select json_agg(item) from (
        select json_build_object(
          'channelId', ${o.channelId}::text, 'targetId', ${o.targetId}::text,
          'allow', ${o.allow}::text, 'deny', ${o.deny}::text
        ) as item
        from ${o}
        where ${g.type} = 'server' and (${o.channelId} = ${ownId} or ${o.channelId} = ${categoryId})
          -- Only the ones the calculation uses: @everyone's, the person's roles' and their own.
          -- Before, the first thousand of the channel came, in no order, and a channel with more
          -- could leave out the one that denied this person something (docs/09, 0.0.22).
          and (${o.targetId} = ${userId}
            or ${o.targetId} in (select ${r.id} from ${r}
              where ${r.guildId} = ${c.guildId} and ${r.isEveryone} limit 1)
            or ${o.targetId} in (select ${mr.roleId} from ${mr}
              where ${mr.guildId} = ${c.guildId} and ${mr.userId} = ${userId} limit 500))
        order by ${o.channelId}, ${o.targetId}
        limit 1000
      ) as channel_overwrites)`,
      otherDmUserId: sql<string | null>`(select ${gm.userId}::text from ${gm}
        where ${g.type} = 'dm' and ${gm.guildId} = ${c.guildId} and ${gm.userId} <> ${userId}
        limit 1)`,
      // Whether either of the two has the DM closed (docs/02, closing a DM), through the
      // `guild_members` key: it's what tells on sending whether to reopen it, with no other query.
      closedBySomeone: sql<boolean>`exists (select 1 from ${gm}
        where ${g.type} = 'dm' and ${gm.guildId} = ${c.guildId} and ${gm.closedAt} is not null)`,
      // Whether it's in this person's message requests (Klang 0.0.28, R2): their message
      // accepts it. The same key, in the same query: sending a DM asks nothing more (docs/01).
      inOwnRequests: sql<boolean>`exists (select 1 from ${gm}
        where ${g.type} = 'dm' and ${gm.guildId} = ${c.guildId} and ${gm.userId} = ${userId}
          and ${gm.requestSince} is not null)`,
      // Whether the channel is an open ticket this person opened (docs/04, timeouts): it
      // lets a timed-out person write in their own. Through the unique index `tickets (channel_id)`.
      inOwnOpenTicket: sql<boolean>`exists (select 1 from ${t}
        where ${g.type} = 'server' and ${t.channelId} = ${ownId} and ${t.status} = 'open'
          and ${t.openedBy} = ${userId})`,
      // The verification level (docs/04, verification level) comes from the server row,
      // which is already there; and only if it has one, the account (through the `users` key)
      // and since when they're inside (through the `guild_members` one). Without a level, not asked.
      verificationLevel: g.verificationLevel,
      verificationJson: sql<VerificationJson | null>`(select json_build_object(
          'anonymous', ${u.isAnonymous}, 'emailVerified', ${u.emailVerified},
          'accountCreatedAt', (extract(epoch from ${u.createdAt}) * 1000)::bigint::text,
          'memberSince', (select (extract(epoch from ${gm.joinedAt}) * 1000)::bigint::text
            from ${gm} where ${gm.guildId} = ${c.guildId} and ${gm.userId} = ${userId} limit 1)
        )
        from ${u}
        where ${g.type} = 'server' and ${g.verificationLevel} <> 'none' and ${u.id} = ${userId}
        limit 1)`,
    })
    .from(c)
    .innerJoin(g, eq(g.id, c.guildId))
    .leftJoin(p, and(eq(c.type, 'thread'), eq(p.id, c.parentId)))
    .where(eq(c.id, options.channelId))
    .limit(1);

  if (!row) return null;
  // A thread whose channel is gone doesn't exist (deleting a channel deletes its threads; this
  // is the safety net): without its parent there are no permissions to take from.
  if (row.channel.type === 'thread' && row.parent === null) return null;
  const parent = row.parent;
  const otherDmMember = row.otherDmUserId === null ? null : BigInt(row.otherDmUserId);
  const closedBySomeone = row.closedBySomeone;
  const inOwnRequests = row.inOwnRequests;
  const raw = row.verificationJson;
  const verification: VerificationSubject | null =
    raw?.memberSince == null
      ? null
      : {
          level: row.verificationLevel,
          anonymous: raw.anonymous,
          emailVerified: raw.emailVerified,
          accountCreatedAt: Number(raw.accountCreatedAt),
          memberSince: Number(raw.memberSince),
        };
  if (!row.isMember) {
    return {
      channel: row.channel,
      parent,
      resolved: null,
      otherDmMember,
      closedBySomeone,
      inOwnRequests,
      verification,
    };
  }

  const userIdText = userId.toString();
  const ownerId = row.ownerId?.toString() ?? null;

  // In a DM or a group, the fixed table (as in `resolvePermissions`).
  if (row.guildType !== 'server') {
    const guild: GuildContext = {
      type: row.guildType,
      ownerId,
      everyoneRole: { id: '0', permissions: 0n, position: 0 },
    };
    const member: MemberContext = { userId: userIdText, roles: [] };
    return {
      channel: row.channel,
      parent,
      resolved: { permissions: computePermissions({ member, guild }), guild, member },
      otherDmMember,
      closedBySomeone,
      inOwnRequests,
      verification,
    };
  }

  const roles = row.roles ?? [];
  const toRole = (role: RoleJson): Role => ({
    id: role.id,
    permissions: BigInt(role.permissions),
    position: role.position,
  });
  const everyone = roles.find((role) => role.isEveryone);
  // Without @everyone the server is corrupt: nothing, as in `resolvePermissions`.
  if (!everyone) {
    return {
      channel: row.channel,
      parent,
      resolved: null,
      otherDmMember,
      closedBySomeone,
      inOwnRequests,
      verification,
    };
  }

  const guild: GuildContext = { type: 'server', ownerId, everyoneRole: toRole(everyone) };
  const member: MemberContext = {
    userId: userIdText,
    roles: roles.filter((role) => !role.isEveryone).map(toRole),
    timedOutUntil: row.timedOutUntilMs === null ? null : Number(row.timedOutUntilMs),
  };

  const own = new Map<string, Overwrite>();
  const fromCategory = new Map<string, Overwrite>();
  const ownIdText = (parent?.id ?? options.channelId).toString();
  for (const ow of row.overwrites ?? []) {
    const target = ow.channelId === ownIdText ? own : fromCategory;
    target.set(ow.targetId, { allow: BigInt(ow.allow), deny: BigInt(ow.deny) });
  }

  return {
    channel: row.channel,
    parent,
    resolved: {
      permissions: computePermissions({
        member,
        guild,
        channel: {
          overwrites: own,
          parentOverwrites: fromCategory,
          ticketOpenedBy: row.inOwnOpenTicket ? userIdText : null,
          ...(row.channel.type === 'thread' ? { thread: { locked: row.channel.locked } } : {}),
        },
      }),
      guild,
      member,
    },
    otherDmMember,
    closedBySomeone,
    inOwnRequests,
    verification,
  };
}

/**
 * The permissions of an already resolved access, with the DM closed (`blocked`): the same
 * calculation as `resolvePermissions` with `blocked: true`.
 */
export function permissionsWhenBlocked(resolved: ResolvedPermissions): bigint {
  return computePermissions({ member: resolved.member, guild: resolved.guild, blocked: true });
}
