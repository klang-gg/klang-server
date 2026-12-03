/**
 * A ticket's system lines (`ticket_event`, docs/02, tickets): how they're written and how
 * they're published. Separate from tickets.ts so the server-leave path (on-leave.ts), which
 * runs inside `kickMember`, can use it too, without importing what servers.ts imports.
 */
import { inArray, schema } from '@klang/db';
import type { GatewayEvent } from '@klang/protocol';
import { generate, type TicketEventAction } from '@klang/shared';

import { db } from '../db.js';
import { publishToGuild } from '../gateway.js';
import { messageForEvent } from '../messages.js';

import type { TicketRow } from './read.js';

/** The system line of what happened, written by whoever did it. */
export function eventLine(input: {
  readonly id?: bigint;
  readonly ticket: Pick<TicketRow, 'channelId' | 'guildId'>;
  readonly actorId: bigint;
  readonly action: TicketEventAction;
  readonly userId?: bigint | undefined;
  /**
   * Whom the line mentions. A ticket's lines don't notify, except the handover one: it counts
   * as a mention for whoever it's handed to (docs/02, tickets).
   */
  readonly mentions?: bigint | undefined;
}): typeof schema.messages.$inferInsert & { id: bigint } {
  return {
    id: input.id ?? generate(),
    channelId: input.ticket.channelId,
    guildId: input.ticket.guildId,
    authorId: input.actorId,
    type: 'ticket_event',
    ...(input.mentions === undefined ? {} : { mentionUserIds: [input.mentions] }),
    content: '',
    ticketEvent: {
      action: input.action,
      ...(input.userId === undefined ? {} : { userId: input.userId.toString() }),
    },
  };
}

/** Publishes some of the channel's messages (the new lines), in their order, read again. */
export async function publishMessages(
  guildId: bigint,
  event: GatewayEvent,
  ids: readonly bigint[],
  viewerId: bigint,
): Promise<void> {
  if (ids.length === 0) return;
  const rows = await db
    .select()
    .from(schema.messages)
    .where(inArray(schema.messages.id, [...ids]))
    .limit(ids.length);
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const id of ids) {
    const row = byId.get(id);
    if (row) await publishToGuild(guildId, event, await messageForEvent(row, viewerId));
  }
}
