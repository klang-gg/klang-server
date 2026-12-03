/**
 * What's read from tickets to render them (docs/02, tickets): the panels with which
 * buttons open now, and each welcome message's ticket with its team. The message read
 * (`hydrate`), the Settings list and each action use it.
 *
 * Separate from the rest (paneles.ts, tickets.ts) so `messages.ts` can use it without
 * importing what in turn imports from it, as with the role panels.
 */
import { and, eq, inArray, resolvePermissions, schema, type ResolvedPermissions } from '@klang/db';
import {
  ticketTypeUnavailableReason,
  ticketSupportRoles,
  ticketTypesSchema,
  type UnavailableTicketTypeReason,
  type TicketPanel,
  type MessageTicket,
  type TicketType,
} from '@klang/shared';

import { db } from '../db.js';

export type TicketPanelRow = typeof schema.ticketPanels.$inferSelect;
export type TicketRow = typeof schema.tickets.$inferSelect;

/** Why each type doesn't open (by id), or `null` if it opens. */
export type TicketUnavailableReasons = ReadonlyMap<string, UnavailableTicketTypeReason | null>;

/** The stored types, validated again when read: what doesn't comply isn't handed out. */
export function typesOf(row: Pick<TicketPanelRow, 'options'>): TicketType[] {
  const parsed = ticketTypesSchema.safeParse(row.options);
  return parsed.success ? parsed.data : [];
}

/** The panel's manager, with their roles, or `null` if they're no longer in the server. */
function managerOf(guildId: bigint, managedBy: bigint | null): Promise<ResolvedPermissions | null> {
  if (managedBy === null) return Promise.resolve(null);
  return resolvePermissions(db, { userId: managedBy, guildId });
}

/**
 * Each panel with why each of its types doesn't open. The categories of all the panels, in
 * one query by `channels`'s PK; each one's manager, once per distinct server and manager
 * (almost always one).
 */
export async function withAvailability(
  rows: readonly TicketPanelRow[],
): Promise<{ readonly row: TicketPanelRow; readonly reasons: TicketUnavailableReasons }[]> {
  if (rows.length === 0) return [];
  const categories = [
    ...new Set(
      rows.flatMap((row) =>
        typesOf(row).flatMap((type) => (type.categoryId === null ? [] : [type.categoryId])),
      ),
    ),
  ].map((id) => BigInt(id));
  const existing =
    categories.length === 0
      ? []
      : await db
          .select({ id: schema.channels.id, guildId: schema.channels.guildId })
          .from(schema.channels)
          .where(and(inArray(schema.channels.id, categories), eq(schema.channels.type, 'category')))
          .limit(categories.length);
  const categoryGuild = new Map(existing.map((c) => [c.id.toString(), c.guildId]));

  const byManager = new Map<string, Promise<ResolvedPermissions | null>>();
  return Promise.all(
    rows.map(async (row) => {
      const key = `${row.guildId.toString()}:${row.managedBy?.toString() ?? ''}`;
      let manager = byManager.get(key);
      if (!manager) {
        manager = managerOf(row.guildId, row.managedBy);
        byManager.set(key, manager);
      }
      const resolved = await manager;
      const reasons = new Map<string, UnavailableTicketTypeReason | null>();
      for (const type of typesOf(row)) {
        reasons.set(
          type.id,
          resolved === null
            ? 'no_manager'
            : ticketTypeUnavailableReason({
                // From that same server: a category from another one doesn't do.
                categoryExists:
                  type.categoryId === null || categoryGuild.get(type.categoryId) === row.guildId,
                responsible: resolved.member,
                guild: resolved.guild,
              }),
        );
      }
      return { row, reasons };
    }),
  );
}

/** The panel as it goes in its message: without support roles or category. */
export function toTicketPanel(row: TicketPanelRow, reasons: TicketUnavailableReasons): TicketPanel {
  return {
    title: row.title,
    description: row.description,
    options: typesOf(row).map((type) => ({
      id: type.id,
      label: type.label,
      emoji: type.emoji,
      questions: type.questions,
      available: reasons.get(type.id) === null,
      reason: reasons.get(type.id) ?? null,
    })),
  };
}

/**
 * Some messages' panels, to render them (`hydrate`): one query by `ticket_panels`'s PK and
 * `withAvailability`. A page without panels doesn't get here.
 */
export async function ticketPanelsOf(
  messageIds: readonly bigint[],
): Promise<Map<bigint, TicketPanel>> {
  if (messageIds.length === 0) return new Map();
  const rows = await db
    .select()
    .from(schema.ticketPanels)
    .where(inArray(schema.ticketPanels.messageId, [...messageIds]))
    .limit(messageIds.length);
  const withReasons = await withAvailability(rows);
  return new Map(
    withReasons.map(({ row: panelRow, reasons: panelReasons }) => [
      panelRow.messageId,
      toTicketPanel(panelRow, panelReasons),
    ]),
  );
}

/**
 * Each ticket's team roles (`ticketSupportRoles`): those of the type in its panel, read by
 * `ticket_panels`'s PK; for those that no longer have a panel (or type), the roles with a
 * channel overwrite that see it, by `channel_overwrites`'s PK, without `@everyone`
 * (`roles_guild_id_idx`). Two or three queries for all of them, be it one or a page.
 */
export async function teamsOf(
  tickets: readonly Pick<
    TicketRow,
    'id' | 'guildId' | 'channelId' | 'panelMessageId' | 'optionId'
  >[],
): Promise<Map<bigint, string[]>> {
  if (tickets.length === 0) return new Map();
  const panels = [
    ...new Set(tickets.flatMap((t) => (t.panelMessageId === null ? [] : [t.panelMessageId]))),
  ];
  const panelRows =
    panels.length === 0
      ? []
      : await db
          .select({
            messageId: schema.ticketPanels.messageId,
            guildId: schema.ticketPanels.guildId,
            options: schema.ticketPanels.options,
          })
          .from(schema.ticketPanels)
          .where(inArray(schema.ticketPanels.messageId, panels))
          .limit(panels.length);
  const panelOf = new Map(panelRows.map((p) => [p.messageId, p]));
  const typeOf = (ticket: (typeof tickets)[number]): TicketType | undefined => {
    const panel = ticket.panelMessageId === null ? undefined : panelOf.get(ticket.panelMessageId);
    if (panel?.guildId !== ticket.guildId) return undefined;
    return typesOf(panel).find((type) => type.id === ticket.optionId);
  };

  const withoutType = tickets.filter((ticket) => typeOf(ticket) === undefined);
  const overwritesByChannel = new Map<bigint, { targetId: string; allow: bigint }[]>();
  const everyoneByServer = new Map<bigint, string>();
  if (withoutType.length > 0) {
    const channels = withoutType.map((ticket) => ticket.channelId);
    const servers = [...new Set(withoutType.map((ticket) => ticket.guildId))];
    const [overwrites, everyones] = await Promise.all([
      db
        .select({
          channelId: schema.channelOverwrites.channelId,
          targetId: schema.channelOverwrites.targetId,
          allow: schema.channelOverwrites.allow,
        })
        .from(schema.channelOverwrites)
        .where(
          and(
            inArray(schema.channelOverwrites.channelId, channels),
            eq(schema.channelOverwrites.targetType, 'role'),
          ),
        )
        // A channel has no more role overwrites than roles (100 per server).
        .limit(channels.length * 100),
      db
        .select({ id: schema.roles.id, guildId: schema.roles.guildId })
        .from(schema.roles)
        .where(and(inArray(schema.roles.guildId, servers), eq(schema.roles.isEveryone, true)))
        .limit(servers.length),
    ]);
    for (const row of overwrites) {
      const list = overwritesByChannel.get(row.channelId) ?? [];
      list.push({ targetId: row.targetId.toString(), allow: row.allow });
      overwritesByChannel.set(row.channelId, list);
    }
    for (const row of everyones) everyoneByServer.set(row.guildId, row.id.toString());
  }

  return new Map(
    tickets.map((ticket) => [
      ticket.id,
      ticketSupportRoles({
        type: typeOf(ticket),
        roleOverwrites: overwritesByChannel.get(ticket.channelId) ?? [],
        everyoneRoleId: everyoneByServer.get(ticket.guildId) ?? '',
      }),
    ]),
  );
}

/** The ticket as it goes in its welcome message. */
export function toMessageTicket(row: TicketRow, team: readonly string[]): MessageTicket {
  return {
    number: row.number,
    label: row.label,
    status: row.status,
    openedBy: row.openedBy?.toString() ?? null,
    claimedBy: row.claimedBy?.toString() ?? null,
    answers: row.answers,
    supportRoleIds: [...team],
  };
}

/**
 * The tickets of some welcome messages (`hydrate`): the message carries its ticket's id, so
 * it's one query by `tickets`'s PK, and `teamsOf`.
 */
export async function ticketsOf(
  messageIds: readonly bigint[],
): Promise<Map<bigint, MessageTicket>> {
  if (messageIds.length === 0) return new Map();
  const rows = await db
    .select()
    .from(schema.tickets)
    .where(inArray(schema.tickets.id, [...messageIds]))
    .limit(messageIds.length);
  const teams = await teamsOf(rows);
  return new Map(rows.map((row) => [row.id, toMessageTicket(row, teams.get(row.id) ?? [])]));
}
