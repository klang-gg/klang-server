/**
 * Platform moderation (phase 6, docs/07): reports. The decisions (sanctions, removals and
 * limits) live in decisions.ts since 0.0.22.
 */
import { and, eq, isNull, listMessagesForSnapshot, schema, sql } from '@klang/db';
import {
  ErrorCode,
  REPORT_REASON_PRIORITIES,
  generate,
  type ReportSnapshot,
  type CreateReport,
  type SnapshotMessage,
  type MyReport,
  type ReportOutcome,
} from '@klang/shared';

import { purgeFromCdn } from './cdn.js';
import { db } from './db.js';
import { isInDiscovery } from './discovery.js';
import { ApiError } from './errors.js';
import { notify } from './notifications.js';
import { requireChannelAccess, requireGuildMembership } from './permissions.js';
import { blockUser } from './relationships.js';
import { announce } from './routes/relationships.js';
import { imageKeyOf, deleteObject, publicUrlFor } from './storage.js';
import { phase } from './timing.js';

/** Whether they've already appealed that decision (it can be done once). */
export async function alreadyAppealed(sanctionId: bigint): Promise<boolean> {
  const [row] = await db
    .select({ id: schema.reports.id })
    .from(schema.reports)
    .where(and(eq(schema.reports.targetType, 'appeal'), eq(schema.reports.sanctionId, sanctionId)))
    .limit(1);
  return row !== undefined;
}

/**
 * Files the appeal of a decision, once: into the staff's queue as an `appeal`. Both appeal
 * routes (the sanction in force and any decision) go through here. Checking and inserting
 * happen under a transaction-level advisory lock per decision: without it, two requests at
 * once both saw no appeal and both inserted one (docs/09, the 0.0.22 review). An advisory
 * lock rather than a unique index: it needs no migration over `reports`, and a duplicate
 * already in the table (from before) doesn't stop the deploy. Raw SQL because Drizzle has no
 * builder for `pg_advisory_xact_lock`; the key is hashed like the gift codes' one (overture.ts).
 */
export async function fileAppeal(input: {
  readonly sanctionId: bigint;
  readonly userId: bigint;
  readonly guildId?: bigint | null;
  readonly text: string;
  /** What the person reads if they had already appealed it. */
  readonly already: string;
}): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`appeal:${input.sanctionId.toString()}`}))`,
    );
    const [existing] = await tx
      .select({ id: schema.reports.id })
      .from(schema.reports)
      .where(
        and(
          eq(schema.reports.targetType, 'appeal'),
          eq(schema.reports.sanctionId, input.sanctionId),
        ),
      )
      .limit(1);
    // `appeal`: the client reads it.
    if (existing) throw new ApiError(ErrorCode.INVALID_BODY, 400, { appeal: input.already });
    await tx.insert(schema.reports).values({
      id: generate(),
      reporterId: input.userId,
      targetType: 'appeal',
      targetUserId: input.userId,
      guildId: input.guildId ?? null,
      sanctionId: input.sanctionId,
      reason: 'other',
      comment: input.text,
      priority: REPORT_REASON_PRIORITIES.harassment,
    });
  });
}

// --- Reports ---

/** How many messages on each side are copied as context of a reported message. */
const CONTEXT = 5;

function copy(
  messages: Awaited<ReturnType<typeof listMessagesForSnapshot>>,
  reportedId: bigint,
): SnapshotMessage[] {
  return messages.map((m) => ({
    id: m.id.toString(),
    authorId: m.authorId?.toString() ?? null,
    authorName: m.webhook?.name ?? m.authorName ?? 'Deleted user',
    content: m.deletedAt === null ? m.content : '',
    createdAt: m.createdAt.toISOString(),
    attachments: m.attachments.map((a) => ({
      filename: a.filename,
      contentType: a.contentType,
      url: publicUrlFor(a.r2Key),
    })),
    reported: m.id === reportedId,
    // A webhook's message (0.0.23): which webhook, and its embeds, which are part of what it said.
    ...(m.webhook === null
      ? {}
      : { webhook: { id: m.webhook.id.toString(), name: m.webhook.name } }),
    ...(m.richEmbeds === null || m.richEmbeds.length === 0 ? {} : { richEmbeds: m.richEmbeds }),
    // A bot's components (0.0.27): a v2 message's whole text is in them.
    ...(m.components === null || m.components.length === 0 ? {} : { components: m.components }),
  }));
}

/**
 * Creates a report. It checks the reporter can see what they report, copies what's
 * reported (and its context) so it isn't lost if deleted, and blocks the author if asked.
 */
export async function createReport(
  reporterId: bigint,
  input: CreateReport & { comment: string; block: boolean },
) {
  let snapshot: ReportSnapshot;
  let targetUserId: bigint | null = null;
  let guildId: bigint | null = null;
  let channelId: bigint | null = null;
  let messageId: bigint | null = null;

  if (input.targetType === 'message') {
    const reportedId = BigInt(input.messageId);
    messageId = reportedId;
    const [message] = await db
      .select({ channelId: schema.messages.channelId, authorId: schema.messages.authorId })
      .from(schema.messages)
      .where(eq(schema.messages.id, messageId))
      .limit(1);
    if (!message) throw new ApiError(ErrorCode.UNKNOWN_MESSAGE, 404);
    // Only what can be seen is reported.
    const access = await phase('permissions', () =>
      requireChannelAccess(message.channelId, reporterId),
    );
    channelId = message.channelId;
    guildId = access.guildId;
    targetUserId = message.authorId;
    if (targetUserId === reporterId) throw new ApiError(ErrorCode.INVALID_BODY, 400);
    const [guild] = await db
      .select({ name: schema.guilds.name, type: schema.guilds.type })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, access.guildId))
      .limit(1);
    // In a thread (docs/02, threads): its channel and the thread, so the staff knows where.
    const thread = access.parent === null ? null : access.channel;
    snapshot = {
      channelName: guild?.type === 'server' ? (access.parent ?? access.channel).name : null,
      ...(thread === null ? {} : { thread: { id: thread.id.toString(), name: thread.name } }),
      guildName: guild?.type === 'server' ? guild.name : null,
      messages: copy(
        await phase('snapshot', () =>
          listMessagesForSnapshot(db, message.channelId, reportedId, CONTEXT),
        ),
        reportedId,
      ),
    };
  } else if (input.targetType === 'user') {
    targetUserId = BigInt(input.userId);
    if (targetUserId === reporterId) throw new ApiError(ErrorCode.INVALID_BODY, 400);
    const [user] = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, targetUserId))
      .limit(1);
    if (!user) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);
    snapshot = {
      channelName: null,
      guildName: null,
      messages: [],
      user: {
        displayName: user.displayName,
        username: user.username,
        bio: user.bio,
        avatarUrl: user.avatarUrl,
        bannerUrl: user.bannerUrl,
      },
    };
  } else if (input.targetType === 'application') {
    // A bot's application (Klang 0.0.28, D.10): what it shows to anyone (its profile, its
    // install screen), so anyone can report it. Its id is its bot's: `target_user_id` is the bot,
    // which the panel opens with its application.
    const applicationId = BigInt(input.applicationId);
    const [found] = await db
      .select({ application: schema.applications, bot: schema.users })
      .from(schema.applications)
      .innerJoin(schema.users, eq(schema.users.id, schema.applications.id))
      .where(and(eq(schema.applications.id, applicationId), isNull(schema.applications.deletedAt)))
      .limit(1);
    if (!found) throw new ApiError(ErrorCode.UNKNOWN_APPLICATION, 404);
    const { application, bot } = found;
    // Your own application isn't reported.
    if (application.ownerId === reporterId) throw new ApiError(ErrorCode.INVALID_BODY, 400);
    targetUserId = bot.id;
    snapshot = {
      channelName: null,
      guildName: null,
      messages: [],
      user: {
        displayName: bot.displayName,
        username: bot.username,
        bio: bot.bio,
        avatarUrl: bot.avatarUrl,
        bannerUrl: bot.bannerUrl,
      },
      application: {
        id: application.id.toString(),
        name: application.name,
        description: application.description,
        iconUrl: bot.avatarUrl,
        verified: application.verifiedAt !== null,
        ownerId: application.ownerId.toString(),
      },
    };
  } else {
    guildId = BigInt(input.guildId);
    // What can be seen is reported: a server you're in, or one listed in Discovery
    // (docs/00), which anyone sees without being inside.
    if (!(await isInDiscovery(guildId))) await requireGuildMembership(guildId, reporterId);
    const [guild] = await db
      .select()
      .from(schema.guilds)
      .where(eq(schema.guilds.id, guildId))
      .limit(1);
    if (guild?.type !== 'server') throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
    targetUserId = guild.ownerId;
    snapshot = {
      channelName: null,
      guildName: guild.name ?? '',
      messages: [],
      server: {
        name: guild.name ?? '',
        memberCount: guild.memberCount,
        iconUrl: guild.iconUrl,
        bannerUrl: guild.bannerUrl,
        // What it shows in Discovery, if it opts in: it's public text that can be reported.
        ...(guild.discoverable
          ? {
              discovery: {
                description: guild.discoveryDescription,
                category: guild.discoveryCategory,
                tags: guild.discoveryTags,
              },
            }
          : {}),
      },
    };
  }

  const [row] = await phase('insert', () =>
    db
      .insert(schema.reports)
      .values({
        id: generate(),
        reporterId,
        targetType: input.targetType,
        targetUserId,
        guildId,
        channelId,
        messageId,
        reason: input.reason,
        comment: input.comment,
        snapshot: snapshot as unknown as Record<string, unknown>,
        priority: REPORT_REASON_PRIORITIES[input.reason],
      })
      .returning(),
  );
  if (!row) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);

  if (input.block && targetUserId !== null && targetUserId !== reporterId) {
    const changes = await phase('block', () => blockUser(reporterId, targetUserId));
    await phase('announce', () => announce(changes));
  }
  return row;
}

export function toMyReport(row: typeof schema.reports.$inferSelect): MyReport {
  return {
    id: row.id.toString(),
    targetType: row.targetType,
    reason: row.reason,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    outcome: row.outcome,
    publicComment: row.publicComment,
  };
}

/**
 * Tells whoever reported (or appealed) how it turned out, in their bell: from 0.0.22 with the
 * outcome and the staff's comment for them (art. 16.5 DSA), never what was done to the other
 * person. A duplicate is told the original's outcome.
 */
export async function notifyReporter(
  closings: readonly {
    readonly report: typeof schema.reports.$inferSelect;
    /** The outcome they're told: a duplicate's is its original's. */
    readonly outcome: ReportOutcome | null;
    readonly comment: string | null;
  }[],
): Promise<void> {
  const closed = closings.filter(({ report }) => report.status !== 'open');
  if (closed.length === 0) return;
  await notify(
    closed.map(({ report, outcome, comment }) => ({
      userId: report.reporterId,
      type: 'report_update' as const,
      reportId: report.id,
      data: {
        status: report.status,
        appeal: report.targetType === 'appeal',
        ...(outcome === null ? {} : { outcome }),
        ...(comment === null ? {} : { comment }),
      },
    })),
  );
}

/**
 * Deletes from storage an image the staff has removed (an avatar, a banner, an icon).
 * Removing it from the row isn't enough: the URL is public and doesn't expire, and whoever
 * saved it would keep seeing it. Only what's ours and under its owner's prefix is deleted
 * (`imageKeyOf`). Returns whether it was deleted: if storage fails, the image no longer
 * shows anywhere in the app, and the caller records it in the staff audit log.
 */
export async function deleteRemovedImage(url: string | null, prefix: string): Promise<boolean> {
  if (url === null) return false;
  const key = imageKeyOf(url, prefix);
  if (key === null) return false;
  try {
    await deleteObject(key);
  } catch {
    return false;
  }
  // And its copy in the CDN, if there's a token for it (cdn.ts; docs/09, deleted files).
  await purgeFromCdn([url]);
  return true;
}
