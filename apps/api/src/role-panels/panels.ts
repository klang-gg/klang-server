/**
 * Role panels (docs/02, role panels, docs/04): publishing, editing and deleting them
 * from Server Settings, and clicking their buttons.
 *
 * **This grants roles**, so every decision goes through the pure rules in `@klang/shared`
 * (paneles-de-roles.ts, with its tests) and is made again **on every click**, against
 * what's in Postgres at that moment (availability.ts): that the button is still in the
 * panel, that the role exists, that it doesn't grant anything dangerous (neither in the
 * server nor in a channel), and that the panel's manager is still in the server with
 * `MANAGE_ROLES` and above it. If something fails, the button does nothing and says why
 * (`4041`).
 *
 * The role change goes the usual way (`asignarRol` in routes/servers.ts): to the audit log
 * as `member_role_update` (with `changes.panel`), that user's permissions are invalidated
 * and their `GUILD_MEMBER_UPDATE` is published.
 */
import { and, desc, eq, inArray, isNotNull, schema, sql } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  ErrorCode,
  MAX_ROLE_PANELS,
  MAX_ROLES_PER_GUILD,
  Permission,
  pressChanges,
  generate,
  parseReactionEmoji,
  unavailableReason,
  canEditRolePanel,
  reactionText,
  type GuildContext,
  type RolePanelMode,
  type RolePanelOption,
  type StoredRolePanel,
} from '@klang/shared';

import { db } from '../db.js';
import { usableEmojis } from '../emojis.js';
import { ApiError } from '../errors.js';
import { invalidatePermissions, publishToGuild } from '../gateway.js';
import { deleteMessage, hydrate } from '../messages.js';
import {
  requireChannelAccess,
  requireChannelPermission,
  type GuildAccess,
} from '../permissions.js';
import { audit, memberOf } from '../servers.js';

import {
  toRolePanel,
  withAvailability,
  guildPanelData,
  optionsOf,
  type RolePanelRow,
  type UnavailableReasons,
} from './availability.js';

/** What comes from the route, already validated (`createRolePanelSchema`, with its defaults). */
export interface RolePanelInput {
  readonly title: string;
  readonly description: string;
  readonly mode: RolePanelMode;
  readonly options: readonly {
    readonly roleId: string;
    readonly label?: string | null | undefined;
    readonly emoji?: string | null | undefined;
  }[];
}

// --- Settings: listing, publishing, editing and deleting ---

/** The panel for Settings › Role panels. */
function toStored(row: RolePanelRow, reasons: UnavailableReasons): StoredRolePanel {
  return {
    ...toRolePanel(row, reasons),
    messageId: row.messageId.toString(),
    channelId: row.channelId.toString(),
    managedBy: row.managedBy?.toString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** A server's panels, from newest to oldest (25 at most). */
export async function listRolePanels(guildId: bigint): Promise<StoredRolePanel[]> {
  const rows = await db
    .select()
    .from(schema.rolePanels)
    .where(eq(schema.rolePanels.guildId, guildId))
    .orderBy(desc(schema.rolePanels.messageId))
    .limit(MAX_ROLE_PANELS);
  return (await withAvailability(rows)).map(({ row: panelRow, reasons: panelReasons }) =>
    toStored(panelRow, panelReasons),
  );
}

/** One, as in the list, with what was just written. */
async function stored(guildId: bigint, messageId: bigint): Promise<StoredRolePanel> {
  const row = await requirePanel(guildId, messageId);
  const [withReasons] = await withAvailability([row]);
  if (!withReasons) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
  return toStored(withReasons.row, withReasons.reasons);
}

/** That server's panel, or 404. Index: `role_panels`'s PK. */
async function requirePanel(guildId: bigint, messageId: bigint): Promise<RolePanelRow> {
  const [row] = await db
    .select()
    .from(schema.rolePanels)
    .where(and(eq(schema.rolePanels.messageId, messageId), eq(schema.rolePanels.guildId, guildId)))
    .limit(1);
  if (!row) throw new ApiError(ErrorCode.UNKNOWN_ROLE_PANEL, 404);
  return row;
}

function contextOf(access: GuildAccess): GuildContext {
  return { type: 'server', ownerId: access.ownerId, everyoneRole: access.everyoneRole };
}

/**
 * That whoever publishes or edits can grant each of those roles: the same criteria as when
 * clicking, with them as the manager. At the first one that can't, `4040` with which one and
 * why (the `reason` key in the details, in Spanish until 0.0.22: docs/17).
 */
async function requireGrantableRoles(
  guildId: bigint,
  access: GuildAccess,
  roleIds: readonly string[],
): Promise<void> {
  const data = await guildPanelData(guildId);
  if (data === null) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
  // A bot's managed role (0.0.25, docs/04) is only its bot's: no panel gives it.
  const ids = roleIds.flatMap((id) => (/^\d{1,19}$/.test(id) ? [BigInt(id)] : []));
  const [managed] =
    ids.length === 0
      ? []
      : await db
          .select({ id: schema.roles.id })
          .from(schema.roles)
          .where(
            and(
              eq(schema.roles.guildId, guildId),
              inArray(schema.roles.id, ids),
              isNotNull(schema.roles.applicationId),
            ),
          )
          .limit(1);
  if (managed) {
    throw new ApiError(ErrorCode.ROLE_NOT_GRANTABLE_BY_PANEL, 403, {
      roleId: managed.id.toString(),
      reason: 'managed',
    });
  }
  for (const roleId of roleIds) {
    const reason = unavailableReason({
      role: data.roles.get(roleId),
      responsible: access.member,
      guild: contextOf(access),
      moderationCeiling: data.ceiling,
    });
    if (reason === 'role_deleted') throw new ApiError(ErrorCode.UNKNOWN_ROLE, 404, { roleId });
    if (reason !== null) {
      throw new ApiError(ErrorCode.ROLE_NOT_GRANTABLE_BY_PANEL, 403, {
        roleId,
        reason,
      });
    }
  }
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
      channelId: 'A role panel goes in a text channel.',
    });
  }
}

/**
 * The options as they're stored: the label, or `null` if there's none (the role's name is
 * read, and changes with it); the emoji, a Unicode one or a server one only if the publisher
 * can use it, as in polls (otherwise, no emoji).
 */
async function optionsToStore(
  actorId: bigint,
  options: RolePanelInput['options'],
): Promise<RolePanelOption[]> {
  const emojis = await emojisToStore(
    actorId,
    options.map((option) => option.emoji),
  );
  return options.map((option, index) => {
    const label = option.label?.trim() ?? '';
    return {
      roleId: option.roleId,
      label: label === '' ? null : label,
      emoji: emojis[index] ?? null,
    };
  });
}

/**
 * Some buttons' emojis as they're stored: a Unicode one as is, and a server one only if the
 * publisher can use it, as in polls (otherwise, no emoji). The ticket panels use it too.
 */
export async function emojisToStore(
  actorId: bigint,
  emojis: readonly (string | null | undefined)[],
): Promise<(string | null)[]> {
  const parsed = emojis.map((emoji) => (emoji == null ? null : parseReactionEmoji(emoji)));
  const custom = parsed.flatMap((one) => (one?.kind === 'custom' ? [BigInt(one.id)] : []));
  const usable = await usableEmojis(actorId, [...new Set(custom)]);
  return parsed.map((one) => {
    if (one?.kind === 'unicode') return one.emoji;
    if (one?.kind === 'custom') {
      const found = usable.get(one.id);
      return found
        ? reactionText({ id: one.id, name: found.name, animated: found.animated })
        : null;
    }
    return null;
  });
}

/** What's recorded in the audit log: just enough to know what was published. */
function summary(
  row: Pick<RolePanelRow, 'title' | 'mode' | 'channelId'>,
  options: readonly RolePanelOption[],
) {
  return {
    title: row.title,
    mode: row.mode,
    channelId: row.channelId.toString(),
    roleIds: options.map((option) => option.roleId),
  };
}

/** The panel's message, with all its data, for its event. */
async function panelMessage(messageId: bigint, viewerId: bigint) {
  const [row] = await db
    .select()
    .from(schema.messages)
    .where(eq(schema.messages.id, messageId))
    .limit(1);
  if (!row) throw new ApiError(ErrorCode.UNKNOWN_MESSAGE, 404);
  const [message] = await hydrate([row], viewerId);
  if (!message) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
  return message;
}

/**
 * Publishes a panel: its `role_panel` message (written by the publisher) and its row,
 * together or nothing, with the cap of 25 counted with the server's row locked (like the
 * emojis). Postgres first, then the `MESSAGE_CREATE`.
 */
export async function publishRolePanel(input: {
  readonly guildId: bigint;
  readonly channelId: bigint;
  readonly access: GuildAccess;
  readonly actorId: bigint;
  readonly panel: RolePanelInput;
}): Promise<StoredRolePanel> {
  const { guildId, channelId, access, actorId, panel } = input;
  await requireChannel(guildId, channelId, actorId);
  await requireGrantableRoles(
    guildId,
    access,
    panel.options.map((option) => option.roleId),
  );
  const options = await optionsToStore(actorId, panel.options);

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
      .from(schema.rolePanels)
      .where(eq(schema.rolePanels.guildId, guildId));
    if ((count?.n ?? 0) >= MAX_ROLE_PANELS) {
      throw new ApiError(ErrorCode.ROLE_PANEL_LIMIT_REACHED, 400, { max: MAX_ROLE_PANELS });
    }

    await tx.insert(schema.messages).values({
      id: messageId,
      channelId,
      guildId,
      authorId: actorId,
      type: 'role_panel',
      content: '',
    });
    await tx.insert(schema.rolePanels).values({
      messageId,
      guildId,
      channelId,
      managedBy: actorId,
      title: panel.title,
      description: panel.description,
      mode: panel.mode,
      options,
    });
  });

  await publishToGuild(
    guildId,
    GatewayEvent.MESSAGE_CREATE,
    await panelMessage(messageId, actorId),
  );
  const created = await stored(guildId, messageId);
  await audit({
    guildId,
    actorId,
    action: 'role_panel_create',
    targetId: messageId,
    // Stored keys (`audit_log.changes`): see the notes.
    changes: { panel: { before: null, after: summary({ ...created, channelId }, options) } },
  });
  return created;
}

/**
 * That whoever edits or deletes can touch that panel: `MANAGE_ROLES` (already checked in the
 * route) and above all the roles it has now (the ones that still exist).
 */
async function requireCanTouch(
  guildId: bigint,
  access: GuildAccess,
  row: RolePanelRow,
): Promise<void> {
  const roleIds = optionsOf(row).map((option) => option.roleId);
  const data = await guildPanelData(guildId);
  const roles = roleIds.flatMap((id) => {
    const role = data?.roles.get(id);
    return role ? [role] : [];
  });
  if (!canEditRolePanel({ actor: access.member, guild: contextOf(access), roles })) {
    throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);
  }
}

/**
 * Edits a published panel: its row (whoever edits becomes its manager) and the message's
 * edited mark, and it's distributed with a `MESSAGE_UPDATE`. The channel doesn't change.
 */
export async function updateRolePanel(input: {
  readonly guildId: bigint;
  readonly messageId: bigint;
  readonly access: GuildAccess;
  readonly actorId: bigint;
  readonly panel: RolePanelInput;
}): Promise<StoredRolePanel> {
  const { guildId, messageId, access, actorId, panel } = input;
  const before = await requirePanel(guildId, messageId);
  await requireCanTouch(guildId, access, before);
  await requireChannel(guildId, before.channelId, actorId);
  await requireGrantableRoles(
    guildId,
    access,
    panel.options.map((option) => option.roleId),
  );
  const options = await optionsToStore(actorId, panel.options);

  await db.transaction(async (tx) => {
    await tx
      .update(schema.rolePanels)
      .set({
        title: panel.title,
        description: panel.description,
        mode: panel.mode,
        options,
        managedBy: actorId,
        updatedAt: new Date(),
      })
      .where(eq(schema.rolePanels.messageId, messageId));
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
    action: 'role_panel_update',
    targetId: messageId,
    changes: {
      panel: {
        before: summary(before, optionsOf(before)),
        after: summary({ ...before, title: panel.title, mode: panel.mode }, options),
      },
    },
  });
  return stored(guildId, messageId);
}

/**
 * Deletes a panel: its message like any deletion (the tombstone stays, and the panel's row
 * goes in the same transaction, `deleteMessage`), and it's distributed with a
 * `MESSAGE_DELETE`.
 */
export async function deleteRolePanel(input: {
  readonly guildId: bigint;
  readonly messageId: bigint;
  readonly access: GuildAccess;
  readonly actorId: bigint;
}): Promise<void> {
  const { guildId, messageId, access, actorId } = input;
  const row = await requirePanel(guildId, messageId);
  await requireCanTouch(guildId, access, row);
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
    action: 'role_panel_delete',
    targetId: messageId,
    changes: { panel: { before: summary(row, optionsOf(row)), after: null } },
  });
}

// --- Clicking ---

/**
 * Clicking a button: giving yourself or removing its role (and, in "single", removing the
 * panel's others). The caller has already checked that they see the channel, that they're
 * not timed out and the rate limit.
 *
 * Everything is decided here again, against what there is now (see the header). The change
 * goes in a transaction with the member's row locked (`SELECT … FOR UPDATE`): two clicks at
 * once on a "single" panel are ordered, and the second sees the roles the first left.
 * Whatever changes at the same time in the role or the manager (between checking and
 * writing, a few milliseconds) is equivalent to having clicked just before: it never grants
 * something that couldn't be granted at that instant.
 */
export async function clickRolePanel(input: {
  readonly guildId: bigint;
  readonly channelId: bigint;
  readonly messageId: bigint;
  readonly userId: bigint;
  readonly roleId: string;
}): Promise<{ readonly roleIds: string[] }> {
  const { guildId, channelId, messageId, userId, roleId } = input;
  const [row] = await db
    .select()
    .from(schema.rolePanels)
    .where(
      and(eq(schema.rolePanels.messageId, messageId), eq(schema.rolePanels.channelId, channelId)),
    )
    .limit(1);
  if (row?.guildId !== guildId) throw new ApiError(ErrorCode.UNKNOWN_ROLE_PANEL, 404);

  const options = optionsOf(row).map((option) => option.roleId);
  if (!options.includes(roleId)) throw new ApiError(ErrorCode.UNKNOWN_ROLE, 404, { roleId });

  const [withReasons] = await withAvailability([row]);
  const reasons = withReasons?.reasons ?? new Map<string, null>();
  // Without data (the server half-way), as if nobody managed the panel.
  const reason = reasons.has(roleId) ? (reasons.get(roleId) ?? null) : 'no_manager';
  if (reason !== null) {
    throw new ApiError(ErrorCode.ROLE_PANEL_OPTION_UNAVAILABLE, 403, {
      roleId,
      reason,
    });
  }
  const available = new Set(options.filter((id) => reasons.get(id) === null));

  const { add, remove, roleIds } = await db.transaction(async (tx) => {
    const [member] = await tx
      .select({ userId: schema.guildMembers.userId })
      .from(schema.guildMembers)
      .where(and(eq(schema.guildMembers.guildId, guildId), eq(schema.guildMembers.userId, userId)))
      .limit(1)
      .for('update');
    if (!member) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);

    const current = await tx
      .select({ roleId: schema.memberRoles.roleId })
      .from(schema.memberRoles)
      .where(and(eq(schema.memberRoles.guildId, guildId), eq(schema.memberRoles.userId, userId)))
      .limit(MAX_ROLES_PER_GUILD);
    const has = new Set(current.map((one) => one.roleId.toString()));
    const changes = pressChanges({
      mode: row.mode,
      options,
      available,
      held: has,
      pressed: roleId,
    });

    if (changes.remove.length > 0) {
      await tx.delete(schema.memberRoles).where(
        and(
          eq(schema.memberRoles.guildId, guildId),
          eq(schema.memberRoles.userId, userId),
          inArray(
            schema.memberRoles.roleId,
            changes.remove.map((id) => BigInt(id)),
          ),
        ),
      );
    }
    if (changes.add.length > 0) {
      await tx
        .insert(schema.memberRoles)
        .values(changes.add.map((id) => ({ guildId, userId, roleId: BigInt(id) })))
        .onConflictDoNothing();
    }

    for (const id of changes.remove) has.delete(id);
    for (const id of changes.add) has.add(id);
    return { add: changes.add, remove: changes.remove, roleIds: [...has] };
  });

  if (add.length === 0 && remove.length === 0) return { roleIds };

  // To the audit log, saying it came from a panel: whoever does it is whoever clicks, on themselves.
  for (const id of [...remove, ...add]) {
    const added = add.includes(id);
    await audit({
      guildId,
      actorId: userId,
      action: 'member_role_update',
      targetId: userId,
      changes: {
        role: { before: added ? null : id, after: added ? id : null },
        panel: { before: null, after: messageId.toString() },
      },
    });
  }

  // As when giving a role by hand: only that user's permissions change (their view is
  // rebuilt) and the rest learn it through the `GUILD_MEMBER_UPDATE`, which paints their color.
  await invalidatePermissions(guildId, userId);
  const updated = await memberOf(guildId, userId);
  if (updated) await publishToGuild(guildId, GatewayEvent.GUILD_MEMBER_UPDATE, updated);
  return { roleIds: updated?.roleIds ?? roleIds };
}
