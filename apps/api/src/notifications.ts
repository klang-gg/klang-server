/**
 * Notifications (docs/00, docs/02): writing them, counting them and notifying through the
 * gateway.
 *
 * Postgres first and the event after, like everything: if the event gets
 * lost, the bell is rebuilt with READY and the list is fetched when opening it.
 */
import {
  and,
  desc,
  eq,
  exists,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  or,
  resolveForMany,
  schema,
  sql,
} from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  Permission,
  emojisAsText,
  fromTimestamp,
  showsInNotifications,
  generate,
  has,
  readNotificationPreferences,
  timestampOf,
  type Notification,
  type NotificationData,
  type NotificationType,
} from '@klang/shared';

import { db } from './db.js';
import { publishToUser } from './gateway.js';
import { proxiedAvatarUrl } from './image-proxy.js';
import type { Mentions } from './mentions.js';
import { toPublicUser } from './serializers.js';

type Row = typeof schema.notifications.$inferSelect;

export interface NewNotification {
  readonly userId: bigint;
  readonly type: NotificationType;
  readonly actorId?: bigint | null;
  readonly guildId?: bigint | null;
  readonly channelId?: bigint | null;
  readonly messageId?: bigint | null;
  readonly sanctionId?: bigint | null;
  readonly reportId?: bigint | null;
  readonly data?: NotificationData;
}

const PAGE = 30;

/** The rows, with whoever caused them, as the client sees them. */
/**
 * What a notification carries, as handed out: a webhook's avatar from another site (a message's
 * `avatar_url`) goes through the image proxy (docs/09, 0.0.25), like in the message. Stored as
 * it was published.
 */
function dataOf(data: Row['data']): NotificationData {
  const webhook: unknown = data?.['webhook'];
  if (data === null || typeof webhook !== 'object' || webhook === null) return data ?? {};
  const { name, avatarUrl: before } = webhook as { readonly name?: unknown; avatarUrl?: unknown };
  if (typeof name !== 'string' || typeof before !== 'string') return data;
  const avatarUrl = proxiedAvatarUrl(before);
  return avatarUrl === before ? data : { ...data, webhook: { name, avatarUrl } };
}

async function serialize(rows: readonly Row[]): Promise<Notification[]> {
  const actorIds = [...new Set(rows.flatMap((f) => (f.actorId === null ? [] : [f.actorId])))];
  const actors =
    actorIds.length === 0
      ? []
      : await db
          .select()
          .from(schema.users)
          .where(inArray(schema.users.id, actorIds))
          .limit(actorIds.length);
  const byId = new Map(actors.map((u) => [u.id, toPublicUser(u)]));

  return rows.map((f) => ({
    id: f.id.toString(),
    type: f.type,
    actor: f.actorId === null ? null : (byId.get(f.actorId) ?? null),
    guildId: f.guildId?.toString() ?? null,
    channelId: f.channelId?.toString() ?? null,
    messageId: f.messageId?.toString() ?? null,
    sanctionId: f.sanctionId?.toString() ?? null,
    reportId: f.reportId?.toString() ?? null,
    data: dataOf(f.data),
    read: f.readAt !== null,
    createdAt: new Date(timestampOf(f.id)).toISOString(),
  }));
}

/**
 * The types that always get in: staff warnings and decisions, updates on your reports, and the
 * answer to your request to join the bots beta.
 */
const ALWAYS: ReadonlySet<NotificationType> = new Set([
  'warning',
  'report_update',
  'decision',
  'bot_beta_request',
]);

/**
 * The row of a staff notification, to insert it inside the transaction that writes its
 * decision (docs/09: the decision, its note, its notice and its notification together); it's
 * published afterwards with `publishNotificationRows`. Staff ones always get in.
 */
export function staffNotificationRow(n: NewNotification): typeof schema.notifications.$inferInsert {
  return {
    id: generate(),
    userId: n.userId,
    type: n.type,
    actorId: null,
    guildId: n.guildId ?? null,
    channelId: n.channelId ?? null,
    messageId: null,
    sanctionId: n.sanctionId ?? null,
    reportId: n.reportId ?? null,
    data: n.data ?? null,
  };
}

/** Sends some already written to their recipients (`NOTIFICATION_CREATE`). */
export async function publishNotificationRows(rows: readonly Row[]): Promise<void> {
  if (rows.length === 0) return;
  const serialized = await serialize(rows);
  await Promise.all(
    rows.map((row, i) =>
      publishToUser(row.userId, GatewayEvent.NOTIFICATION_CREATE, serialized[i]),
    ),
  );
}

/**
 * Drops the ones their recipient turned off in Settings › Notifications › In Klang
 * (docs/02, `notification_preferences`): they aren't created, so they're neither counted
 * in the bell nor sent through the gateway. One query by primary key, and only if there's
 * any that can be turned off.
 */
async function wantedOnly(
  incoming: readonly NewNotification[],
): Promise<readonly NewNotification[]> {
  const recipients = [...new Set(incoming.filter((n) => !ALWAYS.has(n.type)).map((n) => n.userId))];
  if (recipients.length === 0) return incoming;
  const rows = await db
    .select({
      userId: schema.userSettings.userId,
      preferences: schema.userSettings.notificationPreferences,
    })
    .from(schema.userSettings)
    .where(inArray(schema.userSettings.userId, recipients))
    .limit(recipients.length);
  const byUser = new Map(rows.map((f) => [f.userId, readNotificationPreferences(f.preferences)]));
  return incoming.filter((n) => {
    const theirs = byUser.get(n.userId);
    return theirs === undefined || showsInNotifications(theirs, n.type);
  });
}

/**
 * The freshly written ones whose message their recipient has already read, which become
 * read.
 *
 * A message's ones are written after responding to the send (`notifyMessage`): whoever
 * has the channel open marks it as read with its `MESSAGE_CREATE`, and that can arrive
 * before the notification. Without this it was born unread and nothing marked it again:
 * the bell notified about something you had already seen. It's checked after inserting,
 * not before: that way, if the read arrives in between, either this statement sees it or
 * its `markReadOnChannelsRead` sees the row.
 */
async function alreadyRead(rows: readonly Row[]): Promise<ReadonlySet<bigint>> {
  const fromMessage = rows.filter((f) => f.channelId !== null && f.messageId !== null);
  if (fromMessage.length === 0) return new Set();
  const marked = await db
    .update(schema.notifications)
    .set({ readAt: new Date() })
    .where(
      and(
        inArray(
          schema.notifications.id,
          fromMessage.map((f) => f.id),
        ),
        isNull(schema.notifications.readAt),
        exists(
          db
            .select({ one: sql`1` })
            .from(schema.readStates)
            .where(
              and(
                eq(schema.readStates.userId, schema.notifications.userId),
                eq(schema.readStates.channelId, schema.notifications.channelId),
                gte(schema.readStates.lastReadMessageId, schema.notifications.messageId),
              ),
            ),
        ),
      ),
    )
    .returning({ id: schema.notifications.id });
  return new Set(marked.map((f) => f.id));
}

/**
 * The ones whose message their recipient had already read before writing them, which are
 * written read. `alreadyRead` alone left a gap: a list requested between the insert and its
 * update saw them unread. One query by primary key, and only for those from a message.
 */
async function readBeforeWriting(
  incoming: readonly NewNotification[],
): Promise<ReadonlySet<number>> {
  const fromMessage = incoming.flatMap((n, i) =>
    n.channelId == null || n.messageId == null
      ? []
      : [{ i, userId: n.userId, channelId: n.channelId, messageId: n.messageId }],
  );
  if (fromMessage.length === 0) return new Set();
  const states = await db
    .select({
      userId: schema.readStates.userId,
      channelId: schema.readStates.channelId,
      lastReadMessageId: schema.readStates.lastReadMessageId,
    })
    .from(schema.readStates)
    .where(
      or(
        ...fromMessage.map((n) =>
          and(eq(schema.readStates.userId, n.userId), eq(schema.readStates.channelId, n.channelId)),
        ),
      ),
    )
    .limit(fromMessage.length);
  const lastRead = new Map(
    states.map((s) => [`${s.userId.toString()}:${s.channelId.toString()}`, s.lastReadMessageId]),
  );
  return new Set(
    fromMessage
      .filter((n) => {
        const last = lastRead.get(`${n.userId.toString()}:${n.channelId.toString()}`);
        return last != null && last >= n.messageId;
      })
      .map((n) => n.i),
  );
}

/** Writes a few and sends them to each recipient (except the ones they don't want). */
export async function notify(all: readonly NewNotification[]): Promise<void> {
  if (all.length === 0) return;
  const incoming = await wantedOnly(all);
  if (incoming.length === 0) return;
  const readFirst = await readBeforeWriting(incoming);
  const rows = await db
    .insert(schema.notifications)
    .values(
      incoming.map((n, i) => ({
        id: generate(),
        readAt: readFirst.has(i) ? new Date() : null,
        userId: n.userId,
        type: n.type,
        actorId: n.actorId ?? null,
        guildId: n.guildId ?? null,
        channelId: n.channelId ?? null,
        messageId: n.messageId ?? null,
        sanctionId: n.sanctionId ?? null,
        reportId: n.reportId ?? null,
        data: n.data ?? null,
      })),
    )
    .returning();
  const readAlready = await alreadyRead(rows);
  const serialized = await serialize(
    rows.map((f) => (readAlready.has(f.id) ? { ...f, readAt: new Date() } : f)),
  );
  await Promise.all(
    rows.map((row, i) =>
      publishToUser(row.userId, GatewayEvent.NOTIFICATION_CREATE, serialized[i]),
    ),
  );
}

export async function listNotifications(userId: bigint, before: bigint | undefined) {
  const rows = await db
    .select()
    .from(schema.notifications)
    .where(
      and(
        eq(schema.notifications.userId, userId),
        before === undefined ? undefined : lt(schema.notifications.id, before),
      ),
    )
    .orderBy(desc(schema.notifications.id))
    .limit(PAGE);
  return serialize(rows);
}

/** Marks as read the ones given (or all) and tells their other tabs. */
export async function markNotificationsRead(
  userId: bigint,
  ids: readonly bigint[] | null,
): Promise<void> {
  const read = await db
    .update(schema.notifications)
    .set({ readAt: new Date() })
    .where(
      and(
        eq(schema.notifications.userId, userId),
        isNull(schema.notifications.readAt),
        ids === null ? undefined : inArray(schema.notifications.id, [...ids]),
      ),
    )
    .returning({ id: schema.notifications.id });
  // "All" is always announced, even if none was left: if a session thinks it has some
  // unread (a lost notice or one that arrived out of order), this brings it to zero with
  // the others.
  if (ids !== null && read.length === 0) return;
  await publishToUser(userId, GatewayEvent.NOTIFICATIONS_READ, {
    ids: ids === null ? null : read.map((f) => f.id.toString()),
  });
}

/**
 * Reading a channel means having seen its mentions and replies up to that message: the
 * bell can't keep notifying about something you've already read.
 */
export async function markReadOnChannelRead(
  userId: bigint,
  channelId: bigint,
  upTo: bigint,
): Promise<void> {
  await markReadOnChannelsRead(userId, [{ channelId, messageId: upTo }]);
}

/** The same with several channels at once: a single statement and a single notice. */
export async function markReadOnChannelsRead(
  userId: bigint,
  reads: readonly { readonly channelId: bigint; readonly messageId: bigint }[],
): Promise<void> {
  if (reads.length === 0) return;
  const read = await db
    .update(schema.notifications)
    .set({ readAt: new Date() })
    .where(
      and(
        eq(schema.notifications.userId, userId),
        isNull(schema.notifications.readAt),
        or(
          ...reads.map(({ channelId, messageId }) =>
            and(
              eq(schema.notifications.channelId, channelId),
              lte(schema.notifications.messageId, messageId),
            ),
          ),
        ),
      ),
    )
    .returning({ id: schema.notifications.id });
  if (read.length === 0) return;
  await publishToUser(userId, GatewayEvent.NOTIFICATIONS_READ, {
    ids: read.map((f) => f.id.toString()),
  });
}

/**
 * How long after its message a bell row of it is written: `notifyMessage` runs right after the
 * message is sent, in the same process (send-message.ts), so its rows' snowflakes come within
 * seconds of the message's. Two minutes is the window that finds them by the primary key.
 */
const BELL_WINDOW_MS = 2 * 60_000;

/**
 * A message's bell rows (mentions and replies) that carry its excerpt, by a range of the
 * primary key from the message's own time: `notifications` has no index on `message_id`, and
 * this reads at most two minutes' worth of rows, however old the message is.
 */
function excerptRowsOf(messageId: bigint) {
  const at = timestampOf(messageId);
  return and(
    gte(schema.notifications.id, fromTimestamp(at)),
    lte(schema.notifications.id, fromTimestamp(at + BELL_WINDOW_MS)),
    eq(schema.notifications.messageId, messageId),
    // Raw SQL: Drizzle has no builder for jsonb's `?` ("has this key").
    sql`${schema.notifications.data} ? 'excerpt'`,
  );
}

/**
 * A deleted message's text leaves the bell too (docs/09, the 0.0.22 review): its excerpt is
 * dropped from the notifications it caused, in the transaction that turns it into a tombstone,
 * so neither the bell nor the GDPR export keep what the author deleted. Only a message that
 * mentioned someone or replied to someone can have them (`notifyMessage`): any other skips the
 * query. Open bells drop it when `MESSAGE_DELETE` arrives (the web's `onMessagesDeleted`).
 */
export async function forgetExcerpts(
  tx: Pick<typeof db, 'update'>,
  row: {
    readonly id: bigint;
    readonly mentionUserIds: readonly bigint[];
    readonly replyToId: bigint | null;
  },
): Promise<void> {
  if (row.mentionUserIds.length === 0 && row.replyToId === null) return;
  await tx
    .update(schema.notifications)
    // Raw SQL: Drizzle has no builder for jsonb's `-` (remove a key).
    .set({ data: sql`${schema.notifications.data} - 'excerpt'` })
    .where(excerptRowsOf(row.id));
}

/**
 * An edited message's excerpt, rewritten in the notifications it caused: the bell shows what
 * it says now, not what it said. In the background (the edit doesn't wait for it); the bells
 * already open keep the old one until they load again.
 */
export async function refreshExcerpts(
  messageId: bigint,
  guildId: bigint,
  content: string,
): Promise<void> {
  const excerpt = await readableExcerpt(content, guildId);
  await db
    .update(schema.notifications)
    // Raw SQL: Drizzle has no builder for `jsonb_set`.
    .set({
      data: sql`jsonb_set(${schema.notifications.data}, '{excerpt}', to_jsonb(${excerpt}::text))`,
    })
    .where(excerptRowsOf(messageId));
}

/**
 * The excerpt as it reads: `<@id>` becomes `@Name` and `<@&id>` becomes `@role`. The bell
 * doesn't have at hand the names of a server that may not be open. It's stored once for
 * all the mentioned users: if someone no longer exists, in English (`@someone`).
 *
 * Only roles of **this** server (`guildId`): `<@&id>` with another server's role id used to
 * reveal its name in the bell (docs/09, the 0.0.22 review). Another's stays `@role`.
 */
export async function readableExcerpt(content: string, guildId: bigint): Promise<string> {
  const short = content.slice(0, 400);
  const users = [...short.matchAll(/<@(\d{1,20})>/g)].map((m) => BigInt(m[1] ?? '0'));
  const roles = [...short.matchAll(/<@&(\d{1,20})>/g)].map((m) => BigInt(m[1] ?? '0'));
  const [userNames, roleNames] = await Promise.all([
    users.length === 0
      ? []
      : db
          .select({ id: schema.users.id, name: schema.users.displayName })
          .from(schema.users)
          .where(inArray(schema.users.id, users))
          .limit(users.length),
    roles.length === 0
      ? []
      : db
          .select({ id: schema.roles.id, name: schema.roles.name })
          .from(schema.roles)
          .where(and(inArray(schema.roles.id, roles), eq(schema.roles.guildId, guildId)))
          .limit(roles.length),
  ]);
  const byUser = new Map(userNames.map((f) => [f.id.toString(), f.name]));
  const byRole = new Map(roleNames.map((f) => [f.id.toString(), f.name]));
  // Custom emojis, as :name:: the bell is text (docs/02, server emojis).
  return emojisAsText(short)
    .replaceAll(/<@&(\d{1,20})>/g, (_, id: string) => `@${byRole.get(id) ?? 'role'}`)
    .replaceAll(/<@(\d{1,20})>/g, (_, id: string) => `@${byUser.get(id) ?? 'someone'}`)
    .slice(0, 200);
}

/**
 * Direct mentions and replies of a freshly sent message.
 *
 * Only `@user` and replying to someone: `@everyone` and `@role` stay in the channel's
 * counter (docs/02). Not to the author, nor to whoever can't see the channel, nor to
 * whoever blocked the author. It's called after responding: it can't delay the send.
 */
export async function notifyMessage(options: {
  readonly guildId: bigint;
  readonly channelId: bigint;
  readonly messageId: bigint;
  /** `null` in a webhook's message: `webhook` says who it's from. */
  readonly authorId: bigint | null;
  readonly webhook?: { readonly name: string; readonly avatarUrl: string | null } | undefined;
  readonly content: string;
  readonly mentions: Mentions;
  readonly replyToId: bigint | null;
}): Promise<void> {
  let repliedTo: bigint | null = null;
  if (options.replyToId !== null) {
    const [original] = await db
      .select({ authorId: schema.messages.authorId, type: schema.messages.type })
      .from(schema.messages)
      .where(eq(schema.messages.id, options.replyToId))
      .limit(1);
    // Replying to an AutoMod alert doesn't notify whoever triggered it: they're its
    // "author", but the conversation belongs to the moderators.
    repliedTo = original?.type === 'automod_alert' ? null : (original?.authorId ?? null);
  }

  const types = new Map<bigint, NotificationType>();
  // If they reply to you and also mention you, it's a reply: a single notification.
  for (const userId of options.mentions.userIds) types.set(userId, 'mention');
  if (repliedTo !== null) types.set(repliedTo, 'reply');
  const { authorId } = options;
  if (authorId !== null) types.delete(authorId);
  if (types.size === 0) return;

  const candidates = [...types.keys()];
  const [permissions, blocks, place, excerpt] = await Promise.all([
    resolveForMany(db, {
      guildId: options.guildId,
      channelId: options.channelId,
      userIds: candidates,
    }),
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
              inArray(schema.relationships.userId, candidates),
            ),
          )
          .limit(candidates.length),
    db
      .select({
        channel: schema.channels.name,
        guild: schema.guilds.name,
        type: schema.guilds.type,
        // In a DM, who has it in their message requests (Klang 0.0.28, R2): a request doesn't
        // notify. Two rows at most, by the `guild_members` key, in the same query.
        inRequests: sql<string[] | null>`(select array_agg(${schema.guildMembers.userId}::text)
          from ${schema.guildMembers}
          where ${schema.guilds.type} = 'dm' and ${schema.guildMembers.guildId} = ${schema.guilds.id}
            and ${schema.guildMembers.requestSince} is not null)`,
      })
      .from(schema.channels)
      .innerJoin(schema.guilds, eq(schema.guilds.id, schema.channels.guildId))
      .where(eq(schema.channels.id, options.channelId))
      .limit(1),
    readableExcerpt(options.content, options.guildId),
  ]);
  const blocked = new Set(blocks.map((b) => b.userId));
  const site = place[0];
  const inRequests = new Set(site?.inRequests ?? []);
  const inServer = site?.type === 'server';

  await notify(
    candidates
      .filter(
        (userId) =>
          !blocked.has(userId) &&
          !inRequests.has(userId.toString()) &&
          has(permissions.get(userId.toString()) ?? 0n, Permission.VIEW_CHANNEL),
      )
      .map((userId) => ({
        userId,
        type: types.get(userId) ?? 'mention',
        actorId: authorId,
        guildId: options.guildId,
        channelId: options.channelId,
        messageId: options.messageId,
        data: {
          excerpt: excerpt,
          channel: inServer ? site.channel : null,
          server: inServer ? site.guild : null,
          ...(options.webhook === undefined ? {} : { webhook: options.webhook }),
        },
      })),
  );
}
