/**
 * A server's channels and their overwrites, with an explicit actor (docs/12, 12.2; docs/02,
 * domain services): creating, changing, reordering and deleting channels, and setting or
 * removing an overwrite. Taken out of the `/api/v1` handlers (routes/servers.ts and
 * routes/channels.ts) without changing what they do, so `/api/v1` and `/api/v10` (0.0.26, U19)
 * run the same checks, write the same rows and emit the same events.
 *
 * What changes a server's structure doesn't travel as its own event: `invalidatePermissions`
 * makes every gateway rebuild the view of whoever it has connected (routes/servers.ts), and the
 * bot gateway turns the difference into Discord's `CHANNEL_*` events (snapshots.ts).
 *
 * A bot goes through the same checks as a person (docs/04): `MANAGE_CHANNELS` for the channel,
 * `MANAGE_ROLES` for its overwrites and for moving it to another category, nobody grants what
 * they don't have, and an overwrite only for a role below them or someone below them. What's
 * only a bot's is written here and not in a route:
 *
 * - the **compatible bits** of an overwrite (`compat_allow`, `compat_deny`): Discord's bits
 *   without a pair, kept as they came and granting nothing (docs/12, 9.3). From the app they go
 *   back to `NULL`, as always;
 * - the **reason** (`X-Audit-Log-Reason`) in the audit rows, as `changes.reason`;
 * - creating a channel **with its overwrites** in one go (Discord's `permission_overwrites`),
 *   checked before anything is written and written in the same transaction, so a private
 *   channel is never public for a moment.
 */
import { and, eq, inArray, schema, sql } from '@klang/db';
import {
  ErrorCode,
  MAX_OVERWRITES_PER_CHANNEL,
  Permission,
  canManageRole,
  has,
  isAbove,
  type CreateChannelInput,
  type UpdateChannelInput,
} from '@klang/shared';

import { db } from '../db.js';
import { invalidateDiscovery } from '../discovery.js';
import { ApiError } from '../errors.js';
import { invalidatePermissions } from '../gateway.js';
import {
  assertPermission,
  missingPermissionError,
  notAThread,
  requireChannelAccess,
  requireChannelPermission,
  requireGuildMembership,
  requireGuildPermission,
  type ChannelAccess,
} from '../permissions.js';
import { BUCKETS } from '../rate-limit.js';
import {
  assertCanMoveChannels,
  assertNoEscalation,
  audit,
  createChannel,
  deleteChannel,
  reorderChannels,
  roleOf,
  updateServerChannel,
} from '../servers.js';
import { deleteThread } from '../threads.js';

import { accessAs, type Actor, type ServiceContext } from './actor.js';
import { withReason, type AuditReason } from './audit-reason.js';
import { requireServer } from './moderation.js';

type ChannelRow = typeof schema.channels.$inferSelect;
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** An overwrite as it's written: Klang's bits and, from a bot, Discord's without a pair. */
export interface OverwriteInput {
  readonly targetId: bigint;
  readonly targetType: 'role' | 'member';
  readonly allow: bigint;
  readonly deny: bigint;
  /** `compat_allow` / `compat_deny`: a bot's (docs/12, 9.3). Absent or `null`: `NULL`. */
  readonly compatAllow?: bigint | null | undefined;
  readonly compatDeny?: bigint | null | undefined;
}

/** What a bot can set on a channel as it creates it, besides what the app sends. */
export type ChannelSettings = Pick<UpdateChannelInput, 'rateLimitPerUser' | 'nsfw' | 'userLimit'>;

// --- Who an overwrite can be for ---

function contextOf(access: {
  ownerId: string | null;
  everyoneRole: { id: string; permissions: bigint; position: number };
}) {
  return { type: 'server' as const, ownerId: access.ownerId, everyoneRole: access.everyoneRole };
}

/**
 * Who can have an overwrite set (or removed) in a channel.
 *
 * It has to belong to this server: one of its roles or someone inside. And below whoever
 * sets it, as when giving roles or kicking (docs/04): without this, a moderator with
 * `MANAGE_ROLES` could take speech away in a channel from a role above theirs, or from
 * whoever appointed them. On oneself it's fine (`assertNoEscalation` already prevents giving
 * oneself more), and @everyone belongs to everyone who manages roles.
 */
export async function checkOverwriteTarget(
  guildId: bigint,
  actorId: bigint,
  targetId: bigint,
  targetType: 'role' | 'member',
): Promise<void> {
  const actor = await requireGuildMembership(guildId, actorId);
  const context = contextOf(actor);

  if (targetType === 'role') {
    const role = await roleOf(guildId, targetId);
    if (role.isEveryone) return;
    const allowed = canManageRole(actor.member, context, {
      id: role.id.toString(),
      permissions: role.permissions,
      position: role.position,
    });
    if (!allowed) throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);
    return;
  }

  if (targetId === actorId) return;
  const target = await requireGuildMembership(guildId, targetId).catch(() => {
    throw new ApiError(ErrorCode.UNKNOWN_USER, 404);
  });
  if (!isAbove(actor.member, target.member, context)) {
    throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);
  }
}

/**
 * That an overwrite can be written where the actor has `permissions`: nothing it grants or
 * denies **anew** is beyond them (an overwrite that hands out what one doesn't have would make
 * the hierarchy useless), and its target is below them.
 *
 * Only what changes against the overwrite already there counts (`existing`, 0.0.26): a bit that
 * stays allowed or denied as it was grants nothing new. Without this, whoever denied `@everyone`
 * a permission in a channel lost it there too (they're in `@everyone`) and could no longer touch
 * that overwrite: changing one bit of it asked again for the one it already denied. Found with
 * discord.js, whose `permissionOverwrites.edit` sends the whole overwrite each time.
 */
async function checkOverwrite(
  guildId: bigint,
  permissions: bigint,
  actorId: bigint,
  overwrite: OverwriteInput,
  existing: { readonly allow: bigint; readonly deny: bigint } | null,
): Promise<void> {
  const added =
    (overwrite.allow & ~(existing?.allow ?? 0n)) | (overwrite.deny & ~(existing?.deny ?? 0n));
  assertNoEscalation(permissions, added);
  await checkOverwriteTarget(guildId, actorId, overwrite.targetId, overwrite.targetType);
}

function overwriteRow(channelId: bigint, overwrite: OverwriteInput) {
  return {
    channelId,
    targetId: overwrite.targetId,
    targetType: overwrite.targetType,
    allow: overwrite.allow,
    deny: overwrite.deny,
    compatAllow: overwrite.compatAllow ?? null,
    compatDeny: overwrite.compatDeny ?? null,
  };
}

/** Inserts or replaces one overwrite (the compat columns as given: `NULL` from the app). */
async function upsertOverwrite(
  executor: Transaction | typeof db,
  channelId: bigint,
  overwrite: OverwriteInput,
): Promise<void> {
  const row = overwriteRow(channelId, overwrite);
  await executor
    .insert(schema.channelOverwrites)
    .values(row)
    .onConflictDoUpdate({
      target: [schema.channelOverwrites.channelId, schema.channelOverwrites.targetId],
      set: {
        allow: row.allow,
        deny: row.deny,
        targetType: row.targetType,
        compatAllow: row.compatAllow,
        compatDeny: row.compatDeny,
      },
    });
}

/** An overwrite's audit change, as the app has always written it. */
function overwriteChange(overwrite: OverwriteInput) {
  return {
    overwrite: {
      before: null,
      after: {
        targetId: overwrite.targetId.toString(),
        allow: overwrite.allow.toString(),
        deny: overwrite.deny.toString(),
      },
    },
  };
}

/**
 * A removed overwrite's audit change (0.0.26): whose it was, so the audit log can say it (bots
 * read it as Discord's `CHANNEL_OVERWRITE_DELETE`). Before, the row didn't say.
 */
function removalChange(targetId: bigint) {
  return { overwrite: { before: { targetId: targetId.toString() }, after: null } };
}

// --- One overwrite ---

/**
 * Sets an overwrite on a channel or a category (never a thread: it has none of its own):
 * `MANAGE_ROLES` there, nothing beyond the actor's permissions, a target below them, and at
 * most `MAX_OVERWRITES_PER_CHANNEL` (changing one that's there, always).
 */
export async function setOverwriteAs(
  actor: Actor,
  channelId: bigint,
  overwrite: OverwriteInput,
  options: AuditReason = {},
): Promise<void> {
  // A thread has no overwrites of its own: it takes its channel's (docs/04, threads).
  const access = notAThread(
    await requireChannelPermission(channelId, actor.userId, Permission.MANAGE_ROLES),
  );
  const [existing] = await db
    .select({ allow: schema.channelOverwrites.allow, deny: schema.channelOverwrites.deny })
    .from(schema.channelOverwrites)
    .where(
      and(
        eq(schema.channelOverwrites.channelId, channelId),
        eq(schema.channelOverwrites.targetId, overwrite.targetId),
      ),
    )
    .limit(1);
  await checkOverwrite(
    access.guildId,
    access.permissions,
    actor.userId,
    overwrite,
    existing ?? null,
  );

  // A new one, only below the cap: whoever reads a channel's overwrites takes them all, and
  // past a thousand they used to be cut in no order (docs/09, the 0.0.22 review). Changing
  // one that's there, always.
  const [stored] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(schema.channelOverwrites)
    .where(eq(schema.channelOverwrites.channelId, channelId));
  if (stored && existing === undefined && stored.total >= MAX_OVERWRITES_PER_CHANNEL) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      targetId: `A channel can have ${String(MAX_OVERWRITES_PER_CHANNEL)} overwrites at most.`,
    });
  }

  await upsertOverwrite(db, channelId, overwrite);
  await audit({
    guildId: access.guildId,
    actorId: actor.userId,
    action: 'overwrite_update',
    targetId: channelId,
    ...withReason(overwriteChange(overwrite), options.reason),
  });
  await invalidatePermissions(access.guildId);
}

/**
 * Removes an overwrite: the same as setting one (removing one that denies someone something is
 * granting it). Returns whether there was one; with none, nothing is written.
 */
export async function deleteOverwriteAs(
  actor: Actor,
  channelId: bigint,
  targetId: bigint,
  options: AuditReason = {},
): Promise<boolean> {
  const access = notAThread(
    await requireChannelPermission(channelId, actor.userId, Permission.MANAGE_ROLES),
  );

  const [existing] = await db
    .select({ targetType: schema.channelOverwrites.targetType })
    .from(schema.channelOverwrites)
    .where(
      and(
        eq(schema.channelOverwrites.channelId, channelId),
        eq(schema.channelOverwrites.targetId, targetId),
      ),
    )
    .limit(1);
  if (!existing) return false;
  await checkOverwriteTarget(access.guildId, actor.userId, targetId, existing.targetType);

  await db
    .delete(schema.channelOverwrites)
    .where(
      and(
        eq(schema.channelOverwrites.channelId, channelId),
        eq(schema.channelOverwrites.targetId, targetId),
      ),
    );
  await audit({
    guildId: access.guildId,
    actorId: actor.userId,
    action: 'overwrite_update',
    targetId: channelId,
    ...withReason(removalChange(targetId), options.reason),
  });
  await invalidatePermissions(access.guildId);
  return true;
}

// --- All the overwrites of a channel at once (a bot's `permission_overwrites`) ---

interface ReplacePlan {
  readonly upserts: readonly OverwriteInput[];
  readonly removals: readonly bigint[];
}

/**
 * What replacing a channel's overwrites with `list` changes, checked whole before anything is
 * written: `MANAGE_ROLES` where the actor stands, each new or changed one as when setting it,
 * and each removed one as when removing it. One that stays the same isn't touched.
 */
async function planReplace(
  access: Pick<ChannelAccess, 'guildId' | 'permissions' | 'member'>,
  channelId: bigint | null,
  actorId: bigint,
  list: readonly OverwriteInput[],
): Promise<ReplacePlan> {
  if (!has(access.permissions, Permission.MANAGE_ROLES))
    throw missingPermissionError(access.member);
  const targets = new Set(list.map((overwrite) => overwrite.targetId));
  if (targets.size !== list.length) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      permissionOverwrites: 'One overwrite per role or member.',
    });
  }
  if (list.length > MAX_OVERWRITES_PER_CHANNEL) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      permissionOverwrites: `A channel can have ${String(MAX_OVERWRITES_PER_CHANNEL)} overwrites at most.`,
    });
  }
  const current =
    channelId === null
      ? []
      : await db
          .select()
          .from(schema.channelOverwrites)
          .where(eq(schema.channelOverwrites.channelId, channelId))
          .limit(MAX_OVERWRITES_PER_CHANNEL);
  const byTarget = new Map(current.map((row) => [row.targetId, row]));

  const upserts = list.filter((overwrite) => {
    const row = byTarget.get(overwrite.targetId);
    if (row === undefined) return true;
    return (
      row.targetType !== overwrite.targetType ||
      row.allow !== overwrite.allow ||
      row.deny !== overwrite.deny ||
      row.compatAllow !== (overwrite.compatAllow ?? null) ||
      row.compatDeny !== (overwrite.compatDeny ?? null)
    );
  });
  const removals = current.filter((row) => !targets.has(row.targetId));
  for (const overwrite of upserts) {
    const row = byTarget.get(overwrite.targetId);
    await checkOverwrite(access.guildId, access.permissions, actorId, overwrite, row ?? null);
  }
  for (const row of removals) {
    await checkOverwriteTarget(access.guildId, actorId, row.targetId, row.targetType);
  }
  return { upserts, removals: removals.map((row) => row.targetId) };
}

/** Writes a plan in the transaction given; its audit rows go after (`auditReplace`). */
async function writeReplace(tx: Transaction, channelId: bigint, plan: ReplacePlan): Promise<void> {
  if (plan.removals.length > 0) {
    await tx
      .delete(schema.channelOverwrites)
      .where(
        and(
          eq(schema.channelOverwrites.channelId, channelId),
          inArray(schema.channelOverwrites.targetId, [...plan.removals]),
        ),
      );
  }
  for (const overwrite of plan.upserts) await upsertOverwrite(tx, channelId, overwrite);
}

/** One `overwrite_update` row per overwrite set or removed, as the single routes write them. */
async function auditReplace(
  guildId: bigint,
  actorId: bigint,
  channelId: bigint,
  plan: ReplacePlan,
  reason: string | null | undefined,
): Promise<void> {
  for (const overwrite of plan.upserts) {
    await audit({
      guildId,
      actorId,
      action: 'overwrite_update',
      targetId: channelId,
      ...withReason(overwriteChange(overwrite), reason),
    });
  }
  for (const removed of plan.removals) {
    await audit({
      guildId,
      actorId,
      action: 'overwrite_update',
      targetId: channelId,
      ...withReason(removalChange(removed), reason),
    });
  }
}

/**
 * Replaces all of a channel's (or a category's) own overwrites with `list`, as Discord's
 * `permission_overwrites` does: checked whole first, then written in one transaction.
 */
export async function replaceOverwritesAs(
  actor: Actor,
  channelId: bigint,
  list: readonly OverwriteInput[],
  options: AuditReason = {},
): Promise<void> {
  const access = notAThread(await requireChannelAccess(channelId, actor.userId));
  const plan = await planReplace(access, channelId, actor.userId, list);
  if (plan.upserts.length === 0 && plan.removals.length === 0) return;
  await db.transaction((tx) => writeReplace(tx, channelId, plan));
  await auditReplace(access.guildId, actor.userId, channelId, plan, options.reason);
  await invalidatePermissions(access.guildId);
}

// --- Channels ---

async function channelRow(channelId: bigint): Promise<ChannelRow> {
  const [row] = await db
    .select()
    .from(schema.channels)
    .where(eq(schema.channels.id, channelId))
    .limit(1);
  if (!row) throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
  return row;
}

function hasSettings(settings: ChannelSettings | undefined): settings is ChannelSettings {
  return (
    settings !== undefined &&
    (settings.rateLimitPerUser !== undefined ||
      settings.nsfw !== undefined ||
      settings.userLimit !== undefined)
  );
}

/**
 * Creates a server channel: `MANAGE_CHANNELS` in the server, the server's bucket (it's the
 * server that fills up with channels) and the plan's cap. With `overwrites` (a bot's), also
 * `MANAGE_ROLES` where the channel is born (its category, or the server) and each one checked
 * as when setting it, all before the channel exists; they're written with it.
 */
export async function createChannelAs(
  actor: Actor,
  guildId: bigint,
  input: CreateChannelInput,
  ctx: ServiceContext,
  options: AuditReason & {
    readonly settings?: ChannelSettings;
    readonly overwrites?: readonly OverwriteInput[];
    readonly position?: number | undefined;
  } = {},
): Promise<ChannelRow> {
  const access = await requireGuildPermission(guildId, actor.userId, Permission.MANAGE_CHANNELS);
  await requireServer(guildId);

  const overwrites = options.overwrites ?? [];
  let plan: ReplacePlan | null = null;
  if (overwrites.length > 0) {
    // Where it's born: in its category it inherits that layer (docs/04), so that's where the
    // actor's permissions count.
    const where =
      input.parentId == null
        ? { guildId, permissions: access.permissions, member: access.member }
        : await requireChannelAccess(BigInt(input.parentId), actor.userId);
    plan = await planReplace(
      { guildId, permissions: where.permissions, member: where.member },
      null,
      actor.userId,
      overwrites,
    );
  }

  await ctx.rateLimit(BUCKETS.createChannel, guildId.toString());
  const channel = await db.transaction(async (tx) => {
    const created = await createChannel(guildId, input, tx);
    if (plan !== null) await writeReplace(tx, created.id, plan);
    return created;
  });
  if (hasSettings(options.settings)) await updateServerChannel(channel, options.settings);
  // Where a bot asked for it, instead of last (the same as reordering it right after).
  if (options.position !== undefined) {
    await reorderChannels(guildId, [{ id: channel.id.toString(), position: options.position }]);
  }

  await audit({
    guildId,
    actorId: actor.userId,
    action: 'channel_create',
    targetId: channel.id,
    ...withReason(undefined, options.reason),
  });
  if (plan !== null) await auditReplace(guildId, actor.userId, channel.id, plan, options.reason);
  await invalidatePermissions(guildId);
  if (options.settings?.nsfw === true) await invalidateDiscovery();

  return hasSettings(options.settings) || options.position !== undefined
    ? channelRow(channel.id)
    : channel;
}

/**
 * Changes a server channel (not a thread: threads.ts): its name, topic, category, slowmode,
 * age restriction and user limit, with `MANAGE_CHANNELS` there; moving it to another category
 * also asks `MANAGE_ROLES` in the channel and in the category (docs/04). A bot can also set its
 * `position` and replace its overwrites (`MANAGE_ROLES`, checked before anything changes).
 * Returns the channel as it ended up.
 */
export async function updateChannelAs(
  actor: Actor,
  channelId: bigint,
  changes: UpdateChannelInput,
  options: AuditReason & {
    readonly position?: number;
    readonly overwrites?: readonly OverwriteInput[];
  } = {},
): Promise<ChannelRow> {
  const access = await requireChannelPermission(
    channelId,
    actor.userId,
    Permission.MANAGE_CHANNELS,
  );
  // A thread is changed by its own rules (threads.ts); a DM or a group isn't a server's channel.
  if (access.guildType !== 'server' || access.channel.type === 'thread') {
    throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
  }
  // Changing category changes the inherited permissions (docs/04).
  await assertCanMoveChannels(access.guildId, actor.userId, [
    { id: channelId.toString(), parentId: changes.parentId },
  ]);
  const plan =
    options.overwrites === undefined
      ? null
      : await planReplace(access, channelId, actor.userId, options.overwrites);

  const fields = Object.values(changes).some((value) => value !== undefined);
  if (fields) await updateServerChannel(access.channel, changes);
  if (options.position !== undefined) {
    await reorderChannels(access.guildId, [
      { id: channelId.toString(), position: options.position },
    ]);
  }
  if (plan !== null && (plan.upserts.length > 0 || plan.removals.length > 0)) {
    await db.transaction((tx) => writeReplace(tx, channelId, plan));
  }

  const after = {
    ...changes,
    ...(options.position === undefined ? {} : { position: options.position }),
  };
  if (fields || options.position !== undefined || plan === null) {
    await audit({
      guildId: access.guildId,
      actorId: actor.userId,
      action: 'channel_update',
      targetId: channelId,
      // Stored keys (`audit_log.changes`): see routes/servers.ts.
      ...withReason({ fields: { before: null, after } }, options.reason),
    });
  }
  if (plan !== null) {
    await auditReplace(access.guildId, actor.userId, channelId, plan, options.reason);
  }
  await invalidatePermissions(access.guildId);
  // An adults-only channel takes the server out of Discovery (docs/02); removing it brings it back.
  if (changes.nsfw !== undefined) await invalidateDiscovery();

  return channelRow(channelId);
}

/**
 * Deletes a server channel with `MANAGE_CHANNELS` (a category leaves its channels with what they
 * inherited, servers.ts), or a thread with `MANAGE_THREADS` and the threads' bucket (docs/02,
 * threads). Returns the channel as it was. A DM or a group isn't deleted here (the app closes or
 * leaves them by its own path).
 */
export async function deleteChannelAs(
  actor: Actor,
  channelId: bigint,
  ctx: ServiceContext,
  options: AuditReason = {},
): Promise<ChannelRow> {
  const conversationAccess = accessAs(actor, await requireChannelAccess(channelId, actor.userId));
  if (conversationAccess.guildType !== 'server') {
    throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 404);
  }

  if (conversationAccess.channel.type === 'thread') {
    await ctx.rateLimit(BUCKETS.threadManage, actor.userId.toString());
    await deleteThread(conversationAccess, actor.userId, options);
    return conversationAccess.channel;
  }

  const access = assertPermission(conversationAccess, Permission.MANAGE_CHANNELS);
  await deleteChannel(access.channel);
  await audit({
    guildId: access.guildId,
    actorId: actor.userId,
    action: 'channel_delete',
    targetId: channelId,
    ...withReason(undefined, options.reason),
  });
  await invalidatePermissions(access.guildId);
  return access.channel;
}

/**
 * Reorders channels and moves them between categories, the whole list at once:
 * `MANAGE_CHANNELS`, and `MANAGE_ROLES` for those that change category (docs/04).
 */
export async function reorderChannelsAs(
  actor: Actor,
  guildId: bigint,
  items: readonly { id: string; position: number; parentId?: string | null | undefined }[],
  options: AuditReason = {},
): Promise<void> {
  await requireGuildPermission(guildId, actor.userId, Permission.MANAGE_CHANNELS);
  await assertCanMoveChannels(guildId, actor.userId, items);
  await reorderChannels(guildId, items);
  await audit({
    guildId,
    actorId: actor.userId,
    action: 'channel_update',
    ...withReason(undefined, options.reason),
  });
  await invalidatePermissions(guildId);
}
