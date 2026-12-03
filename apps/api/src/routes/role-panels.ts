/**
 * Role panel routes (docs/02, role panels, docs/04, docs/09).
 *
 * Publishing, editing, deleting and listing require `MANAGE_ROLES` and that the guild is a
 * server; the rest (which roles, in which channel, who manages it) is decided by
 * role-panels/panels.ts. Clicking a button only requires seeing the channel (and not
 * being timed out): the one granting the role is the panel, and that's checked in full
 * again on every click.
 */
import {
  Permission,
  createRolePanelSchema,
  updateRolePanelSchema,
  isTimedOut,
  pressRolePanelSchema,
  snowflakeSchema,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { assertServerGuild } from '../emojis.js';
import {
  assertVerification,
  requireConversationAccess,
  requireGuildPermission,
  missingPermissionError,
  type GuildAccess,
} from '../permissions.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import {
  deleteRolePanel,
  updateRolePanel,
  listRolePanels,
  publishRolePanel,
  clickRolePanel,
} from '../role-panels/panels.js';
import { requireSession } from '../session.js';

const guildParams = z.object({ guildId: snowflakeSchema });
const panelParams = guildParams.extend({ messageId: snowflakeSchema });
const pressParams = z.object({ channelId: snowflakeSchema, messageId: snowflakeSchema });

/** Managing the panels: `MANAGE_ROLES` and that it's a server (a group has no roles). */
async function requireManage(guildId: bigint, userId: bigint): Promise<GuildAccess> {
  const access = await requireGuildPermission(guildId, userId, Permission.MANAGE_ROLES);
  await assertServerGuild(guildId);
  return access;
}

export function registerRolePanelRoutes(app: FastifyInstance): void {
  /** The server's panels, for Settings › Role panels (25 at most). */
  app.get('/api/v1/guilds/:guildId/role-panels', async (request) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    await requireManage(BigInt(guildId), session.userId);
    return listRolePanels(BigInt(guildId));
  });

  app.post('/api/v1/guilds/:guildId/role-panels', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId } = guildParams.parse(request.params);
    const { channelId, ...panel } = createRolePanelSchema.parse(request.body);
    const access = await requireManage(BigInt(guildId), session.userId);
    await enforce(BUCKETS.rolePanels, guildId, reply);

    const published = await publishRolePanel({
      guildId: BigInt(guildId),
      channelId: BigInt(channelId),
      access,
      actorId: session.userId,
      panel,
    });
    return reply.status(201).send(published);
  });

  app.patch('/api/v1/guilds/:guildId/role-panels/:messageId', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId, messageId } = panelParams.parse(request.params);
    const panel = updateRolePanelSchema.parse(request.body);
    const access = await requireManage(BigInt(guildId), session.userId);
    await enforce(BUCKETS.rolePanels, guildId, reply);

    return updateRolePanel({
      guildId: BigInt(guildId),
      messageId: BigInt(messageId),
      access,
      actorId: session.userId,
      panel,
    });
  });

  app.delete('/api/v1/guilds/:guildId/role-panels/:messageId', async (request, reply) => {
    const session = await requireSession(request);
    const { guildId, messageId } = panelParams.parse(request.params);
    const access = await requireManage(BigInt(guildId), session.userId);
    await enforce(BUCKETS.rolePanels, guildId, reply);

    await deleteRolePanel({
      guildId: BigInt(guildId),
      messageId: BigInt(messageId),
      access,
      actorId: session.userId,
    });
    return reply.status(204).send();
  });

  /**
   * Clicking a button: giving yourself or removing its role. Answers with your roles in the
   * server after the change, to render it without waiting for the gateway.
   */
  app.post('/api/v1/channels/:channelId/role-panels/:messageId/press', async (request, reply) => {
    const session = await requireSession(request);
    const { channelId, messageId } = pressParams.parse(request.params);
    const { roleId } = pressRolePanelSchema.parse(request.body);

    // Whoever doesn't see the channel doesn't even know it exists: "unknown channel".
    const access = await requireConversationAccess(BigInt(channelId), session.userId);
    // A timed-out member only sees and reads (docs/04, timeouts): changing one's roles is doing something.
    if (isTimedOut(access.member)) throw missingPermissionError(access.member);
    // And the verification level (docs/04): a role skips the level, so giving oneself one
    // can't be the way to skip it.
    assertVerification(access);
    await enforce(BUCKETS.rolePanelClick, session.userId.toString(), reply);

    return clickRolePanel({
      guildId: access.guildId,
      channelId: BigInt(channelId),
      messageId: BigInt(messageId),
      userId: session.userId,
      roleId,
    });
  });
}
