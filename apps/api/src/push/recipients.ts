/**
 * Who a message notifies on their phone (docs/01, the phone's notifications): the same rules as the
 * web's and the desktop's system notifications (`wantsToKnow`, packages/shared), decided here on
 * the server because the phone isn't connected to decide them.
 *
 * - **A DM or a group:** its other members, except a DM in their message requests (R2); muted, only
 *   what mentions them by name. "Direct messages from: friends" looks at the friendship.
 * - **A server:** whoever is mentioned by name, by a role of theirs or by `@everyone`, and whoever
 *   has "All messages" there (`notification_level`, with the system notices as "only mentions",
 *   `levelForMessage`). Only who can see the channel (`VIEW_CHANNEL`). With the server, the channel,
 *   its category or (in a thread) its channel muted, only what mentions them or a role of theirs.
 *   In a thread, only its followers and whoever is mentioned by name (as the counters, docs/02).
 * - **Everyone:** not the author, nor who blocked them, nor who is in "Do not disturb", and only if
 *   their settings ask for it (DMs, groups, mentions, `@everyone` and roles).
 *
 * Only people with a registered phone are considered (an `EXISTS` on `push_devices` in the
 * candidates' query): a big server's message doesn't look at the members who have none.
 * Everything here runs in the consumer, never on the send path.
 */
import { and, eq, exists, gt, inArray, or, resolveForMany, schema, type SQL } from '@klang/db';
import {
  GROUP_MAX_MEMBERS,
  Permission,
  has,
  isLanguage,
  isMutedNow,
  levelForMessage,
  readNotificationLevel,
  readNotificationPreferences,
  wantsToKnow,
  type Language,
  type MessageNotifyReason,
} from '@klang/shared';

import { db } from '../db.js';

import type { PushJob } from './queue.js';

/** How many candidates a server message looks at, at most (as the counters, mentions.ts). */
export const CANDIDATE_CAP = 5000;
/** Candidates per query (cursor by user id). */
const PAGE = 500;

export interface Place {
  readonly guildType: 'dm' | 'group' | 'server';
  /** A group without a name (and a DM) has none. */
  readonly guildName: string | null;
  readonly channelName: string | null;
  readonly channelType: string;
  /** The channel's parent: its category or, in a thread, its channel. */
  readonly parentId: bigint | null;
}

export interface PushRecipient {
  readonly userId: bigint;
  /** By name, by a role of theirs or by `@everyone`: without the text, "mentioned you". */
  readonly mentioned: boolean;
  /** A DM: without the text, "sent you a message". */
  readonly direct: boolean;
  /** The account's language, or `null` if it follows the device. */
  readonly language: Language | null;
  /** `pushMessageText` (docs/02): the notification carries the message's text. */
  readonly showText: boolean;
}

interface Candidate {
  readonly userId: bigint;
  readonly reason: MessageNotifyReason;
  readonly mentioned: boolean;
}

/** Where the message is: the conversation and its channel. `null` if it no longer exists. */
export async function placeOf(channelId: bigint): Promise<Place | null> {
  const [row] = await db
    .select({
      guildType: schema.guilds.type,
      guildName: schema.guilds.name,
      channelName: schema.channels.name,
      channelType: schema.channels.type,
      parentId: schema.channels.parentId,
    })
    .from(schema.channels)
    .innerJoin(schema.guilds, eq(schema.guilds.id, schema.channels.guildId))
    .where(eq(schema.channels.id, channelId))
    .limit(1);
  return row ?? null;
}

export async function pushRecipients(job: PushJob, place: Place): Promise<PushRecipient[]> {
  const authorId = job.authorId === null ? null : BigInt(job.authorId);
  const candidates =
    place.guildType === 'server'
      ? await serverCandidates(job, place)
      : await privateCandidates(job, place.guildType, authorId);
  const others = candidates.filter((c) => c.userId !== authorId);
  if (others.length === 0) return [];
  const ids = others.map((c) => c.userId);

  const [blocks, people] = await Promise.all([
    // A webhook can't be blocked: it isn't a person.
    authorId === null
      ? []
      : db
          .select({ userId: schema.relationships.userId })
          .from(schema.relationships)
          .where(
            and(
              eq(schema.relationships.targetId, authorId),
              eq(schema.relationships.type, 'blocked'),
              inArray(schema.relationships.userId, ids),
            ),
          )
          .limit(ids.length),
    db
      .select({
        userId: schema.users.id,
        status: schema.users.status,
        locale: schema.userSettings.locale,
        preferences: schema.userSettings.notificationPreferences,
      })
      .from(schema.users)
      .leftJoin(schema.userSettings, eq(schema.userSettings.userId, schema.users.id))
      .where(inArray(schema.users.id, ids))
      .limit(ids.length),
  ]);
  const blocked = new Set(blocks.map((b) => b.userId));
  const byId = new Map(people.map((p) => [p.userId, p]));

  return others.flatMap((candidate) => {
    const person = byId.get(candidate.userId);
    if (person === undefined || blocked.has(candidate.userId)) return [];
    // "Do not disturb": nothing, as on the web.
    if (person.status === 'dnd') return [];
    const preferences = readNotificationPreferences(person.preferences);
    if (!wantsToKnow(preferences, candidate.reason)) return [];
    return [
      {
        userId: candidate.userId,
        mentioned: candidate.mentioned,
        direct: candidate.reason.type === 'directMessage',
        language: isLanguage(person.locale) ? person.locale : null,
        showText: preferences.pushMessageText,
      },
    ];
  });
}

/** A DM's or a group's other members, with their mute and (in a DM) the friendship. */
async function privateCandidates(
  job: PushJob,
  type: 'dm' | 'group',
  authorId: bigint | null,
): Promise<Candidate[]> {
  const members = await db
    .select({
      userId: schema.guildMembers.userId,
      requestSince: schema.guildMembers.requestSince,
      mutedUntil: schema.guildMembers.mutedUntil,
    })
    .from(schema.guildMembers)
    .where(eq(schema.guildMembers.guildId, BigInt(job.guildId)))
    .limit(GROUP_MAX_MEMBERS);
  // A DM in your requests waits there, without notifying (R2).
  const others = members.filter((m) => m.userId !== authorId && m.requestSince === null);
  if (others.length === 0) return [];

  const friends =
    type === 'dm' && authorId !== null
      ? new Set(
          (
            await db
              .select({ userId: schema.relationships.userId })
              .from(schema.relationships)
              .where(
                and(
                  eq(schema.relationships.targetId, authorId),
                  eq(schema.relationships.type, 'friend'),
                  inArray(
                    schema.relationships.userId,
                    others.map((m) => m.userId),
                  ),
                ),
              )
              .limit(others.length)
          ).map((row) => row.userId),
        )
      : new Set<bigint>();

  const now = Date.now();
  return others.map((member) => {
    const directMention = job.mentionUserIds.includes(member.userId.toString());
    const muted = isMutedNow(member.mutedUntil?.getTime(), now);
    const reason: MessageNotifyReason =
      type === 'dm'
        ? {
            type: 'directMessage',
            fromFriend: friends.has(member.userId),
            muted,
            directMention,
          }
        : { type: 'group', muted, directMention };
    return { userId: member.userId, reason, mentioned: directMention };
  });
}

/** A server's: mentioned, with "All messages", or everyone with `@everyone`; with a phone. */
async function serverCandidates(job: PushJob, place: Place): Promise<Candidate[]> {
  const guildId = BigInt(job.guildId);
  const channelId = BigInt(job.channelId);
  const mentioned = job.mentionUserIds.map(BigInt);
  const roles = job.mentionRoleIds.map(BigInt);

  const who: SQL[] = [eq(schema.guildMembers.notificationLevel, 'all')];
  if (mentioned.length > 0) who.push(inArray(schema.guildMembers.userId, mentioned));
  if (roles.length > 0) {
    who.push(
      inArray(
        schema.guildMembers.userId,
        db
          .select({ userId: schema.memberRoles.userId })
          .from(schema.memberRoles)
          .where(
            and(eq(schema.memberRoles.guildId, guildId), inArray(schema.memberRoles.roleId, roles)),
          ),
      ),
    );
  }
  const withPhone = exists(
    db
      .select({ id: schema.pushDevices.id })
      .from(schema.pushDevices)
      .where(eq(schema.pushDevices.userId, schema.guildMembers.userId)),
  );

  const members: {
    userId: bigint;
    notificationLevel: 'all' | 'mentions' | 'nothing' | null;
    mutedUntil: Date | null;
  }[] = [];
  let after: bigint | null = null;
  while (members.length < CANDIDATE_CAP) {
    const page = await db
      .select({
        userId: schema.guildMembers.userId,
        notificationLevel: schema.guildMembers.notificationLevel,
        mutedUntil: schema.guildMembers.mutedUntil,
      })
      .from(schema.guildMembers)
      .where(
        and(
          eq(schema.guildMembers.guildId, guildId),
          // With `@everyone`, every member (with a phone): the settings decide below.
          job.everyone ? undefined : or(...who),
          withPhone,
          after === null ? undefined : gt(schema.guildMembers.userId, after),
        ),
      )
      .orderBy(schema.guildMembers.userId)
      .limit(PAGE);
    members.push(...page);
    if (page.length < PAGE) break;
    after = page[page.length - 1]?.userId ?? null;
  }
  if (members.length === 0) return [];
  const ids = members.map((m) => m.userId);
  const inThread = job.parentId !== null;

  const [permissions, roleHolders, followers, mutedAbove] = await Promise.all([
    resolveForMany(db, { guildId, channelId, userIds: ids }),
    roles.length === 0
      ? []
      : db
          .select({ userId: schema.memberRoles.userId })
          .from(schema.memberRoles)
          .where(
            and(
              eq(schema.memberRoles.guildId, guildId),
              inArray(schema.memberRoles.roleId, roles),
              inArray(schema.memberRoles.userId, ids),
            ),
          )
          .limit(ids.length * roles.length),
    inThread
      ? db
          .select({ userId: schema.threadMembers.userId })
          .from(schema.threadMembers)
          .where(
            and(
              eq(schema.threadMembers.threadId, channelId),
              inArray(schema.threadMembers.userId, ids),
            ),
          )
          .limit(ids.length)
      : null,
    mutedChannelsAbove(channelId, place.parentId, inThread, ids),
  ]);
  const withRole = new Set(roleHolders.map((r) => r.userId));
  const following = followers === null ? null : new Set(followers.map((f) => f.userId));
  const now = Date.now();

  return members.flatMap((member) => {
    if (!has(permissions.get(member.userId.toString()) ?? 0n, Permission.VIEW_CHANNEL)) return [];
    const directMention = mentioned.includes(member.userId);
    // A busy thread doesn't call the whole channel: its followers and whoever it names.
    if (following !== null && !directMention && !following.has(member.userId)) return [];
    const roleMention = withRole.has(member.userId);
    const muted = isMutedNow(member.mutedUntil?.getTime(), now) || mutedAbove.has(member.userId);
    const reason: MessageNotifyReason = {
      type: 'server',
      directMention,
      generalMention: job.everyone || roleMention,
      roleMention,
      muted,
      level: levelForMessage(readNotificationLevel(member.notificationLevel), job.type),
    };
    return [
      {
        userId: member.userId,
        reason,
        mentioned: directMention || roleMention || (job.everyone && !muted),
      },
    ];
  });
}

/**
 * Of these people, who has muted the channel, its category or (in a thread) its channel and that
 * one's category right now (`read_states.muted_until`, docs/02, muting). By the primary keys.
 */
async function mutedChannelsAbove(
  channelId: bigint,
  parentId: bigint | null,
  inThread: boolean,
  userIds: readonly bigint[],
): Promise<Set<bigint>> {
  const channels = [channelId];
  if (parentId !== null) channels.push(parentId);
  if (inThread && parentId !== null) {
    const [parent] = await db
      .select({ parentId: schema.channels.parentId })
      .from(schema.channels)
      .where(eq(schema.channels.id, parentId))
      .limit(1);
    if (parent?.parentId != null) channels.push(parent.parentId);
  }
  const rows = await db
    .select({ userId: schema.readStates.userId })
    .from(schema.readStates)
    .where(
      and(
        inArray(schema.readStates.userId, [...userIds]),
        inArray(schema.readStates.channelId, channels),
        gt(schema.readStates.mutedUntil, new Date()),
      ),
    )
    .limit(userIds.length * channels.length);
  return new Set(rows.map((row) => row.userId));
}
