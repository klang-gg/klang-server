/**
 * Which buttons of a role panel can give their role **now** (docs/04, role panels),
 * against what's in Postgres: the message read (`hydrate`, which renders disabled what
 * can't), the Settings list, publishing and each click use it.
 *
 * Separate from the rest (paneles.ts) so `messages.ts` can use it without importing what in
 * turn imports from it.
 */
import {
  and,
  eq,
  inArray,
  resolvePermissions,
  schema,
  sql,
  type ResolvedPermissions,
  ne,
} from '@klang/db';
import {
  MAX_ROLES_PER_GUILD,
  unavailableReason,
  rolePanelOptionsSchema,
  moderationCeiling,
  type GuildContext,
  type MemberContext,
  type UnavailableOptionReason,
  type RolePanelOption,
  type RolePanel,
  type PanelRole,
} from '@klang/shared';

import { db } from '../db.js';

export type RolePanelRow = typeof schema.rolePanels.$inferSelect;

/** Why each role can't be given (by id), or `null` if it can. */
export type UnavailableReasons = ReadonlyMap<string, UnavailableOptionReason | null>;

/** The stored options, validated again when read: what doesn't comply isn't handed out. */
export function optionsOf(row: RolePanelRow): RolePanelOption[] {
  const parsed = rolePanelOptionsSchema.safeParse(row.options);
  return parsed.success ? parsed.data : [];
}

/** What's looked at of a server to decide: its roles, its context and its ceiling. */
export interface GuildPanelData {
  readonly guild: GuildContext;
  readonly roles: ReadonlyMap<string, PanelRole>;
  /** `moderationCeiling`: the height of the lowest role that moderates (docs/04). */
  readonly ceiling: number;
}

/**
 * All of a server's roles, with the `allow` of their channel overwrites combined, and the
 * server's context (owner and `@everyone`). All and not just the panel's: a panel role has
 * to stay below **any** role that moderates, and that's known by looking at the others.
 * Three queries at once: the roles one by `roles_guild_id_idx` (100 at most,
 * `MAX_ROLES_PER_GUILD`); the overwrites one, by the server's channels
 * (`channels_guild_id_idx`) and the PK `(channel_id, target_id)`, only of roles that exist;
 * the server's, by its PK.
 */
export async function guildPanelData(guildId: bigint): Promise<GuildPanelData | null> {
  const r = schema.roles;
  const co = schema.channelOverwrites;
  const [roleRows, overwrites, [server]] = await Promise.all([
    db
      .select({
        id: r.id,
        permissions: r.permissions,
        position: r.position,
        isEveryone: r.isEveryone,
      })
      .from(r)
      .where(eq(r.guildId, guildId))
      .limit(MAX_ROLES_PER_GUILD),
    db
      .select({
        targetId: co.targetId,
        // Drizzle doesn't have the aggregate bitwise OR (hand-written SQL); it goes over the
        // rows the `where` already filters, at most one per channel and role.
        allow: sql<bigint>`bit_or(${co.allow})`.mapWith((value: string | number | bigint) =>
          BigInt(value),
        ),
      })
      .from(co)
      .innerJoin(schema.channels, eq(schema.channels.id, co.channelId))
      // Only those of roles that still exist (those of a deleted one don't count): that way
      // there are at most as many as roles.
      .innerJoin(r, and(eq(r.id, co.targetId), eq(r.guildId, guildId)))
      .where(
        and(
          eq(schema.channels.guildId, guildId),
          ne(schema.channels.type, 'thread'),
          eq(co.targetType, 'role'),
        ),
      )
      .groupBy(co.targetId)
      .limit(MAX_ROLES_PER_GUILD),
    db
      .select({ type: schema.guilds.type, ownerId: schema.guilds.ownerId })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, guildId))
      .limit(1),
  ]);

  const everyone = roleRows.find((row) => row.isEveryone);
  if (!server || !everyone) return null;
  const allowByRole = new Map(overwrites.map((row) => [row.targetId.toString(), row.allow]));

  const roles = new Map<string, PanelRole>();
  for (const row of roleRows) {
    const id = row.id.toString();
    roles.set(id, {
      id,
      permissions: row.permissions,
      position: row.position,
      isEveryone: row.isEveryone,
      channelAllows: allowByRole.get(id) ?? 0n,
    });
  }
  return {
    ceiling: moderationCeiling([...roles.values()]),
    guild: {
      type: server.type,
      ownerId: server.ownerId?.toString() ?? null,
      everyoneRole: {
        id: everyone.id.toString(),
        permissions: everyone.permissions,
        position: everyone.position,
      },
    },
    roles,
  };
}

/** The panel's manager, with their roles, or `null` if they're no longer in the server. */
async function managerOf(
  guildId: bigint,
  managedBy: bigint | null,
): Promise<ResolvedPermissions | null> {
  if (managedBy === null) return null;
  return resolvePermissions(db, { userId: managedBy, guildId });
}

/** Why each of those roles can't be given, with `manager` managing the panel. */
export function reasonsFor(
  data: GuildPanelData | null,
  manager: MemberContext | null,
  roleIds: readonly string[],
): Map<string, UnavailableOptionReason | null> {
  return new Map(
    roleIds.map((roleId) => [
      roleId,
      data === null
        ? 'no_manager'
        : unavailableReason({
            role: data.roles.get(roleId),
            responsible: manager,
            guild: data.guild,
            moderationCeiling: data.ceiling,
          }),
    ]),
  );
}

/**
 * Each panel with why each of its roles can't be given. Once per distinct server and
 * manager (almost always one): the roles of all of a server's panels are asked for together.
 */
export async function withAvailability(
  rows: readonly RolePanelRow[],
): Promise<{ readonly row: RolePanelRow; readonly reasons: UnavailableReasons }[]> {
  const byServer = new Map<string, Promise<GuildPanelData | null>>();
  const byManager = new Map<string, Promise<ResolvedPermissions | null>>();
  return Promise.all(
    rows.map(async (row) => {
      const key = row.guildId.toString();
      let data = byServer.get(key);
      if (!data) {
        data = guildPanelData(row.guildId);
        byServer.set(key, data);
      }
      const managerKey = `${key}:${row.managedBy?.toString() ?? ''}`;
      let manager = byManager.get(managerKey);
      if (!manager) {
        manager = managerOf(row.guildId, row.managedBy);
        byManager.set(managerKey, manager);
      }
      const [d, resolved] = await Promise.all([data, manager]);
      const roleIds = optionsOf(row).map((option) => option.roleId);
      return { row, reasons: reasonsFor(d, resolved?.member ?? null, roleIds) };
    }),
  );
}

/** The panel as it goes in its message, with each button available or not. */
export function toRolePanel(row: RolePanelRow, reasons: UnavailableReasons): RolePanel {
  return {
    title: row.title,
    description: row.description,
    mode: row.mode,
    options: optionsOf(row).map((option) => ({
      ...option,
      available: reasons.get(option.roleId) === null,
      reason: reasons.get(option.roleId) ?? null,
    })),
  };
}

/**
 * Some messages' panels, to render them (`hydrate`): one query by `role_panels`'s PK and
 * `withAvailability`. A page without panels (almost all of them) doesn't get here.
 */
export async function rolePanelsOf(messageIds: readonly bigint[]): Promise<Map<bigint, RolePanel>> {
  if (messageIds.length === 0) return new Map();
  const rows = await db
    .select()
    .from(schema.rolePanels)
    .where(inArray(schema.rolePanels.messageId, [...messageIds]))
    .limit(messageIds.length);
  const withReasons = await withAvailability(rows);
  return new Map(
    withReasons.map(({ row: panelRow, reasons: panelReasons }) => [
      panelRow.messageId,
      toRolePanel(panelRow, panelReasons),
    ]),
  );
}
