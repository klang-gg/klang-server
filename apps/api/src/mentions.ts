/**
 * Mentions: which ones count and whose counter goes up.
 *
 * `parseMentions` (in `@klang/shared`) only recognizes what's written. Here it's decided:
 *
 * - a user counts if they're in the server (or in the DM or the group);
 * - a role counts if it's mentionable, or if the writer has `MENTION_EVERYONE`;
 * - `@everyone` only counts in servers and with `MENTION_EVERYONE` (docs/00).
 *
 * What doesn't count stays as text: the message goes out anyway, but notifies nobody.
 */
import { and, eq, gt, inArray, resolveForMany, schema, sql, type SQL } from '@klang/db';
import {
  GROUP_MAX_MEMBERS,
  Permission,
  has,
  parseMentions,
  isMutedNow,
  mentionClaimsYou,
  type AllowedMentions,
} from '@klang/shared';

import { db } from './db.js';

export interface Mentions {
  readonly userIds: bigint[];
  readonly roleIds: bigint[];
  readonly everyone: boolean;
}

export const NO_MENTIONS: Mentions = { userIds: [], roleIds: [], everyone: false };

/**
 * From how many people on an `@everyone` doesn't add counters one by one.
 *
 * The message arrives anyway and is rendered highlighted; what isn't done is writing one
 * row per user in a huge server at the same instant. When it's needed, it'll be moved to
 * a queue.
 */
const COUNTER_CAP = 5000;

export async function resolveMentions(options: {
  guildId: bigint;
  content: string;
  authorPermissions: bigint;
  /** If the caller already knows it (the channel access brings it), it isn't asked again. */
  guildType?: 'dm' | 'group' | 'server' | undefined;
}): Promise<Mentions> {
  const written = parseMentions(options.content);
  if (written.userIds.length === 0 && written.roleIds.length === 0 && !written.everyone) {
    return NO_MENTIONS;
  }

  const type =
    options.guildType ??
    (
      await db
        .select({ type: schema.guilds.type })
        .from(schema.guilds)
        .where(eq(schema.guilds.id, options.guildId))
        .limit(1)
    )[0]?.type;
  const isServer = type === 'server';
  const canMentionAll = isServer && has(options.authorPermissions, Permission.MENTION_EVERYONE);

  const [users, roles] = await Promise.all([
    written.userIds.length === 0
      ? []
      : db
          .select({ userId: schema.guildMembers.userId })
          .from(schema.guildMembers)
          .where(
            and(
              eq(schema.guildMembers.guildId, options.guildId),
              inArray(schema.guildMembers.userId, written.userIds.map(BigInt)),
            ),
          )
          .limit(written.userIds.length),
    !isServer || written.roleIds.length === 0
      ? []
      : db
          .select({
            id: schema.roles.id,
            mentionable: schema.roles.mentionable,
            isEveryone: schema.roles.isEveryone,
          })
          .from(schema.roles)
          .where(
            and(
              eq(schema.roles.guildId, options.guildId),
              inArray(schema.roles.id, written.roleIds.map(BigInt)),
            ),
          )
          .limit(written.roleIds.length),
  ]);

  return {
    userIds: users.map((row) => row.userId),
    roleIds: roles
      .filter((role) => !role.isEveryone && (role.mentionable || canMentionAll))
      .map((role) => role.id),
    everyone: written.everyone && canMentionAll,
  };
}

/**
 * Narrows the mentions that count with Discord's `allowed_mentions` (a bot's message, docs/12,
 * 12.5): it can only take away, never add. `parse` says which kinds are read from the text, and
 * `users`/`roles` list the only ones allowed of a kind not in `parse`. Without it (`null` or
 * `undefined`), the mentions stay as they are: a person's message never carries it.
 */
export function narrowMentions(
  mentions: Mentions,
  allowed: AllowedMentions | null | undefined,
): Mentions {
  if (allowed === null || allowed === undefined) return mentions;
  const parse = new Set(allowed.parse ?? []);
  const pick = (ids: readonly bigint[], kind: 'users' | 'roles'): bigint[] => {
    if (parse.has(kind)) return [...ids];
    const listed = new Set(allowed[kind] ?? []);
    return ids.filter((id) => listed.has(id.toString()));
  };
  return {
    userIds: pick(mentions.userIds, 'users'),
    roleIds: pick(mentions.roleIds, 'roles'),
    everyone: mentions.everyone && parse.has('everyone'),
  };
}

/**
 * The mentions of an incoming webhook's message (docs/02, incoming webhooks: mentions). A
 * webhook isn't a member and has no permissions, so:
 *
 * - users: the ones the text names who are in the server, like any message;
 * - roles: only the mentionable ones (no `MENTION_EVERYONE` to skip that);
 * - `@everyone`: only if the webhook has `can_mention_everyone`, which only someone with
 *   `MENTION_EVERYONE` in the channel turns on. Without it the text shows but calls nobody: a
 *   leaked URL can't call the whole server.
 *
 * Discord's `allowed_mentions` narrows that further: `parse` says which kinds are read from
 * the text, and `users`/`roles` list the only ones allowed of each kind. Without
 * `allowed_mentions`, everything in the text is read (Discord's default).
 */
export async function resolveWebhookMentions(options: {
  readonly guildId: bigint;
  readonly content: string;
  readonly canMentionEveryone: boolean;
  readonly allowed: AllowedMentions | null | undefined;
}): Promise<Mentions> {
  const written = parseMentions(options.content);
  if (written.userIds.length === 0 && written.roleIds.length === 0 && !written.everyone) {
    return NO_MENTIONS;
  }
  const { allowed } = options;
  const parse = new Set(allowed ? (allowed.parse ?? []) : ['users', 'roles', 'everyone']);
  const pick = (ids: readonly string[], kind: 'users' | 'roles'): bigint[] => {
    if (parse.has(kind)) return ids.map(BigInt);
    const listed = new Set(allowed?.[kind] ?? []);
    return ids.filter((id) => listed.has(id)).map(BigInt);
  };
  const userIds = pick(written.userIds, 'users');
  const roleIds = pick(written.roleIds, 'roles');

  const [users, roles] = await Promise.all([
    userIds.length === 0
      ? []
      : db
          .select({ userId: schema.guildMembers.userId })
          .from(schema.guildMembers)
          .where(
            and(
              eq(schema.guildMembers.guildId, options.guildId),
              inArray(schema.guildMembers.userId, userIds),
            ),
          )
          .limit(userIds.length),
    roleIds.length === 0
      ? []
      : db
          .select({ id: schema.roles.id })
          .from(schema.roles)
          .where(
            and(
              eq(schema.roles.guildId, options.guildId),
              inArray(schema.roles.id, roleIds),
              eq(schema.roles.mentionable, true),
              eq(schema.roles.isEveryone, false),
            ),
          )
          .limit(roleIds.length),
  ]);

  return {
    userIds: users.map((row) => row.userId),
    roleIds: roles.map((row) => row.id),
    everyone: written.everyone && options.canMentionEveryone && parse.has('everyone'),
  };
}

/**
 * Adds to the counters what a new message brings.
 *
 * In a DM or a group, **every** message counts for the others as a mention, just like in
 * Discord: what someone writes just for you always calls for you, and the number is what
 * shows in the rail below the direct messages. In a server, only mentions count
 * (`countMentions`).
 *
 * The query that says what type the conversation is is the same one that brings its
 * members (by the primary key of `guild_members`): in a server it returns nothing. Like
 * mentions, it's called after responding.
 *
 * A DM in someone's message requests (Klang 0.0.28, R2; docs/02, `request_since`) doesn't add up
 * for them: a request has no counter. It comes in the same rows, without another query.
 */
export async function countUnread(options: {
  guildId: bigint;
  channelId: bigint;
  authorId: bigint;
  mentions: Mentions;
  /** The channel is a thread (docs/02, threads): see `countMentions`. */
  inThread?: boolean | undefined;
}): Promise<void> {
  const privateMembers = await db
    .select({
      userId: schema.guildMembers.userId,
      requestSince: schema.guildMembers.requestSince,
    })
    .from(schema.guildMembers)
    .innerJoin(schema.guilds, eq(schema.guilds.id, schema.guildMembers.guildId))
    .where(
      and(
        eq(schema.guildMembers.guildId, options.guildId),
        inArray(schema.guilds.type, ['dm', 'group']),
      ),
    )
    .limit(GROUP_MAX_MEMBERS);

  if (privateMembers.length === 0) {
    await countMentions(options);
    return;
  }

  // A mention inside a DM doesn't add twice: the message already counts whole.
  const others = privateMembers
    .filter((row) => row.userId !== options.authorId && row.requestSince === null)
    .map((row) => row.userId);
  if (others.length === 0) return;

  await db
    .insert(schema.readStates)
    .values(
      others.map((userId) => ({
        userId,
        channelId: options.channelId,
        lastReadMessageId: null,
        mentionCount: 1,
      })),
    )
    .onConflictDoUpdate({
      target: [schema.readStates.userId, schema.readStates.channelId],
      set: { mentionCount: sql`${schema.readStates.mentionCount} + 1` },
    });
}

/**
 * Adds one to the mention counter of each mentioned user who can see the channel.
 *
 * Only in servers: in a DM or a group every message counts (`countUnread`). Whoever
 * can't see the channel doesn't count: notifying them of something they can't read would
 * tell them it exists.
 *
 * It's called **after** responding and publishing the message: the counter can't make the
 * send wait, which is what the performance criterion measures.
 */
export async function countMentions(options: {
  guildId: bigint;
  channelId: bigint;
  authorId: bigint;
  mentions: Mentions;
  /**
   * In a thread (docs/02, threads) a role or `@everyone` only counts for whoever follows it, as
   * in Discord: the whole channel doesn't get a mention in a thread it doesn't follow (nor a
   * read state row for it). A mention by name always counts (and makes them follow it).
   */
  inThread?: boolean | undefined;
}): Promise<void> {
  const { mentions } = options;
  if (mentions.userIds.length === 0 && mentions.roleIds.length === 0 && !mentions.everyone) {
    return;
  }

  const [byRole, everyone] = await Promise.all([
    mentions.roleIds.length === 0
      ? []
      : db
          .select({ userId: schema.memberRoles.userId })
          .from(schema.memberRoles)
          .where(
            and(
              eq(schema.memberRoles.guildId, options.guildId),
              inArray(schema.memberRoles.roleId, mentions.roleIds),
            ),
          )
          .limit(COUNTER_CAP),
    !mentions.everyone
      ? []
      : db
          // With their server mute, which comes in the same row (docs/02, muting).
          .select({
            userId: schema.guildMembers.userId,
            mutedUntil: schema.guildMembers.mutedUntil,
          })
          .from(schema.guildMembers)
          .where(eq(schema.guildMembers.guildId, options.guildId))
          .limit(COUNTER_CAP + 1),
  ]);

  // An @everyone in a huge server doesn't add one by one (see the cap).
  if (everyone.length > COUNTER_CAP) return;

  // Whoever is mentioned by name or by one of their roles, always. Whoever only gets it
  // through `@everyone`, not if they have the server muted (`mentionClaimsYou`), and
  // their muted channel is checked when adding (below): what's counted here and what the
  // client adds live say the same thing.
  const direct = new Set<bigint>([...mentions.userIds, ...byRole.map((row) => row.userId)]);
  const now = Date.now();
  const general = everyone
    .filter(
      (row) =>
        !direct.has(row.userId) &&
        mentionClaimsYou(
          { direct: false, byRole: false, general: true },
          isMutedNow(row.mutedUntil?.getTime(), now),
        ),
    )
    .map((row) => row.userId);

  const followers =
    options.inThread === true && (byRole.length > 0 || general.length > 0)
      ? new Set(
          (
            await db
              .select({ userId: schema.threadMembers.userId })
              .from(schema.threadMembers)
              .where(eq(schema.threadMembers.threadId, options.channelId))
              .limit(COUNTER_CAP)
          ).map((row) => row.userId),
        )
      : null;
  const byName = new Set(mentions.userIds);
  const candidates = new Set<bigint>(
    [...direct, ...general].filter(
      (userId) => followers === null || byName.has(userId) || followers.has(userId),
    ),
  );
  candidates.delete(options.authorId);
  if (candidates.size === 0) return;

  const permissions = await resolveForMany(db, {
    guildId: options.guildId,
    channelId: options.channelId,
    userIds: [...candidates],
  });
  const visible = [...candidates].filter((userId) =>
    has(permissions.get(userId.toString()) ?? 0n, Permission.VIEW_CHANNEL),
  );
  // Whoever only gets it through `@everyone` and has muted what the channel hangs from (its
  // category or, in a thread, its channel and that one's category; docs/02, muting) doesn't
  // count either, as the client says live (`isMuted`).
  const mutedAbove = await mutedAboveFor(
    options.channelId,
    options.inThread === true,
    visible.filter((userId) => !direct.has(userId)),
  );
  const notified = visible.filter((userId) => !mutedAbove.has(userId));
  if (notified.length === 0) return;

  const column = schema.readStates.mentionCount;
  await Promise.all([
    addOne(
      options.channelId,
      notified.filter((userId) => direct.has(userId)),
      sql`${column} + 1`,
    ),
    // Only through `@everyone`: with the channel muted, the row stays as it was. Whoever
    // has no row doesn't have it muted (muting creates it).
    addOne(
      options.channelId,
      notified.filter((userId) => !direct.has(userId)),
      sql`case when ${schema.readStates.mutedUntil} > now() then ${column} else ${column} + 1 end`,
    ),
  ]);
}

/**
 * Of these users, the ones that have muted right now what a channel hangs from: its category
 * (`read_states.muted_until` of the category's row, Klang 0.0.24) and, in a thread, its channel
 * and that channel's category (docs/02, threads: a thread is muted with its channel). By the
 * primary keys: the channel's row and the `(user_id, channel_id)` of `read_states`.
 */
async function mutedAboveFor(
  channelId: bigint,
  inThread: boolean,
  userIds: readonly bigint[],
): Promise<Set<bigint>> {
  if (userIds.length === 0) return new Set();
  const parentOf = async (id: bigint): Promise<bigint | null> => {
    const [row] = await db
      .select({ parentId: schema.channels.parentId })
      .from(schema.channels)
      .where(eq(schema.channels.id, id))
      .limit(1);
    return row?.parentId ?? null;
  };
  const parent = await parentOf(channelId);
  if (parent === null) return new Set();
  const above = [parent];
  if (inThread) {
    const category = await parentOf(parent);
    if (category !== null) above.push(category);
  }
  const rows = await db
    .select({ userId: schema.readStates.userId })
    .from(schema.readStates)
    .where(
      and(
        inArray(schema.readStates.userId, [...userIds]),
        inArray(schema.readStates.channelId, above),
        gt(schema.readStates.mutedUntil, new Date()),
      ),
    )
    .limit(userIds.length * above.length);
  return new Set(rows.map((row) => row.userId));
}

/** Adds one to these users' counters in a channel (or creates their row with one). */
async function addOne(
  channelId: bigint,
  userIds: readonly bigint[],
  increment: SQL,
): Promise<void> {
  if (userIds.length === 0) return;
  await db
    .insert(schema.readStates)
    .values(
      userIds.map((userId) => ({ userId, channelId, lastReadMessageId: null, mentionCount: 1 })),
    )
    .onConflictDoUpdate({
      target: [schema.readStates.userId, schema.readStates.channelId],
      set: { mentionCount: increment },
    });
}
