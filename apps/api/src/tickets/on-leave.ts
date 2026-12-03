/**
 * The tickets of whoever leaves a server (19 October 2026; docs/02,
 * tickets): their **open** tickets close by themselves. Leaving, being kicked, being
 * banned or having their account deleted (the purge removes them from each server) all go
 * through `kickMember` or `banMember` (servers.ts), and both call here: a single path.
 *
 * Closing is the same as closing it by hand (tickets.ts): status `closed`, the user
 * overwrites out (the added ones stop seeing it), a `ticket_event` line (`opener_left`) and
 * its audit entry (`ticket_close`, with `motivo: 'opener_left'`). That way they stop counting
 * towards the cap of 50 and the team sees that they were closed and why. Reopening one
 * without them inside gives `4052`.
 *
 * In two parts: what it writes, **inside the transaction** that removes them from the server
 * (either both things happen or neither), and what it announces, **afterwards**: the
 * invalidation of the whole server (the overwrites and the channel's status change in the
 * team's view) and, with it already published, the line and the rebuilt welcome, which that
 * way no longer reach whoever leaves.
 */
import { and, eq, inArray, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import { generate } from '@klang/shared';

import type { db } from '../db.js';
import { invalidatePermissions } from '../gateway.js';

import { eventLine, publishMessages } from './lines.js';

/** What writes inside a transaction: the `tx` of `db.transaction`. */
type Executor = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** A ticket closed on leaving: what's needed to announce it afterwards. */
export interface TicketClosedOnLeave {
  readonly id: bigint;
  readonly channelId: bigint;
  /** The id of its `opener_left` line. */
  readonly line: bigint;
}

/** What was closed when removing someone from a server, for `announceClosedTickets`. */
export interface ClosedOnLeave {
  readonly guildId: bigint;
  readonly userId: bigint;
  readonly tickets: readonly TicketClosedOnLeave[];
}

/**
 * Closes the open tickets someone opened in a server, inside the transaction that removes
 * them. One statement for all of them (by the partial index `(guild_id, opened_by,
 * option_id) WHERE status = 'open'`), another for their user overwrites, another for their
 * lines and another for the audit log: never one query per ticket. Only those still open
 * when writing (`returning`): one the team closes at the same time isn't counted twice.
 */
export async function closeLeaverTickets(
  tx: Executor,
  guildId: bigint,
  userId: bigint,
): Promise<ClosedOnLeave> {
  const t = schema.tickets;
  // An `UPDATE … RETURNING` has no `LIMIT`: there are at most
  // `MAX_OPEN_TICKETS_PER_SERVER` (50) open in a server, so the `where` can't return more.
  const closed = await tx
    .update(t)
    .set({ status: 'closed', closedBy: userId, closedAt: new Date() })
    .where(and(eq(t.guildId, guildId), eq(t.openedBy, userId), eq(t.status, 'open')))
    .returning({ id: t.id, channelId: t.channelId, number: t.number });
  if (closed.length === 0) return { guildId, userId, tickets: [] };

  const channels = closed.map((ticket) => ticket.channelId);
  // As when closing it by hand: the user overwrites out (theirs, if any was left, and those
  // of the added ones). The team still sees it through their roles.
  await tx
    .delete(schema.channelOverwrites)
    .where(
      and(
        inArray(schema.channelOverwrites.channelId, channels),
        eq(schema.channelOverwrites.targetType, 'member'),
      ),
    );

  const withLine = closed.map((ticket) => ({
    ticket,
    line: eventLine({
      ticket: { guildId, channelId: ticket.channelId },
      // Whoever leaves writes it: it's what they did (if they were kicked, who did it is
      // already in the audit log, with its `member_kick` or `member_ban`).
      actorId: userId,
      action: 'opener_left',
      userId,
    }),
  }));
  await tx.insert(schema.messages).values(withLine.map(({ line }) => line));
  await tx.insert(schema.auditLogs).values(
    closed.map((ticket) => ({
      id: generate(),
      guildId,
      actorId: userId,
      action: 'ticket_close' as const,
      targetId: ticket.channelId,
      changes: {
        ticket: {
          before: null,
          after: { number: ticket.number, userId: userId.toString(), reason: 'opener_left' },
        },
      },
    })),
  );

  return {
    guildId,
    userId,
    tickets: withLine.map(({ ticket, line }) => ({
      id: ticket.id,
      channelId: ticket.channelId,
      line: line.id,
    })),
  };
}

/**
 * After the transaction: the invalidation of the whole server (the added ones stop seeing
 * the channel and the team gets the rebuilt view with the ticket closed) and then, for each
 * ticket, its line (`MESSAGE_CREATE`) and the welcome with the ticket closed
 * (`MESSAGE_UPDATE`), as when closing it by hand. With nothing closed, nothing.
 */
export async function announceClosedTickets(closed: ClosedOnLeave): Promise<void> {
  if (closed.tickets.length === 0) return;
  const { guildId, userId } = closed;
  await invalidatePermissions(guildId);
  for (const ticket of closed.tickets) {
    await publishMessages(guildId, GatewayEvent.MESSAGE_CREATE, [ticket.line], userId);
    await publishMessages(guildId, GatewayEvent.MESSAGE_UPDATE, [ticket.id], userId);
  }
}
