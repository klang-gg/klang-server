/**
 * Ticket panels (docs/02, tickets, docs/04): publishing, editing and deleting them from
 * Server Settings. Copied from the role panels: the panel is a `ticket_panel` message in its
 * channel, written by whoever publishes it, and its data goes in `ticket_panels`.
 *
 * What's checked here is what the route can't know by itself: that the channel is a text
 * one, of that server, and that the publisher can write in it; that each type's category and
 * support roles belong to that server (and not `@everyone`); and the plan's panel cap,
 * counted with the server's row locked.
 */
import { and, desc, eq, inArray, schema, sql } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  ErrorCode,
  MAX_TICKET_PANELS,
  Permission,
  generate,
  type StoredTicketPanel,
  type TicketType,
} from '@klang/shared';

import { db } from '../db.js';
import { ApiError } from '../errors.js';
import { publishToGuild } from '../gateway.js';
import { entitlementsInGuild } from '../limits.js';
import { deleteMessage, messageForEvent } from '../messages.js';
import { requireChannelAccess, requireChannelPermission } from '../permissions.js';
import { emojisToStore } from '../role-panels/panels.js';
import { audit } from '../servers.js';

import {
  withAvailability,
  typesOf,
  type TicketPanelRow,
  type TicketUnavailableReasons,
} from './read.js';

/** What comes from the route, already validated (`createTicketPanelSchema`, with its defaults). */
export interface TicketPanelInput {
  readonly title: string;
  readonly description: string;
  readonly options: readonly {
    readonly id: string;
    readonly label: string;
    readonly emoji?: string | null | undefined;
    readonly categoryId?: string | null | undefined;
    readonly supportRoleIds: readonly string[];
    readonly questions: readonly {
      readonly id: string;
      readonly label: string;
      readonly placeholder: string;
      readonly style: 'short' | 'long';
      readonly required: boolean;
    }[];
    readonly maxOpenPerUser: number;
  }[];
}

/** The panel for Settings › Tickets: whole, with its support roles and its categories. */
function toStored(row: TicketPanelRow, reasons: TicketUnavailableReasons): StoredTicketPanel {
  return {
    messageId: row.messageId.toString(),
    channelId: row.channelId.toString(),
    managedBy: row.managedBy?.toString() ?? null,
    title: row.title,
    description: row.description,
    options: typesOf(row).map((type) => ({
      ...type,
      available: reasons.get(type.id) === null,
      reason: reasons.get(type.id) ?? null,
    })),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * A server's panels, from newest to oldest. The `LIMIT` is the highest cap (Tier 2's): one
 * that dropped a tier keeps the ones it had.
 */
export async function listTicketPanels(guildId: bigint): Promise<StoredTicketPanel[]> {
  const rows = await db
    .select()
    .from(schema.ticketPanels)
    .where(eq(schema.ticketPanels.guildId, guildId))
    .orderBy(desc(schema.ticketPanels.messageId))
    .limit(MAX_TICKET_PANELS);
  return (await withAvailability(rows)).map(({ row: panelRow, reasons: panelReasons }) =>
    toStored(panelRow, panelReasons),
  );
}

/** That server's panel, or 404. Index: `ticket_panels`'s PK. */
async function requirePanel(guildId: bigint, messageId: bigint): Promise<TicketPanelRow> {
  const [row] = await db
    .select()
    .from(schema.ticketPanels)
    .where(
      and(eq(schema.ticketPanels.messageId, messageId), eq(schema.ticketPanels.guildId, guildId)),
    )
    .limit(1);
  if (!row) throw new ApiError(ErrorCode.UNKNOWN_TICKET_PANEL, 404);
  return row;
}

/** One, as in the list, with what was just written. */
async function stored(guildId: bigint, messageId: bigint): Promise<StoredTicketPanel> {
  const [withReasons] = await withAvailability([await requirePanel(guildId, messageId)]);
  if (!withReasons) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
  return toStored(withReasons.row, withReasons.reasons);
}

/**
 * The panel's channel: a text one, of that server, and where the publisher can write
 * (publishing a panel is writing in the channel). If they don't see it, "unknown channel".
 */
async function requireChannel(guildId: bigint, channelId: bigint, actorId: bigint): Promise<void> {
  const access = await requireChannelPermission(channelId, actorId, Permission.SEND_MESSAGES);
  if (access.guildId !== guildId) throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
  if (access.channel.type !== 'text') {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      channelId: 'A ticket panel goes in a text channel.',
    });
  }
}

/**
 * That the types' categories and support roles belong to that server: each category, one
 * of its categories (`5002`); each role, one of its own that isn't `@everyone` (`5004` with
 * which one). Two queries, by `channels`'s and `roles`'s PKs.
 */
async function requireCategoriesAndRoles(
  guildId: bigint,
  types: TicketPanelInput['options'],
): Promise<void> {
  const categories = [
    ...new Set(types.flatMap((type) => (type.categoryId == null ? [] : [type.categoryId]))),
  ];
  const roles = [...new Set(types.flatMap((type) => type.supportRoleIds))];
  const [channels, roleRows] = await Promise.all([
    categories.length === 0
      ? []
      : db
          .select({ id: schema.channels.id })
          .from(schema.channels)
          .where(
            and(
              inArray(
                schema.channels.id,
                categories.map((id) => BigInt(id)),
              ),
              eq(schema.channels.guildId, guildId),
              eq(schema.channels.type, 'category'),
            ),
          )
          .limit(categories.length),
    roles.length === 0
      ? []
      : db
          .select({ id: schema.roles.id })
          .from(schema.roles)
          .where(
            and(
              inArray(
                schema.roles.id,
                roles.map((id) => BigInt(id)),
              ),
              eq(schema.roles.guildId, guildId),
              eq(schema.roles.isEveryone, false),
            ),
          )
          .limit(roles.length),
  ]);
  const existing = new Set(channels.map((c) => c.id.toString()));
  const missing = categories.find((id) => !existing.has(id));
  if (missing !== undefined) {
    throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404, { categoryId: missing });
  }
  const existingRoles = new Set(roleRows.map((r) => r.id.toString()));
  const missingRole = roles.find((id) => !existingRoles.has(id));
  if (missingRole !== undefined) {
    throw new ApiError(ErrorCode.UNKNOWN_ROLE, 404, { roleId: missingRole });
  }
}

/** The types as they're stored: with their emoji resolved (a server one, only if it can be used). */
async function typesToStore(
  actorId: bigint,
  types: TicketPanelInput['options'],
): Promise<TicketType[]> {
  const emojis = await emojisToStore(
    actorId,
    types.map((type) => type.emoji),
  );
  return types.map((type, index) => ({
    id: type.id,
    label: type.label,
    emoji: emojis[index] ?? null,
    categoryId: type.categoryId ?? null,
    supportRoleIds: [...type.supportRoleIds],
    questions: type.questions.map((question) => ({ ...question })),
    maxOpenPerUser: type.maxOpenPerUser,
  }));
}

/** What's recorded in the audit log: just enough to know what was published. */
function summary(row: Pick<TicketPanelRow, 'title' | 'channelId'>, types: readonly TicketType[]) {
  return {
    title: row.title,
    channelId: row.channelId.toString(),
    options: types.map((type) => ({
      id: type.id,
      label: type.label,
      categoryId: type.categoryId,
      supportRoleIds: type.supportRoleIds,
    })),
  };
}

/**
 * Publishes a panel: its `ticket_panel` message and its row, together or nothing, with its
 * plan's cap (`maxTicketPanels`) counted with the server's row locked (`6001`). Postgres
 * first, then the `MESSAGE_CREATE`.
 */
export async function publishTicketPanel(input: {
  readonly guildId: bigint;
  readonly channelId: bigint;
  readonly actorId: bigint;
  readonly panel: TicketPanelInput;
}): Promise<StoredTicketPanel> {
  const { guildId, channelId, actorId, panel } = input;
  await requireChannel(guildId, channelId, actorId);
  await requireCategoriesAndRoles(guildId, panel.options);
  const [types, { maxTicketPanels }] = await Promise.all([
    typesToStore(actorId, panel.options),
    entitlementsInGuild(guildId, null),
  ]);

  const messageId = generate();
  await db.transaction(async (tx) => {
    await tx
      .select({ id: schema.guilds.id })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, guildId))
      .limit(1)
      .for('update');
    const [count] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.ticketPanels)
      .where(eq(schema.ticketPanels.guildId, guildId));
    if ((count?.n ?? 0) >= maxTicketPanels) {
      throw new ApiError(ErrorCode.PLAN_LIMIT_REACHED, 403, {
        ticketPanels: `This server’s plan allows ${String(maxTicketPanels)} ticket panels.`,
        max: maxTicketPanels,
      });
    }

    await tx.insert(schema.messages).values({
      id: messageId,
      channelId,
      guildId,
      authorId: actorId,
      type: 'ticket_panel',
      content: '',
    });
    await tx.insert(schema.ticketPanels).values({
      messageId,
      guildId,
      channelId,
      managedBy: actorId,
      title: panel.title,
      description: panel.description,
      options: types,
    });
  });

  await publishToGuild(
    guildId,
    GatewayEvent.MESSAGE_CREATE,
    await panelMessage(messageId, actorId),
  );
  await audit({
    guildId,
    actorId,
    action: 'ticket_panel_create',
    targetId: messageId,
    // Stored keys (`audit_log.changes`): see the notes.
    changes: { panel: { before: null, after: summary({ title: panel.title, channelId }, types) } },
  });
  return stored(guildId, messageId);
}

/** The panel's message, with all its data, for its event. */
async function panelMessage(messageId: bigint, viewerId: bigint) {
  const [row] = await db
    .select()
    .from(schema.messages)
    .where(eq(schema.messages.id, messageId))
    .limit(1);
  if (!row) throw new ApiError(ErrorCode.UNKNOWN_MESSAGE, 404);
  return messageForEvent(row, viewerId);
}

/**
 * Edits a published panel: its row (whoever edits becomes its manager) and the message's
 * edited mark, and it's distributed with a `MESSAGE_UPDATE`. The channel doesn't change. The
 * types' ids are kept (the client sends them): an open ticket still knows which one it is.
 */
export async function updateTicketPanel(input: {
  readonly guildId: bigint;
  readonly messageId: bigint;
  readonly actorId: bigint;
  readonly panel: TicketPanelInput;
}): Promise<StoredTicketPanel> {
  const { guildId, messageId, actorId, panel } = input;
  const before = await requirePanel(guildId, messageId);
  await requireChannel(guildId, before.channelId, actorId);
  await requireCategoriesAndRoles(guildId, panel.options);
  const types = await typesToStore(actorId, panel.options);

  await db.transaction(async (tx) => {
    await tx
      .update(schema.ticketPanels)
      .set({
        title: panel.title,
        description: panel.description,
        options: types,
        managedBy: actorId,
        updatedAt: new Date(),
      })
      .where(eq(schema.ticketPanels.messageId, messageId));
    await tx
      .update(schema.messages)
      .set({ editedAt: new Date() })
      .where(
        and(eq(schema.messages.id, messageId), eq(schema.messages.channelId, before.channelId)),
      );
  });

  await publishToGuild(
    guildId,
    GatewayEvent.MESSAGE_UPDATE,
    await panelMessage(messageId, actorId),
  );
  await audit({
    guildId,
    actorId,
    action: 'ticket_panel_update',
    targetId: messageId,
    changes: {
      panel: {
        before: summary(before, typesOf(before)),
        after: summary({ title: panel.title, channelId: before.channelId }, types),
      },
    },
  });
  return stored(guildId, messageId);
}

/**
 * Deletes a panel: its message like any deletion (the panel's row goes in the same
 * transaction, `deleteMessage`), and it's distributed with a `MESSAGE_DELETE`. The tickets it
 * opened remain: their team becomes the one in their channel's overwrites (docs/02).
 */
export async function deleteTicketPanel(input: {
  readonly guildId: bigint;
  readonly messageId: bigint;
  readonly actorId: bigint;
}): Promise<void> {
  const { guildId, messageId, actorId } = input;
  const row = await requirePanel(guildId, messageId);
  // They have to see the channel; being able to write isn't needed to remove what was published.
  await requireChannelAccess(row.channelId, actorId);

  await deleteMessage(messageId, row.channelId, actorId, true);
  await publishToGuild(guildId, GatewayEvent.MESSAGE_DELETE, {
    id: messageId.toString(),
    channelId: row.channelId.toString(),
    guildId: guildId.toString(),
  });
  await audit({
    guildId,
    actorId,
    action: 'ticket_panel_delete',
    targetId: messageId,
    changes: { panel: { before: summary(row, typesOf(row)), after: null } },
  });
}
