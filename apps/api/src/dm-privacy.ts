/**
 * Who can write to whom by DM (docs/02, who can message you).
 *
 * The decision is `dmClosedReason` (packages/shared); here its inputs are gathered, in
 * order and only the ones needed: between friends (the usual case) one query is enough,
 * the same one that was already needed to know whether there's a block. The recipient's
 * setting, whether you share a server and whether they've already written to you are
 * only asked when they change the answer.
 *
 * Klang 0.0.28: "shares a server" only counts the servers where the **recipient** allows DMs
 * (`guild_members.allow_dms`, R3), and opening a new DM also says whether it goes to the
 * recipient's message requests (`dmGoesToRequests`, R2), with the same data.
 *
 * Indexes: `relationships` by its key `(user_id, target_id)`; `user_settings` by its key;
 * `guild_members (user_id)` and its key `(guild_id, user_id)`; and
 * `messages_channel_id_id_idx` for what was written in the DM.
 */
import { and, eq, inArray, or, schema, sql } from '@klang/db';
import {
  DEFAULT_MESSAGE_REQUESTS,
  DM_CLOSED_ERROR_CODES,
  DEFAULT_WHO_CAN_DM,
  botDmClosedReason,
  isVerificationExempt,
  dmClosedReason,
  dmGoesToRequests,
  pendingVerification,
  type DmClosedReason,
  type WhoCanDm,
} from '@klang/shared';

import { db } from './db.js';
import { ApiError } from './errors.js';

/** The relationship rows between two users, in both directions: a single query. */
async function relationshipsBetween(a: bigint, b: bigint) {
  return db
    .select({ userId: schema.relationships.userId, type: schema.relationships.type })
    .from(schema.relationships)
    .where(
      or(
        and(eq(schema.relationships.userId, a), eq(schema.relationships.targetId, b)),
        and(eq(schema.relationships.userId, b), eq(schema.relationships.targetId, a)),
      ),
    )
    .limit(2);
}

/** The recipient's DM settings: who can write to them and their message requests (R2). */
async function settingsOf(
  userId: bigint,
): Promise<{ readonly setting: WhoCanDm; readonly messageRequests: boolean }> {
  const [row] = await db
    .select({
      directMessagesFrom: schema.userSettings.directMessagesFrom,
      messageRequests: schema.userSettings.messageRequests,
    })
    .from(schema.userSettings)
    .where(eq(schema.userSettings.userId, userId))
    .limit(1);

  return {
    setting: row?.directMessagesFrom ?? DEFAULT_WHO_CAN_DM,
    messageRequests: row?.messageRequests ?? DEFAULT_MESSAGE_REQUESTS,
  };
}

/**
 * The servers of `recipient` that let DMs through (R3), as a subquery: their rows with
 * `allow_dms`. A server where they turned it off doesn't count as shared (docs/02).
 */
function serversAllowingDms(recipient: bigint) {
  return db
    .select({ id: schema.guildMembers.guildId })
    .from(schema.guildMembers)
    .where(and(eq(schema.guildMembers.userId, recipient), eq(schema.guildMembers.allowDms, true)));
}

/**
 * Whether `a` shares with `b` some server that lets its members write to it. A DM or a
 * group don't count; nor does a server whose **verification level** `a` doesn't meet
 * (docs/04, verification level): like in Discord, whoever can't write in a server
 * can't DM its people for being in that server. Otherwise, the level was bypassed by
 * DMing someone who only accepts DMs from people who share a server. Nor, from 0.0.28, a
 * server where `b` doesn't allow DMs (R3).
 *
 * One query (the mutual servers, a hundred at most, with their level, their owner, since
 * when `a` is in and whether they have any role) and, only if some has a level, another
 * for the account.
 */
async function shareServer(a: bigint, b: bigint): Promise<boolean> {
  const ofB = serversAllowingDms(b);
  const gm = schema.guildMembers;
  const mr = schema.memberRoles;

  const mutual = await db
    .select({
      level: schema.guilds.verificationLevel,
      ownerId: schema.guilds.ownerId,
      memberSince: gm.joinedAt,
      withRoles: sql<boolean>`exists (select 1 from ${mr}
        where ${mr.guildId} = ${gm.guildId} and ${mr.userId} = ${a})`,
    })
    .from(gm)
    .innerJoin(schema.guilds, eq(schema.guilds.id, gm.guildId))
    .where(and(eq(gm.userId, a), eq(schema.guilds.type, 'server'), inArray(gm.guildId, ofB)))
    .limit(100);

  if (mutual.length === 0) return false;
  if (mutual.some((row) => row.level === 'none')) return true;

  const [account] = await db
    .select({
      anonymous: schema.users.isAnonymous,
      emailVerified: schema.users.emailVerified,
      createdAt: schema.users.createdAt,
    })
    .from(schema.users)
    .where(eq(schema.users.id, a))
    .limit(1);
  if (!account) return false;

  return mutual.some(
    (row) =>
      // An `@everyone` with ADMINISTRATOR isn't checked here: the owner and the roles are enough.
      isVerificationExempt({
        isOwner: row.ownerId === a,
        roles: row.withRoles ? 1 : 0,
        permissions: 0n,
      }) ||
      pendingVerification({
        level: row.level,
        anonymous: account.anonymous,
        emailVerified: account.emailVerified,
        accountCreatedAt: account.createdAt.getTime(),
        memberSince: row.memberSince.getTime(),
      }) === null,
  );
}

/**
 * Which of two users is a bot (0.0.25): one read by the primary key. Only asked when they
 * aren't friends and there's no block, which is never the case of a bot (it has no friends).
 */
async function botsAmong(a: bigint, b: bigint): Promise<{ a: boolean; b: boolean }> {
  const rows = await db
    .select({ id: schema.users.id, bot: schema.users.bot })
    .from(schema.users)
    .where(and(inArray(schema.users.id, [a, b]), eq(schema.users.bot, true)))
    .limit(2);
  return { a: rows.some((row) => row.id === a), b: rows.some((row) => row.id === b) };
}

/**
 * Whether `other` shares a server with `person` where `person` allows DMs (R3), plainly: no
 * verification level. What a bot's DMs need (docs/02, DMs de bots; a bot has no level to meet),
 * whichever of the two writes, and what "Who can send you friend requests: people you share a
 * server with" asks (R1). One query, `LIMIT 1`.
 */
export async function sharesServerAllowingDms(other: bigint, person: bigint): Promise<boolean> {
  const [row] = await db
    .select({ id: schema.guildMembers.guildId })
    .from(schema.guildMembers)
    .innerJoin(schema.guilds, eq(schema.guilds.id, schema.guildMembers.guildId))
    .where(
      and(
        eq(schema.guildMembers.userId, other),
        eq(schema.guilds.type, 'server'),
        inArray(schema.guildMembers.guildId, serversAllowingDms(person)),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * The servers `sender` shares with `recipient`, split by whether the recipient allows DMs in
 * them (R3): what Q1 needs (docs/07: with "everyone" and the message requests off, a DM whose
 * only link is a server with DMs off goes to Requests). One query, a hundred rows at most.
 */
async function sharedServersByDms(
  sender: bigint,
  recipient: bigint,
): Promise<{ readonly allowing: boolean; readonly refusing: boolean }> {
  const ofSender = db
    .select({ id: schema.guildMembers.guildId })
    .from(schema.guildMembers)
    .where(eq(schema.guildMembers.userId, sender));
  const rows = await db
    .select({ allowDms: schema.guildMembers.allowDms })
    .from(schema.guildMembers)
    .innerJoin(schema.guilds, eq(schema.guilds.id, schema.guildMembers.guildId))
    .where(
      and(
        eq(schema.guildMembers.userId, recipient),
        eq(schema.guilds.type, 'server'),
        inArray(schema.guildMembers.guildId, ofSender),
      ),
    )
    .limit(100);
  return {
    allowing: rows.some((row) => row.allowDms),
    refusing: rows.some((row) => !row.allowDms),
  };
}

/** Whether someone has ever written in that channel (even if they deleted it afterwards). */
async function hasWrittenIn(authorId: bigint, channelId: bigint): Promise<boolean> {
  const [row] = await db
    .select({ id: schema.messages.id })
    .from(schema.messages)
    .where(and(eq(schema.messages.channelId, channelId), eq(schema.messages.authorId, authorId)))
    .limit(1);

  return row !== undefined;
}

export interface DmDecision {
  /** Why `sender` can't write to `recipient`, or `null` if they can. */
  readonly reason: DmClosedReason | null;
  /**
   * Only when opening a new DM (`newDm`) that can be written in: whether it starts in the
   * recipient's message requests (R2, `dmGoesToRequests`). Never towards a bot (it has no list).
   */
  readonly toRequests: boolean;
}

/**
 * The whole decision. With `channelId` (a DM that already exists), whoever has already written
 * to you in it can be replied to. With `newDm`, it's opening one, and the message requests are
 * decided too, with the data already read (and, only in Q1's case, one query more).
 */
async function decide(
  sender: bigint,
  recipient: bigint,
  options: { readonly channelId?: bigint; readonly newDm?: boolean },
): Promise<DmDecision> {
  const rows = await relationshipsBetween(sender, recipient);
  const blocked = rows.some((row) => row.type === 'blocked');
  const friends = rows.some((row) => row.userId === sender && row.type === 'friend');

  if (blocked || friends) {
    return {
      reason: dmClosedReason({
        blocked,
        friends,
        setting: DEFAULT_WHO_CAN_DM,
        shareServer: false,
        alreadyWroteToYou: false,
      }),
      toRequests: false,
    };
  }

  // A bot at either end (0.0.25): the person's setting and a shared server, both ways.
  const bots = await botsAmong(sender, recipient);
  if (bots.a || bots.b) {
    const bothBots = bots.a && bots.b;
    const person = bots.a ? recipient : sender;
    const settings = bothBots
      ? { setting: 'friends' as const, messageRequests: false }
      : await settingsOf(person);
    const shared =
      settings.setting === 'friends'
        ? false
        : await sharesServerAllowingDms(bots.a ? sender : recipient, person);
    const reason = botDmClosedReason({
      blocked,
      bothBots,
      setting: settings.setting,
      shareServer: shared,
    });
    // A bot writing to a person goes through the same rule as anyone (U1): it's no one's friend.
    // Towards a bot, never: it has no list to sort.
    const toRequests =
      options.newDm === true &&
      reason === null &&
      bots.a &&
      dmGoesToRequests({
        firstMessage: true,
        friends: false,
        messageRequests: settings.messageRequests,
        setting: settings.setting,
        sharesServerAllowingDms: shared,
        sharesServerRefusingDms: false,
      });
    return { reason, toRequests };
  }

  const { setting, messageRequests } = await settingsOf(recipient);
  const shared = setting === 'mutual_servers' ? await shareServer(sender, recipient) : false;
  const reason = dmClosedReason({
    blocked,
    friends,
    setting,
    shareServer: shared,
    alreadyWroteToYou: false,
  });

  if (options.newDm === true) {
    if (reason !== null) return { reason, toRequests: false };
    // Q1 only matters with the requests off and "everyone": the servers, split by `allow_dms`.
    const servers =
      !messageRequests && setting === 'everyone'
        ? await sharedServersByDms(sender, recipient)
        : { allowing: shared, refusing: false };
    return {
      reason,
      toRequests: dmGoesToRequests({
        firstMessage: true,
        friends,
        messageRequests,
        setting,
        sharesServerAllowingDms: servers.allowing,
        sharesServerRefusingDms: servers.refusing,
      }),
    };
  }

  if (reason === null || options.channelId === undefined) return { reason, toRequests: false };
  return {
    reason: (await hasWrittenIn(recipient, options.channelId)) ? null : reason,
    toRequests: false,
  };
}

/**
 * Why `sender` can't write to `recipient`, or `null` if they can.
 *
 * With `channelId` (a DM that already exists), whoever has already written to you in it
 * can be replied to. Without it, it's opening a new one.
 */
export async function dmClosedReasonBetween(
  sender: bigint,
  recipient: bigint,
  channelId?: bigint,
): Promise<DmClosedReason | null> {
  const decision = await decide(sender, recipient, channelId === undefined ? {} : { channelId });
  return decision.reason;
}

/**
 * Opening a new DM (`findOrCreateDirectMessage`): whether it can be, and whether it starts in the
 * recipient's message requests (R2; docs/02, "Perfil y privacidad", `request_since`). The same
 * queries as `dmClosedReasonBetween` without a channel, plus one in Q1's case.
 */
export async function newDmDecision(sender: bigint, recipient: bigint): Promise<DmDecision> {
  return decide(sender, recipient, { newDm: true });
}

/** The API error for a reason: `4002`, `4003` or `4009`. */
export function dmClosedError(reason: DmClosedReason): ApiError {
  return new ApiError(DM_CLOSED_ERROR_CODES[reason], 403);
}
