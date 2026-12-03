/**
 * Ticket routes (docs/02, tickets, docs/04, docs/09).
 *
 * The panels are managed in Server Settings with `MANAGE_GUILD` (and that the guild is a
 * server); the rest (channel, categories, roles, plan cap) is decided by tickets/panels.ts.
 * Opening a ticket requires seeing the panel's channel (a timed-out member can open one too:
 * it's how they appeal, docs/04, timeouts); each ticket's actions (claiming, transferring,
 * closing, reopening, deleting, adding and removing) are decided by tickets/tickets.ts with
 * the rules in `@klang/shared`, in the ticket's channel.
 */
import {
  Permission,
  openTicketSchema,
  createTicketPanelSchema,
  updateTicketPanelSchema,
  transferTicketSchema,
  snowflakeSchema,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { assertServerGuild } from '../emojis.js';
import {
  assertVerification,
  requireConversationAccess,
  requireGuildPermission,
} from '../permissions.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { requireSession } from '../session.js';
import {
  deleteTicketPanel,
  updateTicketPanel,
  listTicketPanels,
  publishTicketPanel,
} from '../tickets/panels.js';
import {
  openTicket,
  addToTicket,
  deleteTicket,
  closeTicket,
  transferTicket,
  removeFromTicket,
  reopenTicket,
  claimTicket,
} from '../tickets/tickets.js';

const guildParams = z.object({ guildId: snowflakeSchema });
const panelParams = guildParams.extend({ messageId: snowflakeSchema });
const openParams = z.object({ channelId: snowflakeSchema, messageId: snowflakeSchema });
const channelParams = z.object({ channelId: snowflakeSchema });
const userParams = channelParams.extend({ userId: snowflakeSchema });

/** Managing the panels: `MANAGE_GUILD` and that it's a server. */
async function requireManage(guildId: bigint, userId: bigint): Promise<void> {
  await requireGuildPermission(guildId, userId, Permission.MANAGE_GUILD);
  await assertServerGuild(guildId);
}

export function registerTicketRoutes(app: FastifyInstance): void {
  /** The server's panels, for Settings › Tickets (10 at most, Tier 2's cap). */
  app.get('/api/v1/guilds/:guildId/ticket-panels', async (request) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    await requireManage(BigInt(guildId), session.userId);
    return listTicketPanels(BigInt(guildId));
  });

  app.post('/api/v1/guilds/:guildId/ticket-panels', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    const { channelId, ...panel } = createTicketPanelSchema.parse(request.body);
    await requireManage(BigInt(guildId), session.userId);
    await enforce(BUCKETS.ticketPanels, guildId, reply);

    const published = await publishTicketPanel({
      guildId: BigInt(guildId),
      channelId: BigInt(channelId),
      actorId: session.userId,
      panel,
    });
    return reply.status(201).send(published);
  });

  app.patch('/api/v1/guilds/:guildId/ticket-panels/:messageId', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId, messageId } = panelParams.parse(request.params);
    const panel = updateTicketPanelSchema.parse(request.body);
    await requireManage(BigInt(guildId), session.userId);
    await enforce(BUCKETS.ticketPanels, guildId, reply);

    return updateTicketPanel({
      guildId: BigInt(guildId),
      messageId: BigInt(messageId),
      actorId: session.userId,
      panel,
    });
  });

  app.delete('/api/v1/guilds/:guildId/ticket-panels/:messageId', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId, messageId } = panelParams.parse(request.params);
    await requireManage(BigInt(guildId), session.userId);
    await enforce(BUCKETS.ticketPanels, guildId, reply);

    await deleteTicketPanel({
      guildId: BigInt(guildId),
      messageId: BigInt(messageId),
      actorId: session.userId,
    });
    return reply.status(204).send();
  });

  /**
   * Opening a ticket from a panel: answers with the new channel and its number, to take the
   * opener there without waiting for the rebuilt view.
   */
  app.post('/api/v1/channels/:channelId/ticket-panels/:messageId/open', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId, messageId } = openParams.parse(request.params);
    const { optionId, answers } = openTicketSchema.parse(request.body);

    // Whoever doesn't see the channel doesn't even know it exists: "unknown channel". A
    // timed-out member does open (19 October 2026, docs/04, timeouts): in their ticket they
    // can write to appeal.
    const access = await requireConversationAccess(BigInt(channelId), session.userId);
    // Opening a ticket is writing (the answers go to the new channel): it requires the
    // server's verification level, like a message (docs/04, verification level).
    assertVerification(access);
    await enforce(BUCKETS.tickets, session.userId.toString(), reply);

    const opened = await openTicket({
      access,
      messageId: BigInt(messageId),
      userId: session.userId,
      optionId,
      answers,
      log: request.log,
    });
    return reply.status(201).send(opened);
  });

  // --- In the ticket's channel ---

  for (const [route, action] of [
    ['claim', claimTicket],
    ['close', closeTicket],
    ['reopen', reopenTicket],
  ] as const) {
    app.post(`/api/v1/channels/:channelId/ticket/${route}`, async (request, reply) => {
      const session = await requireSession(request);
      const { channelId } = channelParams.parse(request.params);
      await enforce(BUCKETS.ticketActions, session.userId.toString(), reply);
      await action(BigInt(channelId), session.userId);
      return reply.status(204).send();
    });
  }

  /** Handing the ticket over to another team member: they start handling it. */
  app.post('/api/v1/channels/:channelId/ticket/transfer', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId } = channelParams.parse(request.params);
    const { userId } = transferTicketSchema.parse(request.body);
    await enforce(BUCKETS.ticketActions, session.userId.toString(), reply);
    await transferTicket({
      channelId: BigInt(channelId),
      userId: session.userId,
      targetId: BigInt(userId),
      log: request.log,
    });
    return reply.status(204).send();
  });

  app.delete('/api/v1/channels/:channelId/ticket', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId } = channelParams.parse(request.params);
    await enforce(BUCKETS.ticketActions, session.userId.toString(), reply);
    await deleteTicket(BigInt(channelId), session.userId);
    return reply.status(204).send();
  });

  app.put('/api/v1/channels/:channelId/ticket/members/:userId', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId, userId } = userParams.parse(request.params);
    await enforce(BUCKETS.ticketActions, session.userId.toString(), reply);
    await addToTicket(BigInt(channelId), session.userId, BigInt(userId));
    return reply.status(204).send();
  });

  app.delete('/api/v1/channels/:channelId/ticket/members/:userId', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId, userId } = userParams.parse(request.params);
    await enforce(BUCKETS.ticketActions, session.userId.toString(), reply);
    await removeFromTicket(BigInt(channelId), session.userId, BigInt(userId));
    return reply.status(204).send();
  });
}
