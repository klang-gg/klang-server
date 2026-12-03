/**
 * Building the `READY`, the snapshot the client starts from.
 *
 * Querying Postgres here is fine: the "zero queries" rule is for the fanout, which happens
 * thousands of times a second. This happens once per connection.
 *
 * docs/03's golden rule is that the READY weighs less than 1 MB and is generated in less than
 * 200 ms, so everything fetched is bounded and in bulk, with no N+1.
 */
import {
  SERVERS_PER_USER_LIMIT,
  and,
  asc,
  desc,
  gt,
  isNotNull,
  isNull,
  or,
  eq,
  exists,
  inArray,
  getMySubscription,
  schema,
  type Database,
  sql,
  ne,
} from '@klang/db';
import {
  NO_STOPWATCH,
  PRIVATE_CHANNELS_LIMIT,
  serverViewsOf,
  type Laps,
} from '@klang/gateway-core';
import type { ReadyPayload } from '@klang/protocol';
import {
  DEFAULT_PRESENCE_AUDIENCE,
  UNREAD_CAP,
  appearanceFromSettings,
  isLanguage,
  readNotificationLevel,
  readNotificationPreferences,
  activeMute,
  storedCustomStatus,
  storedProfileColors,
  storedProfileLinks,
  isPresenceVisibleTo,
  decisionNoticeContentSchema,
  timestampOf,
  type FeatureLimit,
  type FeatureLimitKind,
  type PublicUser,
  type ReasonCode,
  type PinnedConversation,
  type Mute,
  type GuildNotificationLevel,
  type PresenceAudience,
} from '@klang/shared';

import { currentBanners } from './banners.js';
import { callsOf } from './calls.js';
import { db } from './db.js';
import { env, instance } from './env.js';
import { publicPresencesOf } from './presence.js';
import { timeouts } from './timeouts.js';
import { visibleVoiceStates } from './voice.js';

/**
 * Another person, as seen by whoever gets the READY: without their email and without giving
 * away whoever has gone invisible (same as the API's `toPublicUser`). The real presence is
 * set afterwards, from Valkey.
 */
export function toPublicUser(row: typeof schema.users.$inferSelect): PublicUser {
  // The custom status is presence (docs/03, "More profile"): only in your own copy. Everyone
  // else's goes in `customStatuses`, which follows "Who can see your status".
  const { customStatus: _presence, ...profile } = toSelfUser(row);
  return {
    ...profile,
    email: null,
    status: row.status === 'invisible' ? 'offline' : row.status,
  };
}

/** Oneself: with their email and with the status they've chosen. */
export function toSelfUser(row: typeof schema.users.$inferSelect): PublicUser {
  return {
    id: row.id.toString(),
    username: row.username,
    displayName: row.displayName,
    avatarUrl: row.avatarUrl,
    bannerUrl: row.bannerUrl,
    accentColor: row.accentColor,
    bio: row.bio,
    isAnonymous: row.isAnonymous,
    email: row.isAnonymous ? null : row.email,
    emailVerified: row.emailVerified,
    status: row.status,
    flags: row.flags.toString(),
    overture: row.overtureBadge,
    createdAt: row.createdAt.toISOString(),
    // Only for a bot (0.0.25, docs/03): a person's copy doesn't grow a byte.
    ...(row.bot ? { bot: true } : {}),
    // Klang 0.0.28 (docs/03, "More profile"): pronouns, the two colours and the links.
    pronouns: row.pronouns,
    profileColors: storedProfileColors(row.profileColors),
    profileLinks: storedProfileLinks(row.profileLinks),
    // Yours, only in your copy; one already expired doesn't count.
    customStatus: storedCustomStatus(row, Date.now()),
  };
}

/**
 * Which of the user's DMs and groups the READY brings, and in which order (see
 * `privateChannelsOf`): the conditions and the order, the same for the list and its subquery.
 */
function conversationsWhere(userId: bigint) {
  return and(
    eq(schema.guildMembers.userId, userId),
    inArray(schema.guilds.type, ['dm', 'group']),
    isNull(schema.guildMembers.closedAt),
  );
}

/**
 * SQL fragments: `NULLS LAST` (with `DESC` Postgres puts NULLs first) and the `coalesce`,
 * which Drizzle doesn't have as functions. The guild's id last (Klang 0.0.27): a total order,
 * so the subquery picks the same conversations as the list, ties included.
 */
function conversationsOrder() {
  return [
    sql`${schema.guildMembers.pinnedAt} desc nulls last`,
    desc(sql`coalesce(${schema.channels.lastMessageId}, ${schema.channels.id})`),
    desc(schema.guilds.id),
  ];
}

/** The ids of the conversations the READY brings, as a subquery. */
function conversationIdsQuery(database: Database, userId: bigint) {
  return database
    .select({ id: schema.guilds.id })
    .from(schema.guildMembers)
    .innerJoin(schema.guilds, eq(schema.guilds.id, schema.guildMembers.guildId))
    .leftJoin(
      schema.channels,
      and(eq(schema.channels.guildId, schema.guilds.id), ne(schema.channels.type, 'thread')),
    )
    .where(conversationsWhere(userId))
    .orderBy(...conversationsOrder())
    .limit(PRIVATE_CHANNELS_LIMIT);
}

/**
 * The user's DMs and groups, with their channel and their members.
 *
 * Two queries at once, whether it's two conversations or two hundred (Klang 0.0.27; before,
 * four in three round trips in a row): the conversations with their channel, and the members of
 * those same conversations, with their user, asking for them with the first one as a subquery.
 */
async function privateChannelsOf(database: Database, userId: bigint) {
  // Only DMs and groups, and before asking for channels and members: if those of all the
  // guilds were requested, the channels of a couple of big servers would fill the cap and
  // leave private conversations out.
  //
  // Most recent first, as they appear in the list: with more than two hundred, the ones
  // left out are those that have been quiet the longest, not just any. One with no messages
  // counts from when it was opened (its channel's snowflake).
  //
  // Without the DMs they have closed (docs/02, closing a DM): they don't show in their list
  // until someone writes. They're still in `guildIdsOf`, so the gateway stays subscribed to
  // them and the message that reopens them reaches them.
  //
  // The pinned ones (docs/02, pinned conversations) go ahead of everything and come from
  // the same row: that way none falls outside the cap even if it's been quiet for months, and
  // no other query is needed for them.
  const [rows, memberships] = await Promise.all([
    // With their channel in the same row: DMs and groups have no threads; the condition is the
    // partial index's (docs/02).
    database
      .select({
        guild: schema.guilds,
        channel: schema.channels,
        pinnedAt: schema.guildMembers.pinnedAt,
        requestSince: schema.guildMembers.requestSince,
      })
      .from(schema.guildMembers)
      .innerJoin(schema.guilds, eq(schema.guilds.id, schema.guildMembers.guildId))
      .leftJoin(
        schema.channels,
        and(eq(schema.channels.guildId, schema.guilds.id), ne(schema.channels.type, 'thread')),
      )
      .where(conversationsWhere(userId))
      .orderBy(...conversationsOrder())
      .limit(PRIVATE_CHANNELS_LIMIT),
    // Their members with their user, by join order: it's the order of `recipients`, and in a
    // group the first one is who takes it over if the owner leaves (docs/03). At most a few
    // thousand rows, in memory.
    database
      .select({
        guildId: schema.guildMembers.guildId,
        user: schema.users,
        // Who sees their status (R6), in the same row (`presenceRuleColumns`).
        ...presenceRuleColumns(database, userId),
      })
      .from(schema.guildMembers)
      .innerJoin(schema.users, eq(schema.users.id, schema.guildMembers.userId))
      .leftJoin(schema.userSettings, eq(schema.userSettings.userId, schema.users.id))
      .where(inArray(schema.guildMembers.guildId, conversationIdsQuery(database, userId)))
      .orderBy(asc(schema.guildMembers.joinedAt), asc(schema.guildMembers.userId))
      .limit(PRIVATE_CHANNELS_LIMIT * 10),
  ]);
  // Already in order: the last pinned first.
  const pinned = rows.flatMap((row): PinnedConversation[] =>
    row.pinnedAt
      ? [{ guildId: row.guild.id.toString(), pinnedAt: row.pinnedAt.toISOString() }]
      : [],
  );

  const membersByGuild = new Map<string, (typeof schema.users.$inferSelect)[]>();
  const rules = new Map<string, PresenceRule>();
  for (const row of memberships) {
    const key = row.guildId.toString();
    const list = membersByGuild.get(key);
    if (list) list.push(row.user);
    else membersByGuild.set(key, [row.user]);
    if (row.user.id !== userId) rules.set(row.user.id.toString(), presenceRuleOf(row));
  }

  const conversations = rows.map(({ guild, channel, requestSince }) => {
    const key = guild.id.toString();
    const recipients = (membersByGuild.get(key) ?? [])
      .filter((row) => row.id !== userId)
      .map(toPublicUser);

    return {
      guildId: key,
      channelId: channel?.id.toString() ?? null,
      type: guild.type,
      name: guild.name,
      iconUrl: guild.iconUrl,
      // Who's in charge of the group: it's what decides whether someone can be kicked.
      ownerId: guild.ownerId?.toString() ?? null,
      recipients,
      lastMessageId: channel?.lastMessageId?.toString() ?? null,
      // It comes from the last message's own snowflake: there's no column to query.
      lastMessageAt:
        channel?.lastMessageId == null
          ? null
          : new Date(timestampOf(channel.lastMessageId)).toISOString(),
      // In your message requests (Klang 0.0.28, R2): only when it is, and only yours (your row).
      ...(requestSince === null ? {} : { requestSince: requestSince.toISOString() }),
    };
  });
  return { conversations, pinned, rules };
}

/**
 * Who sees whose status (Klang 0.0.28, R6), for each person the `READY` brings: their setting and,
 * only for whoever shows it to "people in your servers", whether they share a server with the
 * viewer. In the same row as the person, so the `READY` keeps its single round trip.
 */
export interface PresenceRule {
  readonly audience: PresenceAudience;
  readonly sharesServer: boolean;
}

/**
 * The columns that give a `PresenceRule`, for a query that has `users` (the other person) in it:
 * their setting (`user_settings`, left-joined by its primary key) and whether they share a server
 * with `viewerId`.
 *
 * Raw SQL justified: Drizzle has no `CASE`. It's there so the subquery only runs for the rows
 * that need it (`mutual_servers`, few), not for everyone. The subquery goes by
 * `guild_members_user_id_idx` (the viewer's guilds), the primary key of `guilds` and that of
 * `guild_members` (`guild_id`, `user_id`): at most the viewer's servers, each one a lookup. Its
 * `guild_members` and that of its `IN` are their own (each name refers to the nearest `FROM`), and
 * `users` is the outer query's.
 */
function presenceRuleColumns(database: Database, viewerId: bigint) {
  const theirGuilds = database
    .select({ id: schema.guildMembers.guildId })
    .from(schema.guildMembers)
    .where(eq(schema.guildMembers.userId, schema.users.id));
  const sharedServer = database
    .select({ id: schema.guildMembers.guildId })
    .from(schema.guildMembers)
    .innerJoin(schema.guilds, eq(schema.guilds.id, schema.guildMembers.guildId))
    .where(
      and(
        eq(schema.guildMembers.userId, viewerId),
        eq(schema.guilds.type, 'server'),
        inArray(schema.guildMembers.guildId, theirGuilds),
      ),
    );
  return {
    audience: schema.userSettings.presenceAudience,
    sharesServer:
      sql<boolean>`case when ${schema.userSettings.presenceAudience} = 'mutual_servers' then ${exists(sharedServer)} else false end`.mapWith(
        Boolean,
      ),
  };
}

function presenceRuleOf(row: {
  readonly audience: PresenceAudience | null;
  readonly sharesServer: boolean;
}): PresenceRule {
  return { audience: row.audience ?? DEFAULT_PRESENCE_AUDIENCE, sharesServer: row.sharesServer };
}

async function relationshipsOf(database: Database, userId: bigint) {
  const rows = await database
    .select({
      relationship: schema.relationships,
      user: schema.users,
      ...presenceRuleColumns(database, userId),
    })
    .from(schema.relationships)
    .innerJoin(schema.users, eq(schema.users.id, schema.relationships.targetId))
    .leftJoin(schema.userSettings, eq(schema.userSettings.userId, schema.users.id))
    .where(eq(schema.relationships.userId, userId))
    .limit(1000);

  return {
    relationships: rows.map(({ relationship, user }) => ({
      user: toPublicUser(user),
      type: relationship.type,
      createdAt: relationship.createdAt.toISOString(),
    })),
    rules: new Map(rows.map((row) => [row.user.id.toString(), presenceRuleOf(row)])),
  };
}

/**
 * What's been read of each channel and, in the same query, the channels they have muted
 * (docs/02, `read_states.muted_until`): with no other read for them.
 */
async function readStatesOf(database: Database, userId: bigint, now: number) {
  // Without threads' (docs/03, threads): every thread someone ever opened leaves its row, and
  // they'd take the cap from the channels'. The followed ones come with their threads
  // (`followedThreadsOf`); the rest, when opened. By the primary keys of both tables.
  const rows = await database
    .select({
      channelId: schema.readStates.channelId,
      lastReadMessageId: schema.readStates.lastReadMessageId,
      mentionCount: schema.readStates.mentionCount,
      mutedUntil: schema.readStates.mutedUntil,
    })
    .from(schema.readStates)
    .innerJoin(schema.channels, eq(schema.channels.id, schema.readStates.channelId))
    .where(and(eq(schema.readStates.userId, userId), ne(schema.channels.type, 'thread')))
    .limit(PRIVATE_CHANNELS_LIMIT * 5);

  return {
    readStates: rows.map((row) => ({
      channelId: row.channelId.toString(),
      lastReadMessageId: row.lastReadMessageId?.toString() ?? null,
      mentionCount: row.mentionCount,
    })),
    mutes: rows.flatMap((row): Mute[] => {
      const active = activeMute(row.mutedUntil, now);
      return active ? [{ scope: 'channel', id: row.channelId.toString(), ...active }] : [];
    }),
  };
}

/**
 * The servers, DMs and groups they have muted (docs/02, muting) and, in the same query, their
 * notification level in each server where it isn't the default (docs/02, notification level;
 * Klang 0.0.24): by the `(user_id)` index, only the rows with the mute in the future or a
 * level. What has expired doesn't travel.
 */
async function guildSettingsOf(
  database: Database,
  userId: bigint,
  now: number,
): Promise<{ mutes: Mute[]; levels: GuildNotificationLevel[] }> {
  const rows = await database
    .select({
      guildId: schema.guildMembers.guildId,
      mutedUntil: schema.guildMembers.mutedUntil,
      notificationLevel: schema.guildMembers.notificationLevel,
    })
    .from(schema.guildMembers)
    .where(
      and(
        eq(schema.guildMembers.userId, userId),
        or(
          gt(schema.guildMembers.mutedUntil, new Date(now)),
          isNotNull(schema.guildMembers.notificationLevel),
        ),
      ),
    )
    .limit(PRIVATE_CHANNELS_LIMIT + SERVERS_PER_USER_LIMIT);

  return {
    mutes: rows.flatMap((row): Mute[] => {
      const active = activeMute(row.mutedUntil, now);
      return active ? [{ scope: 'guild', id: row.guildId.toString(), ...active }] : [];
    }),
    levels: rows.flatMap((row): GuildNotificationLevel[] => {
      const level = readNotificationLevel(row.notificationLevel);
      return level === 'mentions' ? [] : [{ guildId: row.guildId.toString(), level }];
    }),
  };
}

/**
 * `watch` takes two laps (docs/01, "Medir el READY"): `queries`, the Postgres part, and
 * `presence`, the voice states, calls and presences that come from Valkey after it.
 *
 * `database` is the gateway's pool; the startup warm-up passes one connection of it at a time
 * (`warm-up.ts`), so every statement of the READY is prepared on all of them.
 */
export async function buildReady(
  userId: bigint,
  sessionId: string,
  watch: Laps = NO_STOPWATCH,
  database: Database = db,
): Promise<ReadyPayload | null> {
  // Everything at once, the person and their settings too (Klang 0.0.26): first those two and
  // then the rest were two round trips in a row before any other query, 13 ms of a READY with
  // Postgres 6 ms away (docs/01, "Medir el READY"). Without the person, the rest is thrown away.
  //
  // And every query in **one** round trip (Klang 0.0.27): none waits for another's answer
  // (the servers and the conversations ask for what's inside them with subqueries), and none
  // changes with the number of servers or conversations, so they're always the same prepared
  // statements (docs/01, "Medir el READY").
  const now = Date.now();
  const [
    [account],
    { relationships, rules: relationshipRules },
    { conversations: privateChannels, pinned, rules: conversationRules },
    { readStates: channelReadStates, mutes: mutedChannels },
    { servers: guilds, threads: followedThreads },
    unread,
    { warnings, featureLimits },
    subscription,
    { mutes: mutedGuilds, levels: notificationLevels },
  ] = await Promise.all([
    // The person and their settings, by both primary keys.
    database
      .select({ user: schema.users, settings: schema.userSettings })
      .from(schema.users)
      .leftJoin(schema.userSettings, eq(schema.userSettings.userId, schema.users.id))
      .where(eq(schema.users.id, userId))
      .limit(1),
    relationshipsOf(database, userId),
    privateChannelsOf(database, userId),
    readStatesOf(database, userId, now),
    serverViewsOf(database, userId, timeouts),
    unreadNotifications(database, userId),
    decisionsInForce(database, userId),
    getMySubscription(database, userId),
    guildSettingsOf(database, userId, now),
  ]);
  watch.lap('queries');
  const user = account?.user;
  const settings = account?.settings;
  if (!user || !settings) return null;

  // The status that travels in the snapshot is the **effective** one, not the Postgres
  // column: the column says what the person chose to appear as and doesn't know they closed
  // the window two hours ago. It's resolved here, in a single pass through Valkey.
  // Oneself is left out: for you, your **chosen** status applies. Seeing yourself "offline"
  // in your own bar while you're using the app would make no sense at all.
  const readStates = [
    ...channelReadStates,
    ...followedThreads.flatMap(({ row, lastReadMessageId, mentionCount }) =>
      lastReadMessageId === null && mentionCount === 0
        ? []
        : [
            {
              channelId: row.id.toString(),
              lastReadMessageId: lastReadMessageId?.toString() ?? null,
              mentionCount,
            },
          ],
    ),
  ];
  const self = toSelfUser(user);
  const seen = [
    ...relationships.map((relationship) => relationship.user),
    ...privateChannels.flatMap((channel) => channel.recipients),
  ];
  // DMs and groups too: a call is being in voice in their channel. The three at once.
  const [voiceStates, calls, presences] = await Promise.all([
    visibleVoiceStates(userId, [
      ...guilds.map((guild) => BigInt(guild.id)),
      ...privateChannels.map((channel) => BigInt(channel.guildId)),
    ]),
    callsOf(privateChannels.flatMap((channel) => channel.channelId ?? [])),
    publicPresencesOf([...new Set(seen.map((person) => BigInt(person.id)))]),
  ]);
  // Who sees whose status (Klang 0.0.28, R6), per viewer: the READY is built per person anyway.
  // Whoever doesn't see someone gets them offline, with no game and no custom status, as the
  // paths of the fanout give them (docs/03, who sees your status).
  const friends = new Set(
    relationships.flatMap((relationship) =>
      relationship.type === 'friend' ? [relationship.user.id] : [],
    ),
  );
  for (const [id, presence] of presences) {
    if (presence.status === 'offline') continue;
    const rule = relationshipRules.get(id) ?? conversationRules.get(id);
    const viewer = {
      self: false,
      friends: friends.has(id),
      sharesServer: rule?.sharesServer ?? false,
    };
    if (!isPresenceVisibleTo(rule?.audience ?? DEFAULT_PRESENCE_AUDIENCE, viewer)) {
      presences.set(id, { status: 'offline', activity: null, customStatus: null });
    }
  }
  for (const person of seen) {
    person.status = presences.get(person.id)?.status ?? 'offline';
  }
  watch.lap('presence');
  // And what they're playing: only whoever plays, shares it and isn't invisible (publicPresencesOf).
  const activities = [...presences].flatMap(([id, presence]) =>
    presence.activity ? [{ userId: id, ...presence.activity }] : [],
  );
  // And their custom status (Klang 0.0.28), with the same rule.
  const customStatuses = [...presences].flatMap(([id, presence]) =>
    presence.customStatus ? [{ userId: id, ...presence.customStatus }] : [],
  );

  return {
    sessionId,
    resumeUrl: env.GATEWAY_PUBLIC_URL,
    user: self,
    settings: {
      userId: settings.userId.toString(),
      theme: settings.theme,
      density: settings.density,
      locale: isLanguage(settings.locale) ? settings.locale : null,
      inputDeviceId: settings.inputDeviceId,
      outputDeviceId: settings.outputDeviceId,
      inputVolume: settings.inputVolume,
      outputVolume: settings.outputVolume,
      pttEnabled: settings.pttEnabled,
      pttKeybind: settings.pttKeybind,
      noiseSuppression: settings.noiseSuppression,
      developerMode: settings.developerMode,
      showActivity: settings.showActivity,
      showRecentGames: settings.showRecentGames,
      showInServerStats: settings.showInServerStats,
      directMessagesFrom: settings.directMessagesFrom,
      // Klang 0.0.28 (R1, R2, R6, R5).
      friendRequestsFrom: settings.friendRequestsFrom,
      messageRequests: settings.messageRequests,
      presenceAudience: settings.presenceAudience,
      showMutuals: settings.showMutuals,
      notificationPreferences: readNotificationPreferences(settings.notificationPreferences),
      ...appearanceFromSettings(settings),
    },
    relationships,
    readStates,
    guilds,
    voiceStates,
    calls,
    privateChannels,
    subscription,
    unreadNotifications: unread,
    pendingWarnings: warnings,
    activities,
    customStatuses,
    mutes: [...mutedGuilds, ...mutedChannels],
    notificationLevels,
    pinnedConversations: pinned,
    featureLimits,
    // From the gateway's memory, without a query (banners.ts).
    banners: currentBanners().map((banner) => ({ ...banner, text: { ...banner.text } })),
    // The edition and what this instance has (0.0.30, docs/14): a constant, from the variables.
    instance,
  };
}

/**
 * The bell's counter. It counts up to one more than the cap, just enough to know "99+" has
 * to be shown, without scanning the unread ones of someone who never opens them.
 */
async function unreadNotifications(database: Database, userId: bigint): Promise<number> {
  const rows = await database
    .select({ id: schema.notifications.id })
    .from(schema.notifications)
    .where(and(eq(schema.notifications.userId, userId), isNull(schema.notifications.readAt)))
    .limit(UNREAD_CAP + 1);
  return rows.length;
}

/**
 * The staff's decisions that the READY carries (docs/03, decisions, limits and banner), in
 * **one** query by `platform_sanctions_user_id_idx` (`LIMIT 50`): the warnings not yet
 * acknowledged (if they were offline, they see them now), with their whole notice, and the
 * feature limits in force (to explain in place why something can't be done).
 */
async function decisionsInForce(
  database: Database,
  userId: bigint,
): Promise<{ warnings: ReadyPayload['pendingWarnings']; featureLimits: FeatureLimit[] }> {
  const now = new Date();
  const rows = await database
    .select({
      sanction: schema.platformSanctions,
      // Whether it was already appealed, in the same query (Klang 0.0.27; it was a second one
      // in a row whenever there was a warning to show). `reports` has no index on
      // `sanction_id` (neither had that query): it only runs for the rows that come, almost always
      // none, and Postgres hashes it once for all of them.
      appealed: exists(
        database
          .select({ id: schema.reports.id })
          .from(schema.reports)
          .where(
            and(
              eq(schema.reports.targetType, 'appeal'),
              eq(schema.reports.sanctionId, schema.platformSanctions.id),
            ),
          ),
      ).mapWith(Boolean),
    })
    .from(schema.platformSanctions)
    .where(
      and(
        eq(schema.platformSanctions.userId, userId),
        isNull(schema.platformSanctions.revokedAt),
        or(
          and(
            eq(schema.platformSanctions.type, 'warning'),
            isNull(schema.platformSanctions.acknowledgedAt),
          ),
          and(
            eq(schema.platformSanctions.type, 'feature_limit'),
            gt(schema.platformSanctions.expiresAt, now),
          ),
        ),
      ),
    )
    .orderBy(asc(schema.platformSanctions.id))
    .limit(50);
  const appealed = new Set(rows.flatMap((row) => (row.appealed ? [row.sanction.id] : [])));
  const sanctions = rows.map((row) => row.sanction);
  const pending = sanctions.filter((row) => row.type === 'warning').slice(0, 10);
  const warnings = pending.map((row) => {
    const notice = row.notice === null ? null : decisionNoticeContentSchema.safeParse(row.notice);
    return {
      id: row.id.toString(),
      type: row.type,
      // Restricted: neither the team's note nor the code (the API's `visibleReasonCode`, docs/18).
      reason: row.treatment === 'restricted' ? '' : row.reason,
      expiresAt: null,
      createdAt: row.createdAt.toISOString(),
      appealed: appealed.has(row.id),
      reasonCode:
        row.treatment === 'restricted' ? null : ((row.reasonCode as ReasonCode | null) ?? null),
      treatment: row.treatment,
      limits: row.limits,
      // The stored shape, read back as it's validated.
      notice: notice?.success === true ? notice.data : null,
      revokedAt: null,
    };
  });
  // One per kind, the one that lasts longest (the API's `limitsOf`, validity.ts).
  const byKind = new Map<FeatureLimitKind, FeatureLimit>();
  for (const row of sanctions) {
    if (row.type !== 'feature_limit' || row.expiresAt === null) continue;
    for (const kind of row.limits ?? []) {
      const current = byKind.get(kind);
      if (current && Date.parse(current.until) >= row.expiresAt.getTime()) continue;
      byKind.set(kind, { kind, until: row.expiresAt.toISOString(), decision: row.id.toString() });
    }
  }
  return { warnings, featureLimits: [...byKind.values()] };
}
