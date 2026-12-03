/**
 * Tickets (docs/02, tickets, docs/04): opening them from a panel and, in their channel,
 * claiming, closing, reopening, deleting them and adding or removing people.
 *
 * A ticket is a normal text channel: it's created with `createChannel` (and its plan's
 * channel cap) and its overwrites, and each thing that changes who sees it publishes the
 * permissions invalidation, as when touching the overwrites by hand (the channel appears or
 * disappears with the rebuilt view). What happens is told with a `ticket_event` line in the
 * channel and the welcome goes out again with its `MESSAGE_UPDATE`. Who can do what is
 * decided by the pure rules in `@klang/shared` (tickets.ts), against what's in Postgres now.
 * What happens when the opener leaves the server, in on-leave.ts.
 */
import { and, eq, inArray, isNull, or, resolvePermissions, schema, sql } from '@klang/db';
import { GatewayEvent, type ChannelTicketUpdatePayload } from '@klang/protocol';
import {
  ErrorCode,
  MAX_OPEN_TICKETS_PER_SERVER,
  TICKET_PERMISSIONS,
  Permission,
  isTicketTeamMember,
  isTimedOut,
  generate,
  has,
  transferRefusalReason,
  ticketChannelName,
  canActOnTicket,
  validateTicketAnswers,
  type TicketAction,
  type OpenTicketResponse,
} from '@klang/shared';
import type { FastifyBaseLogger } from 'fastify';

import { automodFor, enforceAutomod } from '../automod/check.js';
import { db } from '../db.js';
import { ApiError } from '../errors.js';
import { invalidatePermissionsFor, publishToGuild } from '../gateway.js';
import { countMentions } from '../mentions.js';
import { notifyMessage } from '../notifications.js';
import {
  requireChannelAccess,
  missingPermissionError,
  type ChannelAccess,
} from '../permissions.js';
import { inBackground } from '../send-message.js';
import { audit, createChannel, deleteChannel } from '../servers.js';

import { eventLine, publishMessages } from './lines.js';
import { withAvailability, teamsOf, typesOf, type TicketRow } from './read.js';
import { ticketViewers } from './viewers.js';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

// --- Opening ---

/**
 * Opens a ticket from a panel. The caller has already checked that they see the panel's
 * channel and the rate limit. A timed-out member can also open one (docs/04, timeouts):
 * it's how they appeal, and it counts towards their caps like anyone else's.
 *
 * First what doesn't write: the panel and the type (`5050`), that the button can open now
 * (`4050`), the answers (400) and the AutoMod over them (`4020`). Then, in a transaction with
 * the server's row locked: the caps (`6050`, `6051`), the number, the channel (with the
 * plan's channel cap, `6001`), its overwrites, the ticket's row and the welcome. Two openings
 * at once are ordered: they neither share a number nor go over the cap.
 *
 * The `reason` keys in the error details are wire (the client reads them), in Spanish until
 * 0.0.22 (docs/17, the values).
 */
export async function openTicket(input: {
  readonly access: ChannelAccess;
  readonly messageId: bigint;
  readonly userId: bigint;
  readonly optionId: string;
  readonly answers: readonly { readonly questionId: string; readonly answer: string }[];
  readonly log: FastifyBaseLogger;
}): Promise<OpenTicketResponse> {
  const { access, messageId, userId, optionId } = input;
  const guildId = access.guildId;
  const [panel] = await db
    .select()
    .from(schema.ticketPanels)
    .where(
      and(
        eq(schema.ticketPanels.messageId, messageId),
        eq(schema.ticketPanels.channelId, access.channel.id),
      ),
    )
    .limit(1);
  if (panel?.guildId !== guildId) throw new ApiError(ErrorCode.UNKNOWN_TICKET_PANEL, 404);
  const type = typesOf(panel).find((t) => t.id === optionId);
  if (!type) throw new ApiError(ErrorCode.UNKNOWN_TICKET_PANEL, 404, { optionId });

  const [withReasons] = await withAvailability([panel]);
  // Without data (the server half-way), as if nobody managed the panel.
  const reason = withReasons?.reasons.has(type.id)
    ? (withReasons.reasons.get(type.id) ?? null)
    : 'no_manager';
  if (reason !== null) {
    throw new ApiError(ErrorCode.TICKET_OPTION_UNAVAILABLE, 403, {
      optionId,
      reason,
    });
  }

  const answers = validateTicketAnswers(type.questions, input.answers);
  if (!answers.ok) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      answers: { questionId: answers.questionId, reason: answers.reason },
    });
  }
  // The answers, like a message in the panel's channel: if the AutoMod blocks it, it doesn't open.
  if (answers.answers.length > 0) {
    await enforceAutomod({
      automod: automodFor(access),
      access,
      authorId: userId,
      content: answers.answers.map((r) => r.answer).join('\n'),
      log: input.log,
    });
  }

  const ticketId = generate();
  const { channelId, number } = await db.transaction(async (tx) => {
    const [server] = await tx
      .select({ ticketCounter: schema.guilds.ticketCounter })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, guildId))
      .limit(1)
      .for('update');
    if (!server) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);

    // The caps, with the partial indexes of the open ones.
    const t = schema.tickets;
    const [[open], [mine]] = await Promise.all([
      tx
        .select({ n: sql<number>`count(*)::int` })
        .from(t)
        .where(and(eq(t.guildId, guildId), eq(t.status, 'open'))),
      tx
        .select({ n: sql<number>`count(*)::int` })
        .from(t)
        .where(
          and(
            eq(t.guildId, guildId),
            eq(t.openedBy, userId),
            eq(t.optionId, type.id),
            eq(t.status, 'open'),
          ),
        ),
    ]);
    if ((open?.n ?? 0) >= MAX_OPEN_TICKETS_PER_SERVER) {
      throw new ApiError(ErrorCode.TICKET_LIMIT_REACHED, 403, {
        max: MAX_OPEN_TICKETS_PER_SERVER,
      });
    }
    if ((mine?.n ?? 0) >= type.maxOpenPerUser) {
      throw new ApiError(ErrorCode.TICKET_USER_LIMIT_REACHED, 403, { max: type.maxOpenPerUser });
    }

    const ticketNumber = server.ticketCounter + 1;
    await tx
      .update(schema.guilds)
      .set({ ticketCounter: ticketNumber })
      .where(eq(schema.guilds.id, guildId));

    // The newest, at the top of its category (or of the top level): the others of that parent
    // move down one, with the server's row already locked (docs/02, `channels.position`).
    const channel = await createChannel(
      guildId,
      { type: 'text', name: ticketChannelName(ticketNumber), parentId: type.categoryId },
      tx,
      { atTop: true },
    );

    // `@everyone` (to deny it seeing it) and the support roles that still exist.
    const roles = await tx
      .select({ id: schema.roles.id, isEveryone: schema.roles.isEveryone })
      .from(schema.roles)
      .where(
        and(
          eq(schema.roles.guildId, guildId),
          type.supportRoleIds.length === 0
            ? eq(schema.roles.isEveryone, true)
            : or(
                eq(schema.roles.isEveryone, true),
                inArray(
                  schema.roles.id,
                  type.supportRoleIds.map((id) => BigInt(id)),
                ),
              ),
        ),
      )
      .limit(type.supportRoleIds.length + 1);
    const everyone = roles.find((role) => role.isEveryone);
    if (!everyone) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
    await tx.insert(schema.channelOverwrites).values([
      {
        channelId: channel.id,
        targetId: everyone.id,
        targetType: 'role',
        allow: 0n,
        deny: Permission.VIEW_CHANNEL,
      },
      {
        channelId: channel.id,
        targetId: userId,
        targetType: 'member',
        allow: TICKET_PERMISSIONS,
        deny: 0n,
      },
      ...roles
        .filter((role) => !role.isEveryone)
        .map((role) => ({
          channelId: channel.id,
          targetId: role.id,
          targetType: 'role' as const,
          allow: TICKET_PERMISSIONS,
          deny: 0n,
        })),
    ]);

    const ticket = {
      id: ticketId,
      guildId,
      channelId: channel.id,
      panelMessageId: messageId,
      optionId: type.id,
      label: type.label,
      number: ticketNumber,
      openedBy: userId,
      answers: answers.answers,
    };
    await tx.insert(schema.tickets).values(ticket);
    // The welcome, with the same id as the ticket.
    await tx
      .insert(schema.messages)
      .values(eventLine({ id: ticketId, ticket, actorId: userId, action: 'opened' }));
    return { channelId: channel.id, number: ticketNumber };
  });

  await audit({
    guildId,
    actorId: userId,
    action: 'ticket_open',
    targetId: channelId,
    // Stored keys (`audit_log.changes`): see the notes.
    changes: {
      ticket: {
        before: null,
        after: { number, optionId: type.id, label: type.label, panel: messageId.toString() },
      },
    },
  });
  // First the view (the channel appears for the opener and the team), then the welcome.
  // Only theirs: the rest of the server doesn't see the channel (viewers.ts).
  await invalidatePermissionsFor(guildId, await ticketViewers(guildId, channelId));
  await publishMessages(guildId, GatewayEvent.MESSAGE_CREATE, [ticketId], userId);
  return { channelId: channelId.toString(), number };
}

// --- What's done in a ticket ---

interface TicketContext {
  readonly access: ChannelAccess;
  readonly ticket: TicketRow;
  /** The ticket's team roles (`teamsOf`). */
  readonly team: readonly string[];
}

/**
 * That channel's ticket and whether the caller can do that in it. Whoever doesn't see the
 * channel doesn't even know it exists (`5002`); a channel that isn't a ticket, `5051`. What
 * they can't do, `4001` (or `4010` if timed out); what doesn't fit that status, 400.
 */
async function requireAction(
  channelId: bigint,
  userId: bigint,
  action: TicketAction,
): Promise<TicketContext> {
  // Against Postgres and not the cache: what's done here changes who sees the channel.
  const access = await requireChannelAccess(channelId, userId);
  if (access.guildType !== 'server') throw new ApiError(ErrorCode.UNKNOWN_TICKET, 404);
  const [ticket] = await db
    .select()
    .from(schema.tickets)
    .where(eq(schema.tickets.channelId, channelId))
    .limit(1);
  if (!ticket) throw new ApiError(ErrorCode.UNKNOWN_TICKET, 404);

  const team = (await teamsOf([ticket])).get(ticket.id) ?? [];
  const decision = canActOnTicket({
    action,
    status: ticket.status,
    isTeam: isTicketTeamMember({
      channelPermissions: access.permissions,
      ownRoles: access.member.roles.map((role) => role.id),
      supportRoles: team,
    }),
    isOpener: ticket.openedBy === userId,
    // The timeout takes nothing away from the owner and the administrators (docs/04).
    timedOut: isTimedOut(access.member) && !has(access.permissions, Permission.ADMINISTRATOR),
  });
  if (decision === 'no') throw missingPermissionError(access.member);
  if (decision === 'status') {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      ticket: ticket.status === 'open' ? 'The ticket is open.' : 'The ticket is closed.',
    });
  }
  return { access, ticket, team };
}

/**
 * A channel's ticket as it goes in the view (`ServerChannel.ticket`), to whoever sees the
 * channel (`CHANNEL_TICKET_UPDATE`): when who handles it changes without who sees it
 * changing, the whole server's view isn't rebuilt (docs/03, tickets).
 */
async function announceTicket(ticket: TicketRow, claimedBy: bigint | null): Promise<void> {
  await publishToGuild(ticket.guildId, GatewayEvent.CHANNEL_TICKET_UPDATE, {
    guildId: ticket.guildId.toString(),
    channelId: ticket.channelId.toString(),
    ticket: {
      number: ticket.number,
      status: ticket.status,
      claimedBy: claimedBy?.toString() ?? null,
      openedBy: ticket.openedBy?.toString() ?? null,
    },
  } satisfies ChannelTicketUpdatePayload);
}

/**
 * What comes after each action: the audit log, the invalidation if who sees the channel
 * changed, the new line and the welcome with the ticket as it ended up.
 */
async function afterAction(input: {
  readonly ticket: TicketRow;
  readonly actorId: bigint;
  readonly action:
    | 'ticket_claim'
    | 'ticket_transfer'
    | 'ticket_close'
    | 'ticket_reopen'
    | 'ticket_member_add'
    | 'ticket_member_remove';
  readonly line: bigint;
  readonly changesWhoSeesIt: boolean;
  /** Who saw the channel before the change (viewers.ts): they may have stopped seeing it. */
  readonly viewersBefore?: readonly bigint[] | null;
  readonly userId?: bigint | undefined;
}): Promise<void> {
  const { ticket, actorId } = input;
  await audit({
    guildId: ticket.guildId,
    actorId,
    action: input.action,
    targetId: ticket.channelId,
    changes: {
      ticket: {
        before: null,
        after: {
          number: ticket.number,
          ...(input.userId === undefined ? {} : { userId: input.userId.toString() }),
        },
      },
    },
  });
  if (input.changesWhoSeesIt) {
    // Whoever saw it before and whoever sees it now, not the whole server (viewers.ts).
    const before = input.viewersBefore === undefined ? [] : input.viewersBefore;
    const after = await ticketViewers(ticket.guildId, ticket.channelId);
    await invalidatePermissionsFor(
      ticket.guildId,
      before === null || after === null ? null : [...before, ...after],
    );
  }
  await publishMessages(ticket.guildId, GatewayEvent.MESSAGE_CREATE, [input.line], actorId);
  await publishMessages(ticket.guildId, GatewayEvent.MESSAGE_UPDATE, [ticket.id], actorId);
}

/** Claiming: the caller starts handling it (over someone else, if there was one). */
export async function claimTicket(channelId: bigint, userId: bigint): Promise<void> {
  const { ticket } = await requireAction(channelId, userId, 'claim');
  // What you already handle changes nothing.
  if (ticket.claimedBy === userId) return;
  const line = eventLine({ ticket, actorId: userId, action: 'claimed' });
  await db.transaction(async (tx) => {
    await tx
      .update(schema.tickets)
      .set({ claimedBy: userId })
      .where(eq(schema.tickets.id, ticket.id));
    await tx.insert(schema.messages).values(line);
  });
  await afterAction({
    ticket,
    actorId: userId,
    action: 'ticket_claim',
    line: line.id,
    changesWhoSeesIt: false,
  });
  // Who handles it shows in the channel list: without rebuilding the view, only that.
  await announceTicket(ticket, userId);
}

/**
 * Handing the ticket over to another team member: they start handling it (`claimed_by`).
 * Someone from the team does it (`requireAction` with `'transfer'`, with the ticket open) and
 * whoever receives it has to be able to handle it (`transferRefusalReason`, `4051`): be in the
 * server, be on the ticket's team with their roles and their permissions in the current
 * channel, see it and not be timed out. The line mentions them: it adds the mention and the
 * notification reaches them, like a message naming them (the only ticket line that
 * notifies).
 */
export async function transferTicket(input: {
  readonly channelId: bigint;
  readonly userId: bigint;
  readonly targetId: bigint;
  readonly log: FastifyBaseLogger;
}): Promise<void> {
  const { channelId, userId, targetId } = input;
  const { ticket, team } = await requireAction(channelId, userId, 'transfer');

  // The would-be receiver's data, against Postgres: their roles and their permissions in the channel.
  const theirs =
    targetId === userId || targetId === ticket.claimedBy
      ? null
      : await resolvePermissions(db, { userId: targetId, guildId: ticket.guildId, channelId });
  const reason = transferRefusalReason({
    self: userId.toString(),
    target: targetId.toString(),
    handledBy: ticket.claimedBy?.toString() ?? null,
    targetInfo:
      theirs === null
        ? null
        : {
            isTeam: isTicketTeamMember({
              channelPermissions: theirs.permissions,
              ownRoles: theirs.member.roles.map((role) => role.id),
              supportRoles: team,
            }),
            seesChannel: has(theirs.permissions, Permission.VIEW_CHANNEL),
            timedOut:
              isTimedOut(theirs.member) && !has(theirs.permissions, Permission.ADMINISTRATOR),
          },
  });
  if (reason !== null) {
    throw new ApiError(ErrorCode.TICKET_TRANSFER_NOT_ALLOWED, 400, {
      reason,
      userId: targetId.toString(),
    });
  }

  const line = eventLine({
    ticket,
    actorId: userId,
    action: 'transferred',
    userId: targetId,
    mentions: targetId,
  });
  const transferred = await db.transaction(async (tx) => {
    // Only if it's still as it was read: open and with whoever was handling it. If someone
    // claimed or closed it in the meantime, it isn't overwritten (and it's reported like a
    // status that doesn't fit).
    const changed = await tx
      .update(schema.tickets)
      .set({ claimedBy: targetId })
      .where(
        and(
          eq(schema.tickets.id, ticket.id),
          eq(schema.tickets.status, 'open'),
          ticket.claimedBy === null
            ? isNull(schema.tickets.claimedBy)
            : eq(schema.tickets.claimedBy, ticket.claimedBy),
        ),
      )
      .returning({ id: schema.tickets.id });
    if (changed.length === 0) return false;
    await tx.insert(schema.messages).values(line);
    return true;
  });
  if (!transferred) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      ticket: 'The ticket changed in the meantime. Try again.',
    });
  }

  await afterAction({
    ticket,
    actorId: userId,
    action: 'ticket_transfer',
    line: line.id,
    changesWhoSeesIt: false,
    userId: targetId,
  });
  await announceTicket(ticket, targetId);
  // The mention, like a message's (send-message.ts): the counter and the notification, in
  // the background. It's already been checked that they see it.
  const mentions = { userIds: [targetId], roleIds: [], everyone: false };
  inBackground(input.log, 'count the ticket mention', () =>
    countMentions({
      guildId: ticket.guildId,
      channelId,
      authorId: userId,
      mentions,
    }),
  );
  inBackground(
    input.log,
    'notify the ticket',
    () =>
      notifyMessage({
        guildId: ticket.guildId,
        channelId,
        messageId: line.id,
        authorId: userId,
        content: '',
        mentions,
        replyToId: null,
      }),
    [],
  );
}

/** Removes the channel's user overwrites: the opener and the added ones stop seeing it. */
async function removePeople(tx: Transaction, channelId: bigint): Promise<void> {
  await tx
    .delete(schema.channelOverwrites)
    .where(
      and(
        eq(schema.channelOverwrites.channelId, channelId),
        eq(schema.channelOverwrites.targetType, 'member'),
      ),
    );
}

/** Gives someone what the opener of a ticket has in its channel (or leaves it if they already had it). */
function grantAccess(tx: Transaction, channelId: bigint, userId: bigint) {
  return tx
    .insert(schema.channelOverwrites)
    .values({
      channelId,
      targetId: userId,
      targetType: 'member',
      allow: TICKET_PERMISSIONS,
      deny: 0n,
    })
    .onConflictDoUpdate({
      target: [schema.channelOverwrites.channelId, schema.channelOverwrites.targetId],
      set: { allow: TICKET_PERMISSIONS, deny: 0n, targetType: 'member' },
    });
}

/** Closing: the opener and the added ones stop seeing it; the team doesn't. */
export async function closeTicket(channelId: bigint, userId: bigint): Promise<void> {
  const { ticket } = await requireAction(channelId, userId, 'close');
  const viewersBefore = await ticketViewers(ticket.guildId, ticket.channelId);
  const line = eventLine({ ticket, actorId: userId, action: 'closed' });
  await db.transaction(async (tx) => {
    await tx
      .update(schema.tickets)
      .set({ status: 'closed', closedBy: userId, closedAt: new Date() })
      .where(eq(schema.tickets.id, ticket.id));
    await removePeople(tx, ticket.channelId);
    await tx.insert(schema.messages).values(line);
  });
  await afterAction({
    ticket,
    actorId: userId,
    action: 'ticket_close',
    line: line.id,
    changesWhoSeesIt: true,
    viewersBefore,
  });
}

/**
 * Reopening: back to open and the opener sees it again; the added ones don't, they're added
 * again. If the opener is no longer in the server, it isn't reopened (`4052`): when leaving
 * they're closed by themselves (on-leave.ts), and open without them it would be a ticket
 * nobody asked for taking up the cap; if they join again, it reopens normally. It counts
 * again towards the server's cap (`6050`), with its row locked as when opening.
 */
export async function reopenTicket(channelId: bigint, userId: bigint): Promise<void> {
  const { ticket } = await requireAction(channelId, userId, 'reopen');
  const viewersBefore = await ticketViewers(ticket.guildId, ticket.channelId);
  const line = eventLine({ ticket, actorId: userId, action: 'reopened' });
  await db.transaction(async (tx) => {
    // First their member row, locked for share: if they leave (or are kicked) at the same
    // time, one of the two waits for the other and no open ticket is left from someone who's
    // gone. Before the server's, in the same order as when leaving (member and then server):
    // the other way round, the two could wait for each other.
    const [member] =
      ticket.openedBy === null
        ? []
        : await tx
            .select({ userId: schema.guildMembers.userId })
            .from(schema.guildMembers)
            .where(
              and(
                eq(schema.guildMembers.guildId, ticket.guildId),
                eq(schema.guildMembers.userId, ticket.openedBy),
              ),
            )
            .limit(1)
            .for('share');
    if (ticket.openedBy === null || !member) {
      throw new ApiError(ErrorCode.TICKET_OPENER_LEFT, 400, {
        userId: ticket.openedBy?.toString() ?? null,
      });
    }
    await tx
      .select({ id: schema.guilds.id })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, ticket.guildId))
      .limit(1)
      .for('update');
    const [open] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.tickets)
      .where(and(eq(schema.tickets.guildId, ticket.guildId), eq(schema.tickets.status, 'open')));
    if ((open?.n ?? 0) >= MAX_OPEN_TICKETS_PER_SERVER) {
      throw new ApiError(ErrorCode.TICKET_LIMIT_REACHED, 403, {
        max: MAX_OPEN_TICKETS_PER_SERVER,
      });
    }
    await tx
      .update(schema.tickets)
      .set({ status: 'open', closedBy: null, closedAt: null })
      .where(eq(schema.tickets.id, ticket.id));
    await grantAccess(tx, ticket.channelId, ticket.openedBy);
    await tx.insert(schema.messages).values(line);
  });
  await afterAction({
    ticket,
    actorId: userId,
    action: 'ticket_reopen',
    line: line.id,
    changesWhoSeesIt: true,
    viewersBefore,
  });
}

async function isMember(
  executor: Pick<typeof db, 'select'>,
  guildId: bigint,
  userId: bigint,
): Promise<boolean> {
  const [row] = await executor
    .select({ userId: schema.guildMembers.userId })
    .from(schema.guildMembers)
    .where(and(eq(schema.guildMembers.guildId, guildId), eq(schema.guildMembers.userId, userId)))
    .limit(1);
  return row !== undefined;
}

/**
 * Deleting: the whole channel, as when deleting it by hand (`deleteChannel`), even if whoever
 * deletes it doesn't have `MANAGE_CHANNELS`: only that channel and only because it's a
 * ticket. The ticket's row goes in cascade.
 */
export async function deleteTicket(channelId: bigint, userId: bigint): Promise<void> {
  const { access, ticket } = await requireAction(channelId, userId, 'delete');
  // Who saw it, before its overwrites go with the channel.
  const viewers = await ticketViewers(ticket.guildId, ticket.channelId);
  await deleteChannel(access.channel);
  await audit({
    guildId: ticket.guildId,
    actorId: userId,
    action: 'ticket_delete',
    targetId: ticket.channelId,
    changes: {
      ticket: { before: { number: ticket.number, label: ticket.label }, after: null },
    },
  });
  await invalidatePermissionsFor(ticket.guildId, viewers);
}

/** Adding someone from the server: the same the opener has. */
export async function addToTicket(
  channelId: bigint,
  userId: bigint,
  targetId: bigint,
): Promise<void> {
  const { ticket } = await requireAction(channelId, userId, 'add');
  const viewersBefore = await ticketViewers(ticket.guildId, ticket.channelId);
  if (!(await isMember(db, ticket.guildId, targetId))) {
    throw new ApiError(ErrorCode.UNKNOWN_USER, 404);
  }
  const line = eventLine({ ticket, actorId: userId, action: 'added', userId: targetId });
  const added = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ allow: schema.channelOverwrites.allow })
      .from(schema.channelOverwrites)
      .where(
        and(
          eq(schema.channelOverwrites.channelId, ticket.channelId),
          eq(schema.channelOverwrites.targetId, targetId),
        ),
      )
      .limit(1);
    // They were already there (or it's the opener): not news.
    if (existing?.allow === TICKET_PERMISSIONS) return false;
    await grantAccess(tx, ticket.channelId, targetId);
    await tx.insert(schema.messages).values(line);
    return true;
  });
  if (!added) return;
  await afterAction({
    ticket,
    actorId: userId,
    action: 'ticket_member_add',
    line: line.id,
    changesWhoSeesIt: true,
    viewersBefore,
    userId: targetId,
  });
}

/** Removing someone: their overwrite is deleted. The opener isn't removed. */
export async function removeFromTicket(
  channelId: bigint,
  userId: bigint,
  targetId: bigint,
): Promise<void> {
  const { ticket } = await requireAction(channelId, userId, 'remove');
  const viewersBefore = await ticketViewers(ticket.guildId, ticket.channelId);
  if (ticket.openedBy === targetId) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      userId: 'The person who opened the ticket can’t be removed from it.',
    });
  }
  const line = eventLine({ ticket, actorId: userId, action: 'removed', userId: targetId });
  const removed = await db.transaction(async (tx) => {
    const deleted = await tx
      .delete(schema.channelOverwrites)
      .where(
        and(
          eq(schema.channelOverwrites.channelId, ticket.channelId),
          eq(schema.channelOverwrites.targetId, targetId),
          eq(schema.channelOverwrites.targetType, 'member'),
        ),
      )
      .returning({ targetId: schema.channelOverwrites.targetId });
    // They weren't there: not news.
    if (deleted.length === 0) return false;
    await tx.insert(schema.messages).values(line);
    return true;
  });
  if (!removed) return;
  await afterAction({
    ticket,
    actorId: userId,
    action: 'ticket_member_remove',
    line: line.id,
    changesWhoSeesIt: true,
    viewersBefore,
    userId: targetId,
  });
}
