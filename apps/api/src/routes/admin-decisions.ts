/**
 * The staff's decisions in the panel (0.0.22; docs/09, the panel in 0.0.22): deciding (with
 * its preview), reading one, lifting it, and removing content, which from 0.0.22 is always a
 * light decision with a notice (art. 17 DSA): one or several messages of the same author, a
 * profile's avatar, banner, bio or display name, a server's icon or banner, its Discovery
 * listing (admin-discovery.ts) and all of an account's messages (admin-delete-all.ts).
 *
 * Who can what: anyone on the staff decides about people and content; a server's suspension,
 * only admins (docs/09, who can what). Never about someone on the staff.
 */
import { and, asc, eq, inArray, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  ErrorCode,
  contentDecisionSchema,
  createDecisionSchema,
  generate,
  previewDecisionSchema,
  reasonEntry,
  removeMessagesSchema,
  revokeSanctionSchema,
  storedProfileLinks,
  type AdminDecisionDetail,
  type AdminStaffNote,
  type ContentDecision,
  type DecisionFacts,
  type RemovablePiece,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { adminReports, adminSanctions } from '../admin-views.js';
import { applicationOfBot, applicationRowForStaff, isBotUser } from '../applications.js';
import { disposeInBackground, keysByMessage } from '../attachment-disposal.js';
import {
  applicationIconPrefix,
  avatarPrefix,
  bannerPrefix,
  groupIconPrefix,
  guildBannerPrefix,
  memberAvatarPrefix,
  memberBannerPrefix,
} from '../avatars.js';
import { db } from '../db.js';
import {
  assertDecisionValid,
  decide,
  decisionContext,
  localeOfUser,
  messagesFacts,
  previewNotice,
  revokeDecision,
  staffMessages,
  webhookDecisionTarget,
  type DecisionInput,
  type DecisionTarget,
  type Transaction,
} from '../decisions.js';
import { invalidateDiscovery } from '../discovery.js';
import { ApiError } from '../errors.js';
import { preserveEvidence } from '../evidence.js';
import { publishToGuild } from '../gateway.js';
import { tombstoneInTransaction } from '../messages.js';
import { deleteRemovedImage } from '../platform.js';
import { announceProfile } from '../profile.js';
import { memberOf } from '../servers.js';
import { anyIdSchema, internalId, optionalInternalId } from '../staff-ids.js';
import {
  adminUsers,
  assertNotStaff,
  recordStaffAction,
  requireStaff,
  type StaffAction,
} from '../staff.js';
import { imageKeyOf } from '../storage.js';

import { serverMetaOf } from './servers.js';

/** Every id of the panel takes the internal one or the compatible one (0.0.32, staff-ids.ts). */
const idParams = z.object({ id: anyIdSchema });
const memberParams = z.object({ guildId: anyIdSchema, userId: anyIdSchema });

/** The common part of every decision's body, for `decide`. */
function common(
  staffId: bigint,
  body: ContentDecision,
): Omit<DecisionInput, 'type' | 'target' | 'facts'> {
  return {
    staffId,
    reasonCode: body.reasonCode,
    statement: body.statement,
    internalNote: body.internalNote,
    automatedDetection: body.automatedDetection,
    reportId: optionalInternalId(body.reportId),
    evidenceConfirmed: body.evidenceConfirmed,
    authorityNotice: body.authorityNotice,
    authorityReference: body.authorityReference,
  };
}

/**
 * The facts of the messages a decision is based on (or the ones removed): they exist, they're
 * all from the same author and, if the decision is about someone, from that person.
 */
async function factsOfMessages(
  ids: readonly string[] | undefined,
  userId: bigint | null,
): Promise<DecisionFacts | null> {
  if (ids === undefined || ids.length === 0) return null;
  const messages = await staffMessages(ids.map(internalId));
  if (messages.length !== ids.length) throw new ApiError(ErrorCode.UNKNOWN_MESSAGE, 404);
  // An incoming webhook's messages (0.0.23): all from that webhook; whom they're about is
  // decided by `webhookDecisionTarget`, not by an author.
  const webhook = messages[0]?.webhook ?? null;
  if (webhook !== null) {
    if (messages.some((m) => m.webhook?.id !== webhook.id)) {
      throw new ApiError(ErrorCode.INVALID_BODY, 400, {
        messageIds: 'The messages have to be from the same webhook.',
      });
    }
    return messagesFacts(messages, messages.length, webhook.name);
  }
  const authors = new Set(messages.map((m) => m.authorId?.toString() ?? null));
  if (authors.size !== 1 || (userId !== null && !authors.has(userId.toString()))) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      messageIds: 'The messages have to be from the same author, the person decided about.',
    });
  }
  return messagesFacts(messages);
}

/** A bot's messages (U20): their facts name its application, whose owner is told. */
function withApplication(
  facts: DecisionFacts,
  bot: { readonly name: string } | null,
): DecisionFacts {
  return bot !== null && facts.kind === 'messages' ? { ...facts, application: bot.name } : facts;
}

/** What can be removed from a profile, by route. */
const PROFILE_PIECES = {
  avatar: {
    piece: 'avatar',
    action: 'avatar_remove',
    value: (u: UserRow) => u.avatarUrl,
    change: () => ({ avatarUrl: null }),
    prefix: avatarPrefix,
  },
  banner: {
    piece: 'banner',
    action: 'banner_remove',
    value: (u: UserRow) => u.bannerUrl,
    change: () => ({ bannerUrl: null }),
    prefix: bannerPrefix,
  },
  bio: {
    piece: 'bio',
    action: 'bio_remove',
    value: (u: UserRow) => u.bio,
    change: () => ({ bio: null }),
    prefix: null,
  },
  // The display name isn't emptied (it's mandatory): it goes back to their username.
  'display-name': {
    piece: 'display_name',
    action: 'display_name_reset',
    value: (u: UserRow): string | null => (u.displayName === u.username ? null : u.displayName),
    change: (u: UserRow) => ({ displayName: u.username }),
    prefix: null,
  },
  // Klang 0.0.28 (P2, P5). In the staff log they're `bio_remove` with `details.piece`: the
  // profile's text, like the bio, without a new `staff_action` (no migration; docs/18).
  pronouns: {
    piece: 'pronouns',
    action: 'bio_remove',
    value: (u: UserRow) => u.pronouns,
    change: () => ({ pronouns: null }),
    prefix: null,
  },
  links: {
    piece: 'links',
    action: 'bio_remove',
    // What there was, as text for the log (`details.before`); none is nothing to remove.
    value: (u: UserRow): string | null => {
      const links = storedProfileLinks(u.profileLinks);
      return links.length === 0 ? null : JSON.stringify(links);
    },
    change: () => ({ profileLinks: null }),
    prefix: null,
  },
} as const satisfies Record<
  string,
  {
    piece: 'avatar' | 'banner' | 'bio' | 'display_name' | 'pronouns' | 'links';
    action: StaffAction;
    value: (u: UserRow) => string | null;
    change: (u: UserRow) => Partial<UserRow>;
    prefix: ((userId: bigint) => string) | null;
  }
>;

type UserRow = typeof schema.users.$inferSelect;

/** The preview's names of a per-server piece (Klang 0.0.28, P3) and what the facts call it. */
const MEMBER_PIECES = {
  member_avatar: 'avatar',
  member_banner: 'banner',
  member_bio: 'bio',
} as const;

interface MemberProfile {
  readonly guildName: string;
  readonly avatarUrl: string | null;
  readonly bannerUrl: string | null;
  readonly bio: string | null;
}

/** What can be removed from someone's profile in one server (Klang 0.0.28, P3), by route. */
const MEMBER_PROFILE_PIECES = {
  avatar: {
    action: 'avatar_remove',
    value: (m: MemberProfile) => m.avatarUrl,
    change: { avatarUrl: null },
    prefix: memberAvatarPrefix,
  },
  banner: {
    action: 'banner_remove',
    value: (m: MemberProfile) => m.bannerUrl,
    change: { bannerUrl: null },
    prefix: memberBannerPrefix,
  },
  bio: {
    action: 'bio_remove',
    value: (m: MemberProfile) => m.bio,
    change: { bio: null },
    prefix: null,
  },
} as const satisfies Record<
  'avatar' | 'banner' | 'bio',
  {
    action: StaffAction;
    value: (m: MemberProfile) => string | null;
    change: Partial<Pick<MemberProfile, 'avatarUrl' | 'bannerUrl' | 'bio'>>;
    prefix: ((guildId: bigint, userId: bigint) => string) | null;
  }
>;

/**
 * Someone's profile in one server, by `guild_members`' primary key with its guild: 404
 * `5001` if it isn't a server or they aren't in it (suspended or not: the staff still sees it).
 */
async function memberProfileIn(guildId: bigint, userId: bigint): Promise<MemberProfile> {
  const [row] = await db
    .select({
      type: schema.guilds.type,
      guildName: schema.guilds.name,
      avatarUrl: schema.guildMembers.avatarUrl,
      bannerUrl: schema.guildMembers.bannerUrl,
      bio: schema.guildMembers.bio,
    })
    .from(schema.guildMembers)
    .innerJoin(schema.guilds, eq(schema.guilds.id, schema.guildMembers.guildId))
    .where(and(eq(schema.guildMembers.guildId, guildId), eq(schema.guildMembers.userId, userId)))
    .limit(1);
  if (row?.type !== 'server') throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
  return {
    guildName: row.guildName ?? '',
    avatarUrl: row.avatarUrl,
    bannerUrl: row.bannerUrl,
    bio: row.bio,
  };
}

/** In a restricted case, the image goes to the private evidence bucket before it's deleted. */
async function keepRestrictedImage(
  body: ContentDecision,
  decisionId: bigint,
  url: string | null,
  prefix: string,
): Promise<void> {
  if (reasonEntry(body.reasonCode).treatment !== 'restricted' || url === null) return;
  const key = imageKeyOf(url, prefix);
  if (key !== null) await preserveEvidence(decisionId, [key]);
}

/**
 * The catalog's rules for a removal, before anything is read: a code that doesn't allow
 * removing is 400 even when there turns out to be nothing to remove.
 */
function assertRemovalValid(body: ContentDecision, target: DecisionTarget): void {
  assertDecisionValid({ ...common(0n, body), type: 'content_removal', target, facts: null });
}

export function registerAdminDecisionRoutes(app: FastifyInstance): void {
  // --- Deciding ---

  app.post('/api/admin/v1/sanctions', async (request, reply) => {
    const me = await requireStaff(request);
    const body = createDecisionSchema.parse(request.body);
    // Removing content goes through its own routes: they're what removes it.
    if (body.type === 'content_removal') {
      throw new ApiError(ErrorCode.INVALID_BODY, 400, {
        type: 'Content is removed through its own routes (messages, profile, server).',
      });
    }
    // An application is suspended through its own route, which suspends it (0.0.25).
    if (body.type === 'application_suspension') {
      throw new ApiError(ErrorCode.INVALID_BODY, 400, {
        type: 'An application is suspended through POST /applications/:id/suspend.',
      });
    }
    if (body.type === 'guild_suspension' && me.role !== 'admin') {
      throw new ApiError(ErrorCode.NOT_STAFF, 403);
    }
    const target: DecisionTarget =
      body.type === 'guild_suspension'
        ? { kind: 'server', guildId: internalId(body.guildId ?? '') }
        : { kind: 'user', userId: internalId(body.userId ?? '') };
    if (target.kind === 'server' ? body.guildId === undefined : body.userId === undefined) {
      throw new ApiError(ErrorCode.INVALID_BODY, 400, {
        target: 'A server can only be suspended; the other decisions are about people.',
      });
    }
    if (target.kind === 'user') await assertNotStaff(target.userId);
    // A bot isn't decided about as a person (its owner would get "your account is suspended"):
    // its application is suspended, through its own route (0.0.25).
    if (target.kind === 'user' && (await isBotUser(target.userId))) {
      throw new ApiError(ErrorCode.INVALID_BODY, 400, {
        userId: 'That account is a bot: suspend its application instead.',
      });
    }
    const facts = await factsOfMessages(
      body.messageIds,
      target.kind === 'user' ? target.userId : null,
    );
    const { row, signupBlocks } = await decide({
      ...common(me.userId, body),
      type: body.type,
      target,
      durationHours: body.durationHours,
      limits: body.limits,
      facts,
    });
    await recordStaffAction({
      staffId: me.userId,
      action: 'sanction_create',
      targetType: target.kind === 'user' ? 'user' : 'guild',
      targetId: target.kind === 'user' ? target.userId : target.guildId,
      reason: body.internalNote,
      details: {
        sanction: row.id.toString(),
        decision: row.id.toString(),
        type: row.type,
        reasonCode: row.reasonCode,
        treatment: row.treatment,
        limits: row.limits,
        hours: body.durationHours ?? null,
        report: body.reportId ?? null,
        // How many IPs and devices can't create accounts because of this decision (docs/02).
        signupBlocks,
      },
    });
    return reply.status(201).send((await adminSanctions([row]))[0]);
  });

  /**
   * Exactly what would be sent, composed and not written (`POST /sanctions/preview`): in the
   * person's language and in the staff member's. The same checks as deciding, so what the
   * preview shows can be decided.
   */
  app.post('/api/admin/v1/sanctions/preview', async (request) => {
    const me = await requireStaff(request);
    const body = previewDecisionSchema.parse(request.body);
    // Removing an incoming webhook's messages (0.0.23): it's about whoever created the webhook,
    // or the server's owner, whatever the panel sent (the same as `POST /messages/remove`).
    const fromWebhook =
      body.messageIds === undefined || body.messageIds.length === 0
        ? null
        : await webhookDecisionTarget(await staffMessages(body.messageIds.map(internalId)));
    let target: DecisionTarget =
      fromWebhook ??
      (body.applicationId !== undefined
        ? {
            kind: 'application',
            applicationId: (await applicationRowForStaff(internalId(body.applicationId))).id,
          }
        : body.guildId !== undefined && body.userId === undefined
          ? { kind: 'server', guildId: internalId(body.guildId) }
          : { kind: 'user', userId: internalId(body.userId ?? '') });
    if (fromWebhook === null && target.kind === 'user' && body.userId === undefined) {
      throw new ApiError(ErrorCode.INVALID_BODY, 400, { target: 'Who it is about.' });
    }
    // Removing a bot's content is about its application (U20), as the removal routes decide it:
    // the preview shows what its owner will get.
    const bot =
      fromWebhook === null && target.kind === 'user' && body.type === 'content_removal'
        ? await applicationOfBot(target.userId)
        : null;
    if (bot !== null) target = { kind: 'application', applicationId: bot.id };
    const context = await decisionContext(target, optionalInternalId(body.reportId));
    let facts: DecisionFacts | null = await factsOfMessages(
      body.messageIds,
      target.kind === 'user' ? target.userId : bot === null ? null : bot.id,
    );
    if (bot !== null && facts !== null && facts.kind === 'messages') {
      facts = { ...facts, application: bot.name };
    } else if (target.kind === 'application') {
      // Its name, as the notice will say it (the facts `suspendApplication` stores).
      facts = {
        kind: 'application',
        application: (await applicationRowForStaff(target.applicationId)).name,
        at: new Date().toISOString(),
      };
    }
    const piece: RemovablePiece | undefined = body.piece;
    if (piece !== undefined) {
      const at = new Date().toISOString();
      if (piece === 'guild_icon' || piece === 'guild_banner' || piece === 'discovery_listing') {
        facts = { kind: piece, server: context.serverName ?? '', at };
      } else if (piece === 'member_avatar' || piece === 'member_banner' || piece === 'member_bio') {
        // Their profile in one server (Klang 0.0.28, P3): the notice names it.
        if (body.guildId === undefined || target.kind !== 'user') {
          throw new ApiError(ErrorCode.INVALID_BODY, 400, { guildId: 'Which server.' });
        }
        const member = await memberProfileIn(internalId(body.guildId), target.userId);
        facts = { kind: MEMBER_PIECES[piece], server: member.guildName, at };
      } else {
        facts = { kind: piece, at, ...(bot === null ? {} : { application: bot.name }) };
      }
    }
    const input: DecisionInput = {
      ...common(me.userId, { ...body, internalNote: '' }),
      type: body.type,
      target,
      durationHours: body.durationHours,
      limits: body.limits,
      facts,
    };
    // The preview checks the catalog but not the confirmations: it's shown while filling in.
    assertDecisionValid({ ...input, evidenceConfirmed: true, authorityNotice: 'not_required' });
    return previewNotice(input, context, await localeOfUser(me.userId));
  });

  app.get('/api/admin/v1/sanctions/:id', async (request): Promise<AdminDecisionDetail> => {
    await requireStaff(request);
    const { id } = idParams.parse(request.params);
    const decisionId = id;
    const [row] = await db
      .select()
      .from(schema.platformSanctions)
      .where(eq(schema.platformSanctions.id, decisionId))
      .limit(1);
    if (!row) throw new ApiError(ErrorCode.UNKNOWN_SANCTION, 404);
    const [[decision], notes, [appeal]] = await Promise.all([
      adminSanctions([row]),
      db
        .select()
        .from(schema.staffNotes)
        .where(
          and(
            eq(schema.staffNotes.targetType, 'decision'),
            eq(schema.staffNotes.targetId, decisionId),
          ),
        )
        .orderBy(asc(schema.staffNotes.id))
        .limit(100),
      db
        .select()
        .from(schema.reports)
        .where(
          and(eq(schema.reports.targetType, 'appeal'), eq(schema.reports.sanctionId, decisionId)),
        )
        .limit(1),
    ]);
    if (!decision) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
    const who = await adminUsers(notes.map((n) => n.staffId));
    return {
      ...decision,
      notes: notes.map((n): AdminStaffNote => ({
        id: n.id.toString(),
        staff: who.get(n.staffId.toString()) ?? null,
        body: n.body,
        createdAt: n.createdAt.toISOString(),
        expiresAt: n.expiresAt.toISOString(),
      })),
      appeal: appeal ? ((await adminReports([appeal]))[0] ?? null) : null,
    };
  });

  app.post('/api/admin/v1/sanctions/:id/revoke', async (request, reply) => {
    const me = await requireStaff(request);
    const { id } = idParams.parse(request.params);
    const { reason } = revokeSanctionSchema.parse(request.body);
    const { row, liftedBlocks } = await revokeDecision(id, me.userId, me.role);
    // From 0.0.22 it points at the account or the server, so it shows in their tab, with the
    // decision in `details` (as `sanction_create` does; docs/02, the staff audit log).
    await recordStaffAction({
      staffId: me.userId,
      action: 'sanction_revoke',
      // An application's suspension points at the application (its page shows it).
      targetType:
        row.type === 'application_suspension'
          ? 'application'
          : row.userId === null
            ? 'guild'
            : 'user',
      targetId: row.userId ?? row.guildId ?? undefined,
      reason,
      details: { sanction: row.id.toString(), type: row.type, liftedSignupBlocks: liftedBlocks },
    });
    return reply.status(204).send();
  });

  // --- Removing messages: 1 to 50 of the same author, one decision ---

  const removeMessages = async (
    staffId: bigint,
    ids: readonly bigint[],
    body: ContentDecision,
  ): Promise<{ readonly decision: string | null } | null> => {
    assertRemovalValid(body, { kind: 'user', userId: 0n });
    const all = await staffMessages(ids);
    if (all.length !== ids.length) throw new ApiError(ErrorCode.UNKNOWN_MESSAGE, 404);
    // The author, or the webhook (0.0.23): a webhook's messages are all of one webhook.
    const authors = new Set(
      all.map((m) =>
        m.webhook === null
          ? (m.authorId?.toString() ?? null)
          : `webhook:${m.webhook.id.toString()}`,
      ),
    );
    if (authors.size !== 1) {
      throw new ApiError(ErrorCode.INVALID_BODY, 400, {
        messageIds: 'The messages have to be from the same author.',
      });
    }
    // The ones already deleted are skipped; with none left, nothing is decided.
    const live = all.filter((m) => m.deletedAt === null);
    if (live.length === 0) return null;
    // An incoming webhook's messages (0.0.23): the decision is about whoever created the
    // webhook, or the server's owner (`webhookDecisionTarget`), and its facts name the webhook.
    const webhookTarget = await webhookDecisionTarget(live);
    const webhookName = live[0]?.webhook?.name ?? null;
    // A bot's messages are about its application (U20): its owner is told and can appeal.
    const bot =
      webhookTarget === null && live[0]?.authorId != null
        ? await applicationOfBot(live[0].authorId)
        : null;
    const target: DecisionTarget | null =
      webhookTarget ??
      (bot !== null
        ? { kind: 'application', applicationId: bot.id }
        : live[0]?.authorId == null
          ? null
          : { kind: 'user', userId: live[0].authorId });
    const authorId = target?.kind === 'user' ? target.userId : null;
    // Removing someone's messages is a decision about them: never about the staff, like
    // `POST /sanctions` (docs/09, the 0.0.22 review).
    if (authorId !== null) await assertNotStaff(authorId);
    const rows = await db
      .select()
      .from(schema.messages)
      .where(
        inArray(
          schema.messages.id,
          live.map((m) => m.id),
        ),
      )
      .limit(live.length);
    const detached: { messageId: bigint; keys: string[] }[] = [];
    let decisionId: bigint | null = null;

    const tombstone = async (tx: Transaction): Promise<void> => {
      detached.length = 0;
      for (const row of rows) {
        detached.push({ messageId: row.id, keys: await tombstoneInTransaction(tx, row) });
      }
    };
    if (target === null) {
      // A deleted account's messages: there's nobody to tell, so no decision; the log says so.
      await db.transaction(tombstone);
    } else {
      // In a restricted case, its attachments go to the private evidence bucket first.
      const id = generate();
      if (reasonEntry(body.reasonCode).treatment === 'restricted') {
        const attachments = await db
          .select({ r2Key: schema.attachments.r2Key })
          .from(schema.attachments)
          .where(
            inArray(
              schema.attachments.messageId,
              live.map((m) => m.id),
            ),
          )
          .limit(live.length * 10);
        await preserveEvidence(
          id,
          attachments.map((a) => a.r2Key),
        );
      }
      const { row } = await decide(
        {
          ...common(staffId, body),
          type: 'content_removal',
          target,
          facts: withApplication(messagesFacts(live, live.length, webhookName), bot),
        },
        { id, apply: (tx) => tombstone(tx) },
      );
      decisionId = row.id;
    }
    // Message by message: a reported file is kept whichever of the batch it belongs to.
    const { keys, context } = keysByMessage(detached);
    disposeInBackground(keys, context);
    for (const message of live) {
      await publishToGuild(message.guildId, GatewayEvent.MESSAGE_DELETE, {
        id: message.id.toString(),
        channelId: message.channelId.toString(),
        guildId: message.guildId.toString(),
      });
      await recordStaffAction({
        staffId,
        action: 'message_remove',
        targetType: 'message',
        targetId: message.id,
        reason: body.internalNote,
        details: {
          report: body.reportId ?? null,
          decision: decisionId?.toString() ?? null,
          reasonCode: body.reasonCode,
        },
      });
    }
    return { decision: decisionId?.toString() ?? null };
  };

  app.post('/api/admin/v1/messages/:id/remove', async (request, reply) => {
    const me = await requireStaff(request);
    const { id } = idParams.parse(request.params);
    const body = contentDecisionSchema.parse(request.body);
    const done = await removeMessages(me.userId, [id], body);
    return reply.status(done === null ? 204 : 201).send(done ?? undefined);
  });

  app.post('/api/admin/v1/messages/remove', async (request, reply) => {
    const me = await requireStaff(request);
    const body = removeMessagesSchema.parse(request.body);
    const done = await removeMessages(me.userId, body.messageIds.map(internalId), body);
    return reply.status(done === null ? 204 : 201).send(done ?? undefined);
  });

  // --- What's public: removing it (docs/09, moderating public content) ---
  //
  // What someone uploads or writes and others see without asking. Always a decision with its
  // notice; the image is also deleted from storage (its URL is public) and, in a restricted
  // case, copied to the private evidence bucket first. If there was nothing any more, nothing
  // is done or recorded.

  for (const [route, removal] of Object.entries(PROFILE_PIECES)) {
    app.post(`/api/admin/v1/users/:id/${route}/remove`, async (request, reply) => {
      const me = await requireStaff(request);
      const { id } = idParams.parse(request.params);
      const body = contentDecisionSchema.parse(request.body);
      const userId = id;
      assertRemovalValid(body, { kind: 'user', userId });
      // A decision about them, with its notice: never about the staff (see `removeMessages`).
      await assertNotStaff(userId);
      const [current] = await db
        .select()
        .from(schema.users)
        .where(eq(schema.users.id, userId))
        .limit(1);
      if (!current) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);
      const previous = removal.value(current);
      if (previous === null) return reply.status(204).send();
      // A bot's avatar is its application's icon, under its own prefix, and its display name is
      // its application's name (0.0.25): both go with it, or the image stayed public and both
      // kept showing in its profile, the install screen and Integrations (docs/09, the 0.0.25
      // review).
      const prefix =
        current.bot && removal.piece === 'avatar' ? applicationIconPrefix : removal.prefix;

      // And the decision is about its application (U20): the notice goes to its owner, who
      // can appeal it, and names the application as it was.
      const bot = current.bot ? await applicationOfBot(userId) : null;

      const decisionId = generate();
      if (prefix !== null) {
        await keepRestrictedImage(body, decisionId, previous, prefix(userId));
      }
      let updated: UserRow | undefined;
      const { row } = await decide(
        {
          ...common(me.userId, body),
          type: 'content_removal',
          target:
            bot === null
              ? { kind: 'user', userId }
              : { kind: 'application', applicationId: bot.id },
          facts: {
            kind: removal.piece,
            at: new Date().toISOString(),
            ...(bot === null ? {} : { application: bot.name }),
          },
        },
        {
          id: decisionId,
          apply: async (tx) => {
            [updated] = await tx
              .update(schema.users)
              .set({ ...removal.change(current), updatedAt: new Date() })
              .where(eq(schema.users.id, userId))
              .returning();
            if (current.bot && removal.piece === 'avatar') {
              await tx
                .update(schema.applications)
                .set({ iconKey: null })
                .where(eq(schema.applications.id, userId));
            }
            if (current.bot && removal.piece === 'display_name') {
              await tx
                .update(schema.applications)
                .set({ name: current.username })
                .where(eq(schema.applications.id, userId));
            }
          },
        },
      );
      const deleted = prefix === null ? null : await deleteRemovedImage(previous, prefix(userId));
      if (deleted === false) {
        request.log.warn(
          { userId: id.toString(), route },
          'Could not delete the removed image from storage.',
        );
      }
      await recordStaffAction({
        staffId: me.userId,
        action: removal.action,
        targetType: 'user',
        targetId: userId,
        reason: body.internalNote,
        details: {
          before: previous,
          report: body.reportId ?? null,
          decision: row.id.toString(),
          reasonCode: body.reasonCode,
          ...(deleted === null ? {} : { deletedFromStorage: deleted }),
          // Which piece, where the action is shared (pronouns and links go as `bio_remove`).
          ...(removal.piece === 'pronouns' || removal.piece === 'links'
            ? { piece: removal.piece }
            : {}),
        },
      });
      // It stops being visible everywhere, not only in their tabs (USER_PROFILE_UPDATE).
      if (updated) await announceProfile(updated);
      return reply.status(201).send({ decision: row.id.toString() });
    });
  }

  /**
   * Someone's avatar, banner or bio **in one server** (Klang 0.0.28, P3; docs/18): the same as
   * the global ones (a decision with its notice, which names the server; the evidence copy in a
   * restricted case; the image deleted from storage), then a `GUILD_MEMBER_UPDATE` to the server,
   * as when they change it themselves. In the staff log, the global action with `details.guild`.
   */
  for (const [route, removal] of Object.entries(MEMBER_PROFILE_PIECES)) {
    const kind = route as keyof typeof MEMBER_PROFILE_PIECES;
    app.post(
      `/api/admin/v1/guilds/:guildId/members/:userId/${route}/remove`,
      async (request, reply) => {
        const me = await requireStaff(request);
        const params = memberParams.parse(request.params);
        const body = contentDecisionSchema.parse(request.body);
        const { guildId, userId } = params;
        assertRemovalValid(body, { kind: 'user', userId });
        await assertNotStaff(userId);
        const current = await memberProfileIn(guildId, userId);
        const previous = removal.value(current);
        if (previous === null) return reply.status(204).send();
        const prefix = removal.prefix === null ? null : removal.prefix(guildId, userId);

        const decisionId = generate();
        if (prefix !== null) await keepRestrictedImage(body, decisionId, previous, prefix);
        const { row } = await decide(
          {
            ...common(me.userId, body),
            type: 'content_removal',
            target: { kind: 'user', userId },
            facts: { kind, server: current.guildName, at: new Date().toISOString() },
          },
          {
            id: decisionId,
            apply: async (tx) => {
              await tx
                .update(schema.guildMembers)
                .set(removal.change)
                .where(
                  and(
                    eq(schema.guildMembers.guildId, guildId),
                    eq(schema.guildMembers.userId, userId),
                  ),
                );
            },
          },
        );
        const deleted = prefix === null ? null : await deleteRemovedImage(previous, prefix);
        if (deleted === false) {
          request.log.warn(
            { guildId: params.guildId, userId: params.userId, route },
            'Could not delete the removed image from storage.',
          );
        }
        await recordStaffAction({
          staffId: me.userId,
          action: removal.action,
          targetType: 'user',
          targetId: userId,
          reason: body.internalNote,
          details: {
            before: previous,
            report: body.reportId ?? null,
            decision: row.id.toString(),
            reasonCode: body.reasonCode,
            // Their profile in this server, not the global one.
            guild: guildId.toString(),
            guildName: current.guildName,
            ...(deleted === null ? {} : { deletedFromStorage: deleted }),
          },
        });
        // The whole server stops seeing it, as when they remove it themselves.
        const member = await memberOf(guildId, userId);
        if (member) {
          await publishToGuild(guildId, GatewayEvent.GUILD_MEMBER_UPDATE, member, {
            changesAccess: false,
          });
        }
        return reply.status(201).send({ decision: row.id.toString() });
      },
    );
  }

  for (const what of ['icon', 'banner'] as const) {
    app.post(`/api/admin/v1/guilds/:id/${what}/remove`, async (request, reply) => {
      const me = await requireStaff(request);
      const { id } = idParams.parse(request.params);
      const body = contentDecisionSchema.parse(request.body);
      const guildId = id;
      assertRemovalValid(body, { kind: 'server', guildId });
      const [current] = await db
        .select()
        .from(schema.guilds)
        .where(and(eq(schema.guilds.id, guildId), eq(schema.guilds.type, 'server')))
        .limit(1);
      if (!current) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
      const previous = what === 'icon' ? current.iconUrl : current.bannerUrl;
      if (previous === null) return reply.status(204).send();
      const prefix = what === 'icon' ? groupIconPrefix(guildId) : guildBannerPrefix(guildId);

      const decisionId = generate();
      await keepRestrictedImage(body, decisionId, previous, prefix);
      const { row } = await decide(
        {
          ...common(me.userId, body),
          type: 'content_removal',
          target: { kind: 'server', guildId },
          facts: {
            kind: what === 'icon' ? 'guild_icon' : 'guild_banner',
            server: current.name ?? '',
            at: new Date().toISOString(),
          },
        },
        {
          id: decisionId,
          apply: async (tx) => {
            await tx
              .update(schema.guilds)
              .set(what === 'icon' ? { iconUrl: null } : { bannerUrl: null })
              .where(eq(schema.guilds.id, guildId));
          },
        },
      );
      const deleted = await deleteRemovedImage(previous, prefix);
      if (!deleted) {
        request.log.warn(
          { guildId: id.toString(), what },
          'Could not delete the removed image from storage.',
        );
      }
      await recordStaffAction({
        staffId: me.userId,
        action: what === 'icon' ? 'guild_icon_remove' : 'guild_banner_remove',
        targetType: 'guild',
        targetId: guildId,
        reason: body.internalNote,
        details: {
          before: previous,
          report: body.reportId ?? null,
          decision: row.id.toString(),
          reasonCode: body.reasonCode,
          deletedFromStorage: deleted,
        },
      });
      // The whole server stops seeing it right away, as when its manager removes it.
      await publishToGuild(guildId, GatewayEvent.GUILD_UPDATE, await serverMetaOf(guildId));
      // And Discovery, if it's listed there, without waiting for its list to expire.
      await invalidateDiscovery();
      return reply.status(201).send({ decision: row.id.toString() });
    });
  }
}
