/**
 * A server's roles, with an explicit actor (docs/12, 12.2; docs/02, domain services): creating,
 * changing, reordering and deleting them. Taken out of the `/api/v1` handlers (routes/servers.ts)
 * without changing what they do, so `/api/v1` and `/api/v10` (0.0.26, U19) run the same checks,
 * write the same rows and emit the same events (the rebuilt views, which the bot gateway turns
 * into `GUILD_ROLE_*`).
 *
 * The rules are a person's (docs/04): `MANAGE_ROLES`, only roles strictly below one's highest
 * (`canManageRole`), nobody places a role at their height or above (`reorderRoles`), nobody grants
 * what they don't have (`assertNoEscalation`), `@everyone` keeps its name and colour and isn't
 * deleted, and a bot's managed role isn't deleted while the bot is in. What's only a bot's:
 *
 * - **Discord's bits without a pair** (`compat_permissions`, docs/12, 9.3): kept as they came,
 *   granting nothing. From the app they go back to `NULL`, as always;
 * - **a managed role is untouchable for a bot**: no bot changes or deletes one (its own or
 *   another's), as Discord keeps them to their integration. A person can still change its
 *   permissions with the usual rules (docs/04, bots);
 * - the **reason** (`X-Audit-Log-Reason`) in the audit rows.
 */
import { eq, schema } from '@klang/db';
import { ErrorCode, Permission, canManageRole, type CreateRoleInput } from '@klang/shared';

import { managedRoleInUse } from '../applications.js';
import { db } from '../db.js';
import { ApiError } from '../errors.js';
import { invalidatePermissions } from '../gateway.js';
import { requireGuildPermission, type GuildAccess } from '../permissions.js';
import { assertNoEscalation, audit, createRole, reorderRoles, roleOf } from '../servers.js';

import type { Actor } from './actor.js';
import { withReason, type AuditReason } from './audit-reason.js';

type RoleRow = typeof schema.roles.$inferSelect;

/** What a role is written with: the app's fields and, from a bot, Discord's bits without a pair. */
export interface RoleInput {
  readonly name?: string | undefined;
  readonly color?: number | undefined;
  readonly permissions?: bigint | undefined;
  readonly hoist?: boolean | undefined;
  readonly mentionable?: boolean | undefined;
  /** `roles.compat_permissions` (a bot's). Only read when `permissions` is given. */
  readonly compatPermissions?: bigint | null | undefined;
}

function contextOf(access: Pick<GuildAccess, 'ownerId' | 'everyoneRole'>) {
  return { type: 'server' as const, ownerId: access.ownerId, everyoneRole: access.everyoneRole };
}

/** That the actor is above the role in the hierarchy (and, for a bot, it isn't a managed one). */
function assertCanManage(actor: Actor, access: GuildAccess, role: RoleRow): void {
  if (actor.kind === 'bot' && role.applicationId !== null) {
    throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403, {
      role: 'A bot’s managed role is only changed by the people who manage the server.',
    });
  }
  if (
    !canManageRole(access.member, contextOf(access), {
      id: role.id.toString(),
      permissions: role.permissions,
      position: role.position,
    })
  ) {
    throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);
  }
}

/**
 * Creates a role, born at the bottom (servers.ts): `MANAGE_ROLES` and only the permissions the
 * actor has.
 */
export async function createRoleAs(
  actor: Actor,
  guildId: bigint,
  input: RoleInput & Pick<CreateRoleInput, 'name'>,
  options: AuditReason = {},
): Promise<RoleRow> {
  const access = await requireGuildPermission(guildId, actor.userId, Permission.MANAGE_ROLES);
  assertNoEscalation(access.permissions, input.permissions ?? 0n);

  const role = await createRole(guildId, input, {
    compatPermissions: input.permissions === undefined ? null : (input.compatPermissions ?? null),
  });
  await audit({
    guildId,
    actorId: actor.userId,
    action: 'role_create',
    targetId: role.id,
    ...withReason(undefined, options.reason),
  });
  await invalidatePermissions(guildId);
  return role;
}

/**
 * Changes a role's name, colour, permissions, separation and whether it can be mentioned:
 * `MANAGE_ROLES`, above it, and only the permissions the actor has. Of `@everyone` only the
 * permissions and the rest but its name and colour. Returns the role as it ended up.
 */
export async function updateRoleAs(
  actor: Actor,
  guildId: bigint,
  roleId: bigint,
  changes: RoleInput,
  options: AuditReason = {},
): Promise<RoleRow> {
  const access = await requireGuildPermission(guildId, actor.userId, Permission.MANAGE_ROLES);
  const role = await roleOf(guildId, roleId);
  assertCanManage(actor, access, role);

  // Of @everyone only the permissions are touched: its name and color belong to nobody.
  if (role.isEveryone && (changes.name !== undefined || changes.color !== undefined)) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      role: 'Only the permissions of the @everyone role can be changed.',
    });
  }
  if (changes.permissions !== undefined)
    assertNoEscalation(access.permissions, changes.permissions);

  const set = {
    ...(changes.name === undefined ? {} : { name: changes.name }),
    ...(changes.color === undefined ? {} : { color: changes.color }),
    // From the app, what's seen wins: the Discord bits a bot wrote go back to NULL (docs/04).
    ...(changes.permissions === undefined
      ? {}
      : { permissions: changes.permissions, compatPermissions: changes.compatPermissions ?? null }),
    ...(changes.hoist === undefined ? {} : { hoist: changes.hoist }),
    ...(changes.mentionable === undefined ? {} : { mentionable: changes.mentionable }),
  };
  if (Object.keys(set).length > 0) {
    await db.update(schema.roles).set(set).where(eq(schema.roles.id, roleId));
  }

  await audit({
    guildId,
    actorId: actor.userId,
    action: 'role_update',
    targetId: roleId,
    ...withReason(
      {
        fields: {
          before: null,
          after: {
            ...(changes.name === undefined ? {} : { name: changes.name }),
            ...(changes.color === undefined ? {} : { color: changes.color }),
            ...(changes.permissions === undefined
              ? {}
              : { permissions: changes.permissions.toString() }),
            ...(changes.hoist === undefined ? {} : { hoist: changes.hoist }),
            ...(changes.mentionable === undefined ? {} : { mentionable: changes.mentionable }),
          },
        },
      },
      options.reason,
    ),
  });
  await invalidatePermissions(guildId);
  return roleOf(guildId, roleId);
}

/**
 * Deletes a role: `MANAGE_ROLES` and above it; never `@everyone` (the server would be left
 * without base permissions) nor a bot's managed role while the bot is in (removing the bot does
 * it).
 */
export async function deleteRoleAs(
  actor: Actor,
  guildId: bigint,
  roleId: bigint,
  options: AuditReason = {},
): Promise<void> {
  const access = await requireGuildPermission(guildId, actor.userId, Permission.MANAGE_ROLES);
  const role = await roleOf(guildId, roleId);

  // @everyone isn't deleted: without it there are no base permissions and the server is
  // left useless for everyone.
  if (role.isEveryone) {
    throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403, {
      role: 'The @everyone role can’t be deleted.',
    });
  }
  assertCanManage(actor, access, role);

  // A bot's managed role isn't deleted while the bot is in (docs/04): removing the bot does it.
  if (role.applicationId !== null && (await managedRoleInUse(role.id))) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      role: 'A bot’s role goes away when the bot is removed.',
    });
  }

  await db.delete(schema.roles).where(eq(schema.roles.id, roleId));
  await audit({
    guildId,
    actorId: actor.userId,
    action: 'role_delete',
    targetId: roleId,
    ...withReason(undefined, options.reason),
  });
  await invalidatePermissions(guildId);
}

/**
 * Reorders roles, the hierarchy at once: `MANAGE_ROLES`, only roles below one's highest, and
 * none placed at one's height or above (the owner can).
 */
export async function reorderRolesAs(
  actor: Actor,
  guildId: bigint,
  items: readonly { id: string; position: number }[],
  options: AuditReason = {},
): Promise<void> {
  const access = await requireGuildPermission(guildId, actor.userId, Permission.MANAGE_ROLES);
  await reorderRoles(guildId, { member: access.member, guild: contextOf(access) }, items);
  await audit({
    guildId,
    actorId: actor.userId,
    action: 'role_update',
    ...withReason(undefined, options.reason),
  });
  await invalidatePermissions(guildId);
}
