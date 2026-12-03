/**
 * A server's invites, with an explicit actor (docs/12, 12.2; docs/02, domain services):
 * creating, listing, looking one up and revoking. Taken out of the `/api/v1` handlers
 * (routes/servers.ts) without changing what they do, so `/api/v1` and `/api/v10` (0.0.26, U19)
 * run the same checks and write the same rows.
 *
 * The rules are a person's (docs/04): creating needs `CREATE_INVITE` in the channel (never a
 * thread, and only in a server: in a group everyone has it, and an invite would let anyone in
 * past its cap), with the server's bucket; listing the server's needs `MANAGE_GUILD`; revoking,
 * `MANAGE_GUILD` or being who created it. New in 0.0.26, for bots: a channel's own list, with
 * `MANAGE_CHANNELS` in that channel (as Discord asks), and the reason in the audit rows.
 *
 * Invites have no gateway events in Klang (`INVITE_CREATE` and `INVITE_DELETE` are docs/12, D.8):
 * the list is read when it's needed.
 */
import { eq, schema } from '@klang/db';
import {
  ErrorCode,
  Permission,
  has,
  type CreateInviteInput,
  type Invite,
  type InvitePreview,
} from '@klang/shared';

import { db } from '../db.js';
import { ApiError } from '../errors.js';
import {
  notAThread,
  requireChannelPermission,
  requireGuildMembership,
  requireGuildPermission,
} from '../permissions.js';
import { BUCKETS } from '../rate-limit.js';
import { audit, createInvite, inviteByCode, invitesOf, previewInvite } from '../servers.js';

import type { Actor, ServiceContext } from './actor.js';
import { withReason, type AuditReason } from './audit-reason.js';
import { requireServer } from './moderation.js';

type InviteRow = typeof schema.invites.$inferSelect;

/**
 * Which invite an audit row is about (0.0.26): its code, channel and limits. Before, the row
 * didn't say; bots read it as Discord's `INVITE_CREATE` and `INVITE_DELETE`, which need the code.
 */
function inviteChange(invite: InviteRow) {
  return {
    code: invite.code,
    channelId: invite.channelId.toString(),
    maxUses: invite.maxUses,
    maxAgeSeconds: invite.maxAgeSeconds,
  };
}

/**
 * Creates an invite to a channel: `CREATE_INVITE` there, only in a server and with the server's
 * bucket. Seven days by default (`maxAgeSeconds`); a bot's route sends Discord's default.
 */
export async function createInviteAs(
  actor: Actor,
  channelId: bigint,
  input: CreateInviteInput,
  ctx: ServiceContext,
  options: AuditReason = {},
): Promise<InviteRow> {
  // An invite points at a channel of the list, never at a thread.
  const access = notAThread(
    await requireChannelPermission(channelId, actor.userId, Permission.CREATE_INVITE),
  );
  // Invites belong to servers (docs/00). In a group everyone has CREATE_INVITE (it's "adding
  // a friend"), and with a code anyone joined it without being anyone's friend and over the
  // cap of ten.
  await requireServer(access.guildId);
  await ctx.rateLimit(BUCKETS.createInvite, access.guildId.toString());

  const invite = await createInvite(access.guildId, channelId, actor.userId, input);
  await audit({
    guildId: access.guildId,
    actorId: actor.userId,
    action: 'invite_create',
    ...withReason({ invite: { before: null, after: inviteChange(invite) } }, options.reason),
  });
  return invite;
}

/** The server's live invites, newest first: `MANAGE_GUILD`. */
export async function listGuildInvitesAs(actor: Actor, guildId: bigint): Promise<Invite[]> {
  await requireGuildPermission(guildId, actor.userId, Permission.MANAGE_GUILD);
  return invitesOf(guildId);
}

/**
 * A channel's live invites, newest first: `MANAGE_CHANNELS` in that channel (a bot's route,
 * 0.0.26; the app lists the server's). From the server's list, which already has its `LIMIT`.
 */
export async function listChannelInvitesAs(
  actor: Actor,
  channelId: bigint,
): Promise<{ guildId: bigint; invites: Invite[] }> {
  const access = notAThread(
    await requireChannelPermission(channelId, actor.userId, Permission.MANAGE_CHANNELS),
  );
  await requireServer(access.guildId);
  const id = channelId.toString();
  const invites = (await invitesOf(access.guildId)).filter((invite) => invite.channelId === id);
  return { guildId: access.guildId, invites };
}

/**
 * Where a code leads, without joining: anyone with the code, with its own bucket (so it can't be
 * used to try codes). A dead invite, or one to a suspended server, is `UNKNOWN_INVITE`.
 */
export async function previewInviteAs(
  actor: Actor,
  code: string,
  ctx: ServiceContext,
): Promise<InvitePreview> {
  await ctx.rateLimit(BUCKETS.invitePreview, actor.userId.toString());
  return previewInvite(code);
}

/** Revokes an invite: whoever manages the server, or whoever created it. Returns it, as it was. */
export async function deleteInviteAs(
  actor: Actor,
  code: string,
  options: AuditReason = {},
): Promise<InviteRow> {
  const invite = await inviteByCode(code);
  if (!invite) throw new ApiError(ErrorCode.UNKNOWN_INVITE, 404);

  // The permissions come already resolved: the owner and the administrator have them all.
  const access = await requireGuildMembership(invite.guildId, actor.userId);
  const isTheirs = invite.inviterId === actor.userId;
  if (!isTheirs && !has(access.permissions, Permission.MANAGE_GUILD)) {
    throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);
  }

  await db.delete(schema.invites).where(eq(schema.invites.code, code));
  await audit({
    guildId: invite.guildId,
    actorId: actor.userId,
    action: 'invite_delete',
    ...withReason({ invite: { before: inviteChange(invite), after: null } }, options.reason),
  });
  return invite;
}
