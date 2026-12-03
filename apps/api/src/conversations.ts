/**
 * DMs and groups.
 *
 * There's no separate table for this: a DM is a `guild` of type `dm` with two members
 * and a channel, and a group is one of type `group` (docs/02). Thanks to that, the
 * message pipeline that comes after is the same for the three kinds of container.
 */
import { and, asc, eq, inArray, isNotNull, isNull, ne, schema, sql } from '@klang/db';
import { ErrorCode, GROUP_MAX_MEMBERS, generate } from '@klang/shared';

import { db } from './db.js';
import { dmClosedError, newDmDecision } from './dm-privacy.js';
import { ApiError } from './errors.js';
import { requireChannelAccess } from './permissions.js';
import { areFriends, isBlocked } from './relationships.js';
import { assertNotLimited, type AccountState } from './validity.js';

export interface Conversation {
  readonly guildId: bigint;
  readonly channelId: bigint;
  readonly type: 'dm' | 'group';
  readonly name: string | null;
  readonly iconUrl: string | null;
  /**
   * Only groups have an owner. If they leave, it passes to whoever has been inside the
   * longest; with nobody inside, it's left without one (docs/02, group owner).
   */
  readonly ownerId: bigint | null;
  /** In join order: the order of `recipients` comes from it (docs/03). */
  readonly memberIds: readonly bigint[];
  /** The latest message, when known: it places the conversation in the list on return. */
  readonly lastMessageId?: bigint | null;
  /**
   * Klang 0.0.28 (R2): in a DM, whose message requests it's in and since when, for the members
   * this is known of (docs/02, `request_since`). Each one's payload carries only their own
   * (`requestSince`); whoever isn't here, nothing (their list as it was).
   */
  readonly requests?: ReadonlyMap<bigint, Date> | undefined;
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * A guild's member ids, in join order (and, on a tie, by id): it's the order of
 * `recipients`, and in a group the first one is who inherits if the owner leaves. The
 * gateway needs them for the fanout.
 */
export async function memberIdsOf(guildId: bigint): Promise<bigint[]> {
  const rows = await db
    .select({ userId: schema.guildMembers.userId })
    .from(schema.guildMembers)
    .where(eq(schema.guildMembers.guildId, guildId))
    .orderBy(asc(schema.guildMembers.joinedAt), asc(schema.guildMembers.userId))
    .limit(GROUP_MAX_MEMBERS * 10);

  return rows.map((row) => row.userId);
}

/**
 * Finds the DM that already exists between two users. A pair can only have one.
 *
 * With `a`'s message request on it (Klang 0.0.28, R2), in the same query: a scalar subquery by
 * the `guild_members` key.
 */
export async function findDirectMessage(a: bigint, b: bigint): Promise<Conversation | null> {
  const gm = schema.guildMembers;
  const mine = db.select({ guildId: gm.guildId }).from(gm).where(eq(gm.userId, a));

  const rows = await db
    .select({
      guild: schema.guilds,
      channel: schema.channels,
      // In ms and as text, like the access's: a value inside `sql` comes as the driver gives it.
      requestSinceMs: sql<
        string | null
      >`(select (extract(epoch from ${gm.requestSince}) * 1000)::bigint::text
        from ${gm} where ${gm.guildId} = ${schema.guilds.id} and ${gm.userId} = ${a})`,
    })
    .from(schema.guilds)
    .innerJoin(gm, eq(gm.guildId, schema.guilds.id))
    .innerJoin(
      schema.channels,
      // DMs have no threads; the condition is what lets the join use the partial index.
      and(eq(schema.channels.guildId, schema.guilds.id), ne(schema.channels.type, 'thread')),
    )
    .where(and(eq(schema.guilds.type, 'dm'), eq(gm.userId, b), inArray(schema.guilds.id, mine)))
    .limit(1);

  const found = rows[0];
  if (!found) return null;

  return {
    guildId: found.guild.id,
    channelId: found.channel.id,
    type: 'dm',
    name: null,
    iconUrl: null,
    ownerId: null,
    memberIds: [a, b],
    lastMessageId: found.channel.lastMessageId,
    requests:
      found.requestSinceMs === null
        ? undefined
        : new Map([[a, new Date(Number(found.requestSinceMs))]]),
  };
}

/**
 * Returns the DM with that user, creating it if it's the first message.
 *
 * The guild isn't created on becoming friends but on talking for the first time:
 * otherwise, anyone would pile up hundreds of empty conversations.
 *
 * Opening a new one depends on what the other user chose in "Who can send you direct
 * messages" (docs/02). One that already exists is always returned, except with a
 * block: whether one can write in it is decided by each message (`requireChannelAccess`).
 * A `direct_messages` limit (docs/02, limiting features) refuses it before anything else, with
 * the account state the caller's session already has: it's a parameter, not a route check, so
 * no new way of opening a DM can forget it (docs/09, the 0.0.22 review).
 * `beforeCreate` runs right before creating one: it's where the route sets its limit, so
 * whoever just goes back to a conversation they already had spends nothing.
 *
 * Going back to one you had closed reopens it for you (docs/02, closing a DM), and only
 * for you: the other user, if they also have it closed, gets it back when someone writes.
 * `isNew` says whom it has to be told to: if it was just born, to both.
 *
 * Message requests (Klang 0.0.28, R2; docs/02, `request_since`): a new DM from someone who isn't
 * the other's friend is born in the other's requests when `dmGoesToRequests` says so, with
 * their row inserted like that (no query more: it's the same `INSERT`). Born, not "on the first
 * message": that way an empty DM opened by a stranger never shows in their list, and sending
 * stays as it was. The web shows a request only once it has a message. Opening yourself an empty
 * one that is in your requests (they opened it and never wrote) takes it out: you're the one
 * starting the conversation.
 */
export async function findOrCreateDirectMessage(
  userId: bigint,
  otherId: bigint,
  account: Pick<AccountState, 'limits'>,
  beforeCreate?: () => Promise<void>,
): Promise<Conversation & { readonly isNew: boolean }> {
  assertNotLimited(account, 'direct_messages');
  if (userId === otherId) throw new ApiError(ErrorCode.CANNOT_ADD_SELF, 400);

  const { reason, toRequests } = await newDmDecision(userId, otherId);
  if (reason === 'blocked') throw dmClosedError(reason);

  const existing = await findDirectMessage(userId, otherId);
  if (existing) {
    // An empty one in your requests stops being one when you open it yourself.
    const leavesRequests = existing.lastMessageId === null && existing.requests !== undefined;
    // One update by the key, which touches nothing if it was already open (and not leaving).
    await db
      .update(schema.guildMembers)
      .set(leavesRequests ? { closedAt: null, requestSince: null } : { closedAt: null })
      .where(
        and(
          eq(schema.guildMembers.guildId, existing.guildId),
          eq(schema.guildMembers.userId, userId),
          leavesRequests ? undefined : isNotNull(schema.guildMembers.closedAt),
        ),
      );
    return { ...existing, ...(leavesRequests ? { requests: undefined } : {}), isNew: false };
  }

  if (reason !== null) throw dmClosedError(reason);
  await beforeCreate?.();

  const guildId = generate();
  const channelId = generate();

  // Two requests opening the same DM at once (a bot running twice, two tabs) both missed
  // `existing` above and created two conversations for one pair. A transaction-level advisory
  // lock per pair serializes them, and the second finds the first's once it gets the lock. Raw
  // SQL because Drizzle has no builder for `pg_advisory_xact_lock` (like platform.ts).
  const [low, high] = userId < otherId ? [userId, otherId] : [otherId, userId];
  const requestSince = toRequests ? new Date() : null;
  const raced = await db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`dm:${low.toString()}:${high.toString()}`}))`,
    );
    const already = await findDirectMessage(userId, otherId);
    if (already) return already;
    await tx.insert(schema.guilds).values({ id: guildId, type: 'dm' });
    await tx.insert(schema.guildMembers).values([
      { guildId, userId },
      { guildId, userId: otherId, requestSince },
    ]);
    await tx.insert(schema.channels).values({ id: channelId, guildId, type: 'text', name: 'dm' });
    return null;
  });
  if (raced) return { ...raced, isNew: false };

  return {
    guildId,
    channelId,
    type: 'dm',
    name: null,
    iconUrl: null,
    ownerId: null,
    memberIds: [userId, otherId],
    lastMessageId: null,
    requests: requestSince === null ? undefined : new Map([[otherId, requestSince]]),
    isNew: true,
  };
}

/**
 * A bot is never in a group (0.0.25, docs/02 "DMs de bots"): 400. One read for all of them; a
 * bot has no friends, so the friendship check would stop it too, but this says it plainly.
 */
async function assertNoBots(userIds: readonly bigint[]): Promise<void> {
  if (userIds.length === 0) return;
  const [bot] = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(and(inArray(schema.users.id, [...userIds]), eq(schema.users.bot, true)))
    .limit(1);
  if (bot) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, { recipients: 'A bot can’t be in a group.' });
  }
}

/**
 * A group of up to ten people, with an owner (docs/00 and docs/02).
 *
 * Only with friends, whatever "Who can send you direct messages" says: someone else
 * puts you in a group, and that setting is about who writes to you (docs/02).
 */
export async function createGroup(
  ownerId: bigint,
  recipientIds: readonly bigint[],
  name: string | null,
): Promise<Conversation> {
  const members = [...new Set([ownerId, ...recipientIds])];
  if (members.length > GROUP_MAX_MEMBERS) throw new ApiError(ErrorCode.GROUP_TOO_LARGE, 400);
  if (members.length < 2) throw new ApiError(ErrorCode.INVALID_BODY, 400);

  await assertNoBots(members);
  for (const member of members) {
    if (member === ownerId) continue;
    if (await isBlocked(ownerId, member)) throw new ApiError(ErrorCode.BLOCKED_BY_USER, 403);
    if (!(await areFriends(ownerId, member))) throw new ApiError(ErrorCode.NOT_FRIENDS, 403);
  }

  const guildId = generate();
  const channelId = generate();

  await db.transaction(async (tx) => {
    await tx.insert(schema.guilds).values({ id: guildId, type: 'group', name, ownerId });
    await tx.insert(schema.guildMembers).values(members.map((userId) => ({ guildId, userId })));
    await tx
      .insert(schema.channels)
      .values({ id: channelId, guildId, type: 'text', name: name ?? 'group' });
  });

  return { guildId, channelId, type: 'group', name, iconUrl: null, ownerId, memberIds: members };
}

/**
 * Checks that the channel belongs to a group and that the caller is inside.
 *
 * A DM isn't renamed nor are people added to it: to talk with a third person you make a
 * group. It also returns the owner, who is the one who can kick someone.
 */
async function requireGroup(
  channelId: bigint,
  userId: bigint,
): Promise<{ guildId: bigint; ownerId: bigint | null }> {
  const { guildId } = await requireChannelAccess(channelId, userId);

  const [guild] = await db
    .select({ type: schema.guilds.type, ownerId: schema.guilds.ownerId })
    .from(schema.guilds)
    .where(eq(schema.guilds.id, guildId))
    .limit(1);

  if (guild?.type !== 'group') throw new ApiError(ErrorCode.MISSING_ACCESS, 403);

  return { guildId, ownerId: guild.ownerId };
}

/**
 * Renames a group or removes its name.
 *
 * Anyone inside can do it, like in the rest of apps of this kind: they're groups of
 * friends, not servers with a hierarchy. The channel carries the same name as the group
 * so both views say the same thing.
 */
export async function renameGroup(
  channelId: bigint,
  userId: bigint,
  name: string | null,
): Promise<Conversation> {
  const { guildId } = await requireGroup(channelId, userId);

  await db.transaction(async (tx) => {
    await tx.update(schema.guilds).set({ name }).where(eq(schema.guilds.id, guildId));
    await tx
      .update(schema.channels)
      .set({ name: name ?? 'group' })
      .where(eq(schema.channels.id, channelId));
  });

  return describeGuild(guildId, channelId);
}

/** Adds someone to the group. They have to be a friend of whoever adds them. */
export async function addGroupRecipient(
  channelId: bigint,
  actorId: bigint,
  targetId: bigint,
): Promise<Conversation> {
  if (actorId === targetId) throw new ApiError(ErrorCode.CANNOT_ADD_SELF, 400);

  const { guildId } = await requireGroup(channelId, actorId);
  const members = await memberIdsOf(guildId);

  if (members.includes(targetId)) throw new ApiError(ErrorCode.INVALID_BODY, 409);
  if (members.length >= GROUP_MAX_MEMBERS) throw new ApiError(ErrorCode.GROUP_TOO_LARGE, 400);
  await assertNoBots([targetId]);
  if (await isBlocked(actorId, targetId)) throw new ApiError(ErrorCode.BLOCKED_BY_USER, 403);
  if (!(await areFriends(actorId, targetId))) throw new ApiError(ErrorCode.NOT_FRIENDS, 403);

  await db.insert(schema.guildMembers).values({ guildId, userId: targetId });

  return describeGuild(guildId, channelId);
}

/**
 * Removes someone from the group.
 *
 * Leaving yourself is always fine; kicking someone else only if you're the owner. If the
 * owner leaves, the group passes to whoever has been inside the longest (`transferGroup`),
 * in the same transaction as the delete and with the group's row locked: two leaving at
 * once get ordered, and the second already sees the new owner. A group left empty isn't
 * deleted (docs/02, group owner).
 */
export async function removeGroupRecipient(
  channelId: bigint,
  actorId: bigint,
  targetId: bigint,
): Promise<Conversation> {
  const { guildId } = await requireGroup(channelId, actorId);

  await db.transaction(async (tx) => {
    const [group] = await tx
      .select({ ownerId: schema.guilds.ownerId })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, guildId))
      .for('update')
      .limit(1);
    const ownerId = group?.ownerId ?? null;

    if (actorId !== targetId && ownerId !== actorId) {
      throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);
    }

    const deleted = await tx
      .delete(schema.guildMembers)
      .where(
        and(eq(schema.guildMembers.guildId, guildId), eq(schema.guildMembers.userId, targetId)),
      )
      .returning({ userId: schema.guildMembers.userId });
    if (deleted.length === 0) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);

    if (ownerId === targetId) await transferGroup(tx, guildId, targetId);
  });

  return describeGuild(guildId, channelId);
}

/**
 * The group passes to whoever has been inside the longest, not counting whoever leaves:
 * the oldest `joined_at` and, on a tie (those who join on creation join at once), the
 * lowest id. With nobody, to nobody. It runs inside the leaver's transaction; deleting an
 * account uses it too. Returns the new owner.
 */
export async function transferGroup(
  tx: Transaction,
  guildId: bigint,
  leaving: bigint,
): Promise<bigint | null> {
  // `guild_members` by its key (guild_id first): a group is ten rows at most.
  const [heir] = await tx
    .select({ userId: schema.guildMembers.userId })
    .from(schema.guildMembers)
    .where(and(eq(schema.guildMembers.guildId, guildId), ne(schema.guildMembers.userId, leaving)))
    .orderBy(asc(schema.guildMembers.joinedAt), asc(schema.guildMembers.userId))
    .limit(1);

  const ownerId = heir?.userId ?? null;
  await tx.update(schema.guilds).set({ ownerId }).where(eq(schema.guilds.id, guildId));
  return ownerId;
}

/**
 * Closes a DM for the requester (docs/02, closing a DM): it disappears from their list
 * and nothing else. The row stays, with `closed_at`. If it was already closed, it doesn't
 * touch it: that way the first time's date holds. The caller has already checked it's a
 * DM and that they're inside.
 *
 * Closing it also unpins it (docs/02, pinned conversations), in the same `UPDATE`: if it
 * comes back, it comes back unpinned. A closed one is already unpinned, because it can't
 * be pinned.
 */
export async function closeDm(guildId: bigint, userId: bigint): Promise<void> {
  await db
    .update(schema.guildMembers)
    .set({ closedAt: new Date(), pinnedAt: null })
    .where(
      and(
        eq(schema.guildMembers.guildId, guildId),
        eq(schema.guildMembers.userId, userId),
        isNull(schema.guildMembers.closedAt),
      ),
    );
}

/**
 * Reopens a DM for whoever had it closed, when either of the two writes in it.
 *
 * It goes on the message's path, but only when the channel access says someone has it
 * closed: a conditional update by the primary key, which returns whom it was reopened for
 * (whom it has to be told to).
 */
export async function reopenDm(
  guildId: bigint,
): Promise<{ readonly userId: bigint; readonly requestSince: Date | null }[]> {
  // With their message request (Klang 0.0.28, R2): an ignored request comes back to Requests.
  return db
    .update(schema.guildMembers)
    .set({ closedAt: null })
    .where(and(eq(schema.guildMembers.guildId, guildId), isNotNull(schema.guildMembers.closedAt)))
    .returning({
      userId: schema.guildMembers.userId,
      requestSince: schema.guildMembers.requestSince,
    });
}

/**
 * Takes a DM out of someone's message requests (Klang 0.0.28, R2; docs/02, `request_since`):
 * accepting it, or replying (sending a message accepts it). A conditional update by the key,
 * which says whether it was in them (only then is it announced).
 */
export async function acceptRequest(guildId: bigint, userId: bigint): Promise<boolean> {
  const rows = await db
    .update(schema.guildMembers)
    .set({ requestSince: null })
    .where(
      and(
        eq(schema.guildMembers.guildId, guildId),
        eq(schema.guildMembers.userId, userId),
        isNotNull(schema.guildMembers.requestSince),
      ),
    )
    .returning({ userId: schema.guildMembers.userId });
  return rows.length > 0;
}

/**
 * Blocking someone whose DM is in your requests also takes it out of them (docs/07, acceptance
 * 6): it's closed for you (`closed_at`, like ignoring it), and it stays a request. Whether it was
 * (only then is the close announced). The other person isn't told anything, as with any block.
 */
export async function closeRequest(guildId: bigint, userId: bigint): Promise<boolean> {
  const rows = await db
    .update(schema.guildMembers)
    .set({ closedAt: new Date(), pinnedAt: null })
    .where(
      and(
        eq(schema.guildMembers.guildId, guildId),
        eq(schema.guildMembers.userId, userId),
        isNotNull(schema.guildMembers.requestSince),
        isNull(schema.guildMembers.closedAt),
      ),
    )
    .returning({ userId: schema.guildMembers.userId });
  return rows.length > 0;
}

/**
 * Becoming friends accepts the message request between the two, if there was one (docs/02,
 * `request_since`): a friend's DM never waits in Requests. Returns who had it, to tell them.
 */
export async function acceptRequestsOf(guildId: bigint): Promise<bigint[]> {
  const rows = await db
    .update(schema.guildMembers)
    .set({ requestSince: null })
    .where(
      and(eq(schema.guildMembers.guildId, guildId), isNotNull(schema.guildMembers.requestSince)),
    )
    .returning({ userId: schema.guildMembers.userId });
  return rows.map((row) => row.userId);
}

/** Saves the group's icon once uploaded and checked. */
export async function setGroupIcon(
  channelId: bigint,
  userId: bigint,
  iconUrl: string | null,
): Promise<Conversation> {
  const { guildId } = await requireGroup(channelId, userId);
  await db.update(schema.guilds).set({ iconUrl }).where(eq(schema.guilds.id, guildId));

  return describeGuild(guildId, channelId);
}

/** The channel's guild, checking along the way that it's a group and you're inside. */
export async function groupIdOf(channelId: bigint, userId: bigint): Promise<bigint> {
  const { guildId } = await requireGroup(channelId, userId);
  return guildId;
}

/** The group's current state, to send it in the event. */
async function describeGuild(guildId: bigint, channelId: bigint): Promise<Conversation> {
  const [guild] = await db
    .select({
      name: schema.guilds.name,
      iconUrl: schema.guilds.iconUrl,
      ownerId: schema.guilds.ownerId,
    })
    .from(schema.guilds)
    .where(eq(schema.guilds.id, guildId))
    .limit(1);

  return {
    guildId,
    channelId,
    type: 'group',
    name: guild?.name ?? null,
    iconUrl: guild?.iconUrl ?? null,
    ownerId: guild?.ownerId ?? null,
    memberIds: await memberIdsOf(guildId),
  };
}

/** All the guilds someone is a member of. The gateway subscribes to them. */
export async function guildIdsOf(userId: bigint): Promise<bigint[]> {
  const rows = await db
    .select({ guildId: schema.guildMembers.guildId })
    .from(schema.guildMembers)
    .where(eq(schema.guildMembers.userId, userId))
    .limit(200);

  return rows.map((row) => row.guildId);
}
