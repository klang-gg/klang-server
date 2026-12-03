/**
 * The staff's decisions (0.0.22; docs/02, staff decisions and the 0.0.22 panel; docs/18). Every
 * one is a row of `platform_sanctions`: the sanctions of always (warning, suspension, ban, a
 * server's suspension) and, from 0.0.22, removing content and limiting features.
 *
 * Deciding writes, **in one transaction**, the decision with its catalog code, its treatment,
 * its facts and its notice already composed in the person's language, its first internal note
 * (`staff_notes`), its notification and, in a removal, the change itself (the tombstones, the
 * profile's field); and only then the events: `SANCTION_APPLIED` for what bars
 * from the app or is a warning, `DECISION_NOTICE` for the rest, `FEATURE_LIMITS_UPDATE` with a
 * limit, and the notification. The internal note also goes as the `reason` of its row in
 * `staff_audit_logs`, which is what lasts two years; the caller records that row.
 */
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  ownerSuspensionOf,
  schema,
  suspendApplicationsOfOwner,
} from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  ErrorCode,
  STAFF_NOTE_DAYS,
  decisionFactsSchema,
  decisionNoticeContentSchema,
  decisionProblems,
  generate,
  preventsAccess,
  timestampOf,
  reasonEntry,
  type DecisionFacts,
  type DecisionNotice,
  type DecisionNoticeContent,
  type DecisionPlace,
  type DecisionSource,
  type DecisionType,
  type FeatureLimitKind,
  type ReasonCode,
  type StaffRole,
} from '@klang/shared';

import { announceSuspended, resumeBotsOfOwner } from './bot-revocation.js';
import { announceApplicationCommandsChanged } from './command-catalogue.js';
import { db } from './db.js';
import { composeNotice, noticeLocale, withLifted, type NoticeInput } from './decision-notices.js';
import { invalidateDiscovery } from './discovery.js';
import { env } from './env.js';
import { ApiError } from './errors.js';
import { invalidatePermissions, publishToUser, revokeGatewayTickets } from './gateway.js';
import { publishNotificationRows, staffNotificationRow } from './notifications.js';
import { blockOnSanction, liftSanctionBlocks } from './signup-blocks.js';
import { SUSPENDED_GUILDS, forgetAccountState, limitsOf, liveDecisions } from './validity.js';
import { valkey } from './valkey.js';
import { guildVoiceStates, removeFromVoice } from './voice.js';

export type DecisionRow = typeof schema.platformSanctions.$inferSelect;
export type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Who or what a decision is about. An application (0.0.25) is stored as its bot (`user_id` =
 * the application's id, which is the bot's) and its notice goes to the owner.
 */
export type DecisionTarget =
  | { readonly kind: 'user'; readonly userId: bigint }
  | { readonly kind: 'server'; readonly guildId: bigint }
  | { readonly kind: 'application'; readonly applicationId: bigint };

export interface DecisionInput {
  readonly staffId: bigint;
  readonly type: DecisionType;
  readonly target: DecisionTarget;
  readonly reasonCode: ReasonCode;
  readonly statement: string;
  readonly internalNote: string;
  readonly automatedDetection: boolean;
  readonly reportId?: bigint | undefined;
  readonly durationHours?: number | undefined;
  readonly limits?: readonly FeatureLimitKind[] | undefined;
  readonly facts: DecisionFacts | null;
  readonly evidenceConfirmed?: boolean | undefined;
  readonly authorityNotice?: 'sent' | 'not_required' | undefined;
  readonly authorityReference?: string | undefined;
}

// --- Checking and the context of a decision ---

/** 400 with each field that breaks the catalog's rules (docs/18, the reason catalog). */
export function assertDecisionValid(input: DecisionInput): void {
  const problems = decisionProblems({
    type: input.type,
    reasonCode: input.reasonCode,
    target: input.target.kind,
    statement: input.statement,
    durationHours: input.durationHours,
    limits: input.limits,
    evidenceConfirmed: input.evidenceConfirmed,
    authorityNotice: input.authorityNotice,
  });
  if (Object.keys(problems).length > 0) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, problems);
  }
}

export interface DecisionContext {
  readonly source: DecisionSource;
  /** Who the notice goes to: the person, or the server's owner now. */
  readonly recipientId: bigint | null;
  readonly locale: string;
  /** The server's name, in a decision about a server. */
  readonly serverName: string | null;
}

/** The report a decision comes from: `report`, or `appeal` if it's an appeal. 404 if not. */
async function sourceOf(reportId: bigint | undefined): Promise<DecisionSource> {
  if (reportId === undefined) return 'staff_review';
  const [report] = await db
    .select({ targetType: schema.reports.targetType })
    .from(schema.reports)
    .where(eq(schema.reports.id, reportId))
    .limit(1);
  if (!report) throw new ApiError(ErrorCode.UNKNOWN_REPORT, 404);
  return report.targetType === 'appeal' ? 'appeal' : 'report';
}

/** Someone's language for what the staff tells them (`user_settings.locale`, or English). */
export async function localeOfUser(userId: bigint | null): Promise<string> {
  if (userId === null) return 'en';
  const [row] = await db
    .select({ locale: schema.userSettings.locale })
    .from(schema.userSettings)
    .where(eq(schema.userSettings.userId, userId))
    .limit(1);
  return noticeLocale(row?.locale);
}

/** Where the decision comes from, who it goes to and in which language. 404 if no target. */
export async function decisionContext(
  target: DecisionTarget,
  reportId: bigint | undefined,
): Promise<DecisionContext> {
  const source = await sourceOf(reportId);
  if (target.kind === 'user') {
    const [user] = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.id, target.userId))
      .limit(1);
    if (!user) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);
    return { source, recipientId: user.id, locale: await localeOfUser(user.id), serverName: null };
  }
  if (target.kind === 'application') {
    const [application] = await db
      .select({ ownerId: schema.applications.ownerId })
      .from(schema.applications)
      .where(eq(schema.applications.id, target.applicationId))
      .limit(1);
    if (!application) throw new ApiError(ErrorCode.UNKNOWN_APPLICATION, 404);
    return {
      source,
      recipientId: application.ownerId,
      locale: await localeOfUser(application.ownerId),
      serverName: null,
    };
  }
  const [guild] = await db
    .select({ name: schema.guilds.name, ownerId: schema.guilds.ownerId })
    .from(schema.guilds)
    .where(and(eq(schema.guilds.id, target.guildId), eq(schema.guilds.type, 'server')))
    .limit(1);
  if (!guild) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
  return {
    source,
    recipientId: guild.ownerId,
    locale: await localeOfUser(guild.ownerId),
    serverName: guild.name ?? '',
  };
}

// --- The facts ---

export interface StaffMessage {
  readonly id: bigint;
  readonly channelId: bigint;
  readonly guildId: bigint;
  readonly authorId: bigint | null;
  readonly createdAt: Date;
  readonly deletedAt: Date | null;
  readonly place: DecisionPlace;
  /**
   * An incoming webhook's message (0.0.23): which webhook, the name it was published with, and
   * who created the webhook if it still exists and they still have an account.
   */
  readonly webhook: {
    readonly id: bigint;
    readonly name: string;
    readonly creatorId: bigint | null;
  } | null;
}

/** Some messages with where they are, by their ids (50 at most), in order. */
export async function staffMessages(ids: readonly bigint[]): Promise<StaffMessage[]> {
  if (ids.length === 0) return [];
  const rows = await db
    .select({
      id: schema.messages.id,
      channelId: schema.messages.channelId,
      authorId: schema.messages.authorId,
      deletedAt: schema.messages.deletedAt,
      webhookId: schema.messages.webhookId,
      webhookAuthor: schema.messages.webhookAuthor,
      webhookCreatorId: schema.webhooks.creatorId,
      channelName: schema.channels.name,
      guildId: schema.guilds.id,
      guildName: schema.guilds.name,
      guildType: schema.guilds.type,
    })
    .from(schema.messages)
    .innerJoin(schema.channels, eq(schema.channels.id, schema.messages.channelId))
    .innerJoin(schema.guilds, eq(schema.guilds.id, schema.channels.guildId))
    // The webhook, if it still exists (by its primary key): who created it.
    .leftJoin(schema.webhooks, eq(schema.webhooks.id, schema.messages.webhookId))
    .where(inArray(schema.messages.id, [...ids]))
    .orderBy(asc(schema.messages.id))
    .limit(ids.length);
  return rows.map((row) => ({
    id: row.id,
    channelId: row.channelId,
    guildId: row.guildId,
    authorId: row.authorId,
    createdAt: new Date(timestampOf(row.id)),
    deletedAt: row.deletedAt,
    webhook:
      row.webhookId === null
        ? null
        : {
            id: row.webhookId,
            name: row.webhookAuthor?.name ?? '',
            creatorId: row.webhookCreatorId,
          },
    place:
      row.guildType === 'server'
        ? { type: 'server', server: row.guildName ?? '', channel: row.channelName }
        : { type: row.guildType },
  }));
}

const MAX_PLACES = 5;

/** docs/02, the facts of some messages: how many, when, and where (5 places at most). */
export function messagesFacts(
  messages: readonly Pick<StaffMessage, 'createdAt' | 'place' | 'channelId'>[],
  count = messages.length,
  /** An incoming webhook's messages (0.0.23): the facts name it (`webhook_message`). */
  webhook: string | null = null,
): DecisionFacts {
  const times = messages.map((m) => m.createdAt.getTime());
  const seen = new Set<string>();
  const places: DecisionPlace[] = [];
  for (const message of messages) {
    const key = message.channelId.toString();
    if (seen.has(key)) continue;
    seen.add(key);
    places.push(message.place);
  }
  return {
    ...(webhook === null
      ? { kind: 'messages' as const }
      : { kind: 'webhook_message' as const, webhook }),
    count,
    first: new Date(Math.min(...times)).toISOString(),
    last: new Date(Math.max(...times)).toISOString(),
    places: places.slice(0, MAX_PLACES),
    ...(places.length > MAX_PLACES ? { morePlaces: places.length - MAX_PLACES } : {}),
  };
}

/**
 * Who removing an incoming webhook's messages is about, and so who's told (docs/02, incoming
 * webhooks, decided on 8 November 2026): whoever created the webhook, which is who put it
 * there; if the webhook or their account no longer exists, the server's owner. Null if the
 * messages aren't all from one webhook.
 */
export async function webhookDecisionTarget(
  messages: readonly Pick<StaffMessage, 'webhook' | 'guildId'>[],
): Promise<DecisionTarget | null> {
  const [first] = messages;
  const webhook = first?.webhook ?? null;
  if (first === undefined || webhook === null) return null;
  if (messages.some((m) => m.webhook?.id !== webhook.id)) return null;
  if (webhook.creatorId !== null) {
    const [user] = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.id, webhook.creatorId))
      .limit(1);
    if (user) return { kind: 'user', userId: user.id };
  }
  return { kind: 'server', guildId: first.guildId };
}

// --- The notice ---

function noticeInputOf(
  row: Pick<
    DecisionRow,
    | 'id'
    | 'type'
    | 'reasonCode'
    | 'treatment'
    | 'source'
    | 'automatedDetection'
    | 'facts'
    | 'reason'
    | 'limits'
    | 'expiresAt'
    | 'createdAt'
  >,
  locale: string,
  serverName: string | null,
): NoticeInput {
  return {
    id: row.id.toString(),
    type: row.type,
    reasonCode: row.reasonCode as ReasonCode,
    treatment: row.treatment,
    source: row.source,
    automatedDetection: row.automatedDetection,
    // Zod's output and the readonly type say the same; with `exactOptionalPropertyTypes` the
    // optional fields need the cast.
    facts: row.facts === null ? null : (decisionFactsSchema.parse(row.facts) as DecisionFacts),
    statement: row.reason,
    limits: row.limits,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    locale,
    serverName: serverName ?? undefined,
    webOrigin: env.WEB_ORIGIN,
  };
}

function storedNotice(row: Pick<DecisionRow, 'notice'>): DecisionNoticeContent | null {
  if (row.notice === null) return null;
  const parsed = decisionNoticeContentSchema.safeParse(row.notice);
  return parsed.success ? (parsed.data as DecisionNoticeContent) : null;
}

/**
 * The reason code the person may see: none in a restricted case (docs/18, the restricted
 * treatment), where the code alone ("terrorist_content", "csam") would tell them what the
 * report or the investigation was about. Everything that reaches them goes through here: the
 * notice, the bell's row and the GDPR export (docs/09, the 0.0.22 review).
 */
export function visibleReasonCode(
  row: Pick<DecisionRow, 'reasonCode' | 'treatment'>,
): ReasonCode | null {
  return row.treatment === 'restricted' ? null : ((row.reasonCode as ReasonCode | null) ?? null);
}

/** The team's note the person may see: '' in a restricted case (see above). */
export function visibleReason(row: Pick<DecisionRow, 'reason' | 'treatment'>): string {
  return row.treatment === 'restricted' ? '' : row.reason;
}

/**
 * What the person receives of a decision (docs/03, `DecisionNotice`): never the internal note,
 * who decided nor who reported. `reason` is the team's note for them and `reasonCode` the
 * rule's code ('' and null in restricted ones).
 */
export function toDecisionNotice(row: DecisionRow, appealed: boolean): DecisionNotice {
  return {
    id: row.id.toString(),
    type: row.type,
    reason: visibleReason(row),
    expiresAt: row.expiresAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    appealed,
    reasonCode: visibleReasonCode(row),
    treatment: row.treatment,
    limits: row.limits,
    notice: storedNotice(row),
    revokedAt: row.revokedAt?.toISOString() ?? null,
  };
}

/** Which of these decisions have already been appealed (once each). */
export async function appealedOf(ids: readonly bigint[]): Promise<Set<bigint>> {
  if (ids.length === 0) return new Set();
  const rows = await db
    .select({ sanctionId: schema.reports.sanctionId })
    .from(schema.reports)
    .where(
      and(eq(schema.reports.targetType, 'appeal'), inArray(schema.reports.sanctionId, [...ids])),
    )
    .limit(ids.length);
  return new Set(rows.flatMap((row) => (row.sanctionId === null ? [] : [row.sanctionId])));
}

// --- Composing without writing: the preview ---

/**
 * What would be sent, without writing anything (`POST /sanctions/preview`): the same
 * composition as deciding, in the person's language and in the staff member's.
 */
export function previewNotice(
  input: DecisionInput,
  context: DecisionContext,
  staffLocale: string,
  now = new Date(),
): { recipient: DecisionNoticeContent; staff: DecisionNoticeContent } {
  const entry = reasonEntry(input.reasonCode);
  const row = {
    id: 0n,
    type: input.type,
    reasonCode: input.reasonCode,
    treatment: entry.treatment,
    source: context.source,
    automatedDetection: input.automatedDetection,
    facts: input.facts as Record<string, unknown> | null,
    reason: entry.treatment === 'restricted' ? '' : input.statement,
    limits: input.limits === undefined ? null : [...input.limits],
    expiresAt: expiryOf(input, now),
    createdAt: now,
  };
  // It has no id yet: the reference says a dash where the id will go.
  const compose = (locale: string) =>
    composeNotice({ ...noticeInputOf(row, locale, context.serverName), id: '—' });
  return { recipient: compose(context.locale), staff: compose(staffLocale) };
}

function expiryOf(input: Pick<DecisionInput, 'type' | 'durationHours'>, now: Date): Date | null {
  if (input.type !== 'suspension' && input.type !== 'feature_limit') return null;
  if (input.durationHours === undefined) return null;
  return new Date(now.getTime() + input.durationHours * 3_600_000);
}

// --- Deciding ---

export interface Decided {
  readonly row: DecisionRow;
  readonly signupBlocks: number;
}

/**
 * Writes a decision and everything that goes with it, in one transaction, and then announces
 * it. `apply` is the change of a removal (the tombstones, the profile's field), in the same
 * transaction once the row exists; with `deferNotice` (deleting all the messages) the notice
 * isn't composed nor sent now: `sendDeferredNotice` does it when the job ends.
 */
export async function decide(
  input: DecisionInput,
  options: {
    readonly id?: bigint | undefined;
    readonly apply?: ((tx: Transaction, decisionId: bigint) => Promise<void>) | undefined;
    readonly deferNotice?: boolean | undefined;
    readonly context?: DecisionContext | undefined;
  } = {},
): Promise<Decided> {
  assertDecisionValid(input);
  const context = options.context ?? (await decisionContext(input.target, input.reportId));
  const entry = reasonEntry(input.reasonCode);
  const restricted = entry.treatment === 'restricted';
  const now = new Date();
  const id = options.id ?? generate();
  const base = {
    id,
    userId:
      input.target.kind === 'user'
        ? input.target.userId
        : input.target.kind === 'application'
          ? input.target.applicationId
          : null,
    guildId: input.target.kind === 'server' ? input.target.guildId : null,
    type: input.type,
    reason: restricted ? '' : input.statement,
    reportId: input.reportId ?? null,
    createdBy: input.staffId,
    expiresAt: expiryOf(input, now),
    createdAt: now,
    reasonCode: input.reasonCode,
    treatment: entry.treatment,
    source: context.source,
    automatedDetection: input.automatedDetection,
    facts: input.facts as Record<string, unknown> | null,
    limits: input.type === 'feature_limit' ? [...(input.limits ?? [])] : null,
    noticeLocale: context.locale,
    noticeRecipientId: context.recipientId,
    evidencePreserved: restricted ? input.evidenceConfirmed === true : null,
    authorityNotice: restricted ? (input.authorityNotice ?? null) : null,
    authorityReference: restricted ? (input.authorityReference ?? null) : null,
  };
  const notice =
    options.deferNotice === true
      ? null
      : composeNotice(noticeInputOf(base, context.locale, context.serverName));

  const { row, signupBlocks, notifications, stoppedBots } = await db.transaction(async (tx) => {
    const [created] = await tx
      .insert(schema.platformSanctions)
      .values({
        ...base,
        notice: notice as unknown as Record<string, unknown> | null,
        noticeSentAt: notice === null || context.recipientId === null ? null : now,
      })
      .returning();
    if (!created) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
    // The mandatory internal note is the decision's first note: it can't be edited, and it
    // expires like the others (docs/02, `staff_notes`).
    await tx.insert(schema.staffNotes).values({
      id: generate(),
      staffId: input.staffId,
      targetType: 'decision',
      targetId: created.id,
      body: input.internalNote,
      createdAt: now,
      expiresAt: new Date(now.getTime() + STAFF_NOTE_DAYS * 86_400_000),
    });
    if (options.apply) await options.apply(tx, created.id);
    const blocks = await blockOnSanction(tx, created);
    const bell = notice === null ? [] : bellFor(created);
    const written =
      bell.length === 0 ? [] : await tx.insert(schema.notifications).values(bell).returning();
    // The owner's decisions reach their bots (U20): a ban or a suspension of a person stops
    // their applications too, as `owner_blocked`, in the same transaction.
    const stopped =
      input.target.kind === 'user' && preventsAccess(created, now)
        ? await suspendApplicationsOfOwner(tx, input.target.userId, now)
        : [];
    return { row: created, signupBlocks: blocks, notifications: written, stoppedBots: stopped };
  });

  await announce(row, notifications);
  // Their tokens stop at once: `4004` in the bot gateway and 401 in `/api/v10`.
  await announceSuspended(stoppedBots);
  return { row, signupBlocks };
}

/** The bell's `data` of a `decision` row: its type and, unless restricted, its code. */
function bellData(
  row: Pick<DecisionRow, 'type' | 'reasonCode' | 'treatment'>,
): Record<string, unknown> {
  const reasonCode = visibleReasonCode(row);
  return { type: row.type, ...(reasonCode === null ? {} : { reasonCode }) };
}

/** The bell's row of a decision: a warning, or `decision` for what neither bars nor warns. */
function bellFor(row: DecisionRow): (typeof schema.notifications.$inferInsert)[] {
  if (row.noticeRecipientId === null) return [];
  if (row.type === 'warning') {
    return [
      staffNotificationRow({
        userId: row.noticeRecipientId,
        type: 'warning',
        sanctionId: row.id,
        data: { reason: visibleReason(row) },
      }),
    ];
  }
  if (row.type === 'ban' || row.type === 'suspension') return [];
  return [
    staffNotificationRow({
      userId: row.noticeRecipientId,
      type: 'decision',
      sanctionId: row.id,
      ...(row.guildId === null ? {} : { guildId: row.guildId }),
      data: bellData(row),
    }),
  ];
}

/** `FEATURE_LIMITS_UPDATE`, the whole list, to the person. */
export async function publishFeatureLimits(userId: bigint): Promise<void> {
  await publishToUser(userId, GatewayEvent.FEATURE_LIMITS_UPDATE, {
    limits: limitsOf(await liveDecisions(userId)),
  });
}

/** The events of a decision just written (Postgres first). */
async function announce(
  row: DecisionRow,
  notifications: readonly (typeof schema.notifications.$inferSelect)[],
): Promise<void> {
  if (row.userId !== null) {
    await forgetAccountState(row.userId);
    // A ticket asked for just before would open a connection afterwards: only what bars from
    // the app revokes them (a warning, a removal or a limit leave them in).
    if (row.type === 'ban' || row.type === 'suspension') await revokeGatewayTickets(row.userId);
  }
  const recipient = row.noticeRecipientId;
  if (recipient !== null && row.notice !== null) {
    const notice = toDecisionNotice(row, false);
    // A web before 0.0.22 treats every `SANCTION_APPLIED` that isn't a warning as "you've been
    // sanctioned": the rest go by `DECISION_NOTICE` (docs/03).
    if (row.type === 'warning' || row.type === 'ban' || row.type === 'suspension') {
      await publishToUser(recipient, GatewayEvent.SANCTION_APPLIED, notice);
    } else {
      await publishToUser(recipient, GatewayEvent.DECISION_NOTICE, { decision: notice });
    }
  }
  if (row.type === 'feature_limit' && row.userId !== null) await publishFeatureLimits(row.userId);
  await publishNotificationRows(notifications);

  if (row.userId !== null && preventsAccess(row)) {
    const guildId = await valkey.get(`voice:user:${row.userId.toString()}`);
    if (guildId !== null) await removeFromVoice(guildId, row.userId.toString());
  }
  if (row.type === 'guild_suspension' && row.guildId !== null) {
    await valkey.sadd(SUSPENDED_GUILDS, row.guildId.toString());
    // And it stops showing in Discovery right away, without waiting for the list to expire.
    await invalidateDiscovery();
    // Nobody sees it (the views are rebuilt without it) nor stays in its voice.
    for (const state of await guildVoiceStates(row.guildId)) {
      await removeFromVoice(state.guildId, state.userId);
    }
    await invalidatePermissions(row.guildId);
  }
}

/**
 * The notice of a decision whose facts were only known at the end (deleting all of an
 * account's messages): composed now, with the real count, stored and sent.
 */
export async function sendDeferredNotice(decisionId: bigint, facts: DecisionFacts): Promise<void> {
  const [row] = await db
    .select()
    .from(schema.platformSanctions)
    .where(eq(schema.platformSanctions.id, decisionId))
    .limit(1);
  if (row?.notice !== null) return;
  const notice = composeNotice(
    noticeInputOf({ ...row, facts: facts }, row.noticeLocale ?? 'en', null),
  );
  const now = new Date();
  const { updated, notifications } = await db.transaction(async (tx) => {
    const [changed] = await tx
      .update(schema.platformSanctions)
      .set({
        facts: facts,
        notice: notice as unknown as Record<string, unknown>,
        noticeSentAt: row.noticeRecipientId === null ? null : now,
      })
      .where(
        and(eq(schema.platformSanctions.id, decisionId), isNull(schema.platformSanctions.notice)),
      )
      .returning();
    if (!changed) return { updated: null, notifications: [] };
    const bell = bellFor(changed);
    const written =
      bell.length === 0 ? [] : await tx.insert(schema.notifications).values(bell).returning();
    return { updated: changed, notifications: written };
  });
  if (updated) await announce(updated, notifications);
}

// --- Revoking ---

/**
 * Lifting an application's suspension (by hand, "Reactivate" or after an appeal), in the
 * revocation's transaction: the application works again, unless another suspension of the staff
 * is still in force, its owner's own account is stopped (then `owner_blocked`, U20) or its owner
 * left the beta meanwhile (then `beta_removed`, and coming back to the beta lifts it). The token
 * was never changed: the same one works again.
 */
async function liftApplicationSuspension(tx: Transaction, revoked: DecisionRow): Promise<void> {
  const applicationId = revoked.userId;
  if (applicationId === null) return;
  const [other] = await tx
    .select({ id: schema.platformSanctions.id })
    .from(schema.platformSanctions)
    .where(
      and(
        eq(schema.platformSanctions.userId, applicationId),
        eq(schema.platformSanctions.type, 'application_suspension'),
        isNull(schema.platformSanctions.revokedAt),
        ne(schema.platformSanctions.id, revoked.id),
      ),
    )
    .limit(1);
  if (other) return;
  const [application] = await tx
    .select({ ownerId: schema.applications.ownerId })
    .from(schema.applications)
    .where(eq(schema.applications.id, applicationId))
    .limit(1);
  if (!application) return;
  const next = await ownerSuspensionOf(tx, application.ownerId);
  await tx
    .update(schema.applications)
    .set(next === null ? { suspendedAt: null, suspensionReason: null } : { suspensionReason: next })
    .where(
      and(eq(schema.applications.id, applicationId), isNotNull(schema.applications.suspendedAt)),
    );
}

/**
 * Lifts a decision (by hand or after an appeal), and with it its signup blocks: the notice
 * gains its `lifted` section, composed now in the language it was given in (docs/18), and the
 * person is told (`DECISION_NOTICE` and the bell). A removal doesn't bring the content back.
 *
 * Suspending a server is for admins, and so is lifting the suspension (`staffRole`): a
 * moderator used to lift one they couldn't have applied (docs/09, the 0.0.22 review).
 */
export async function revokeDecision(
  decisionId: bigint,
  staffId: bigint,
  staffRole: StaffRole,
): Promise<{ row: DecisionRow; liftedBlocks: number }> {
  const now = new Date();
  const { row, liftedBlocks, notifications } = await db.transaction(async (tx) => {
    const [live] = await tx
      .select()
      .from(schema.platformSanctions)
      .where(
        and(
          eq(schema.platformSanctions.id, decisionId),
          isNull(schema.platformSanctions.revokedAt),
        ),
      )
      .limit(1)
      .for('update');
    if (!live) throw new ApiError(ErrorCode.UNKNOWN_SANCTION, 404);
    if (live.type === 'guild_suspension' && staffRole !== 'admin') {
      throw new ApiError(ErrorCode.NOT_STAFF, 403);
    }
    const notice = storedNotice(live);
    const [revoked] = await tx
      .update(schema.platformSanctions)
      .set({
        revokedAt: now,
        revokedBy: staffId,
        ...(notice === null
          ? {}
          : { notice: withLifted(notice, live.type, now) as unknown as Record<string, unknown> }),
      })
      .where(eq(schema.platformSanctions.id, decisionId))
      .returning();
    if (!revoked) throw new ApiError(ErrorCode.UNKNOWN_SANCTION, 404);
    if (revoked.type === 'application_suspension') await liftApplicationSuspension(tx, revoked);
    const lifted = await liftSanctionBlocks(tx, revoked.id, staffId);
    // A decision of 0.0.22 is told it was lifted in the bell too (a warning, once confirmed,
    // or a sanction that let them back in). The ones from before had no notice: as before.
    const bell =
      notice === null || revoked.noticeRecipientId === null
        ? []
        : [
            staffNotificationRow({
              userId: revoked.noticeRecipientId,
              type: 'decision',
              sanctionId: revoked.id,
              data: { ...bellData(revoked), lifted: true },
            }),
          ];
    const written =
      bell.length === 0 ? [] : await tx.insert(schema.notifications).values(bell).returning();
    return { row: revoked, liftedBlocks: lifted, notifications: written };
  });

  if (row.userId !== null) await forgetAccountState(row.userId);
  // An application's suspension lifted: its commands come back to the lists (0.0.26).
  if (row.type === 'application_suspension' && row.userId !== null) {
    await announceApplicationCommandsChanged(row.userId);
  }
  // A person's ban or suspension lifted: their bots work again, unless something else still
  // stops their account (U20).
  if ((row.type === 'ban' || row.type === 'suspension') && row.userId !== null) {
    await resumeBotsOfOwner(row.userId);
  }
  if (row.type === 'guild_suspension' && row.guildId !== null) {
    await valkey.srem(SUSPENDED_GUILDS, row.guildId.toString());
    await invalidateDiscovery();
    await invalidatePermissions(row.guildId);
  }
  if (row.noticeRecipientId !== null && row.notice !== null) {
    const appealed = (await appealedOf([row.id])).has(row.id);
    await publishToUser(row.noticeRecipientId, GatewayEvent.DECISION_NOTICE, {
      decision: toDecisionNotice(row, appealed),
    });
  }
  if (row.type === 'feature_limit' && row.userId !== null) await publishFeatureLimits(row.userId);
  await publishNotificationRows(notifications);
  return { row, liftedBlocks };
}

// --- Reading a person's ---

/** A person's decisions with a notice, newest first, by cursor (20 a page). */
export async function decisionsOf(
  recipientId: bigint,
  before: bigint | undefined,
  limit = 20,
): Promise<DecisionRow[]> {
  return db
    .select()
    .from(schema.platformSanctions)
    .where(
      and(
        eq(schema.platformSanctions.noticeRecipientId, recipientId),
        before === undefined ? undefined : lt(schema.platformSanctions.id, before),
      ),
    )
    .orderBy(desc(schema.platformSanctions.id))
    .limit(limit);
}
