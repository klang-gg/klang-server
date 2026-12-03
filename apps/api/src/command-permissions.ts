/**
 * Who can use an installed bot's commands in a server (Klang 0.0.26, U8; docs/04, "Comandos de
 * apps"; docs/12, 6.1): Server settings › Integrations › a bot › Commands. Reads and writes
 * `application_command_permissions` (docs/02) by role and by channel (P3; by person, later).
 *
 * - **Who**: `MANAGE_GUILD` (whoever sees Integrations and installs bots), and for each command
 *   being able to use it by its `default_member_permissions` (`canEditCommandPermissions`): a
 *   moderator can't open `/ban` to their own role. Discord asks for Manage Server and Manage Roles;
 *   Klang already lets `MANAGE_GUILD` install a bot with every permission it has, and this guard
 *   is the one that stops the escalation.
 * - **What**: the whole list of a command's entries, or of the application's ("all its commands",
 *   `command_id` = the application's id), as Discord's `PUT`. Up to 100. A role of the server
 *   (its `@everyone` is everyone) or a text or voice channel of the server (the server's id is
 *   every channel). Anything else, `UNKNOWN_ROLE` / `UNKNOWN_CHANNEL` with the id.
 * - **Then**: the audit log (`guild_update` with `changes.commandPermissions`: no migration for a
 *   new action in this version), and `announceGuildCommandsChanged`: the catalogue goes in every
 *   API and the people in the server hear `APPLICATION_COMMANDS_UPDATE` (their pickers ask again).
 *   `/api/v10`'s read-only `GET …/commands/permissions` reads the same rows.
 */
import { and, eq, inArray, isNull, or, schema } from '@klang/db';
import {
  COMMAND_LIMITS,
  ErrorCode,
  MAX_CHANNELS_PER_GUILD,
  MAX_ROLES_PER_GUILD,
  canEditCommandPermissions,
  commandAllowedIn,
  localized,
  type CommandPermission,
  type GuildApplicationCommands,
  type GuildCommand,
  type Language,
} from '@klang/shared';

import { commandPermissionsIn } from './bot-rest/commands.js';
import { announceGuildCommandsChanged } from './command-catalogue.js';
import { db } from './db.js';
import { ApiError } from './errors.js';
import { audit } from './servers.js';

/** The most commands an application has in a server: 130 global and 130 of the server. */
const MAX_APPLICATION_COMMANDS = 2 * (COMMAND_LIMITS.chatInputPerScope + 30);

/** The bot, installed in that server (suspended too: its entries can still be set). */
async function installedApplication(guildId: bigint, applicationId: bigint) {
  const [row] = await db
    .select({
      id: schema.applications.id,
      name: schema.applications.name,
      displayName: schema.users.displayName,
      avatarUrl: schema.users.avatarUrl,
    })
    .from(schema.applicationInstallations)
    .innerJoin(
      schema.applications,
      eq(schema.applications.id, schema.applicationInstallations.applicationId),
    )
    .innerJoin(schema.users, eq(schema.users.id, schema.applications.id))
    .where(
      and(
        eq(schema.applicationInstallations.guildId, guildId),
        eq(schema.applicationInstallations.applicationId, applicationId),
      ),
    )
    .limit(1);
  if (row === undefined) throw new ApiError(ErrorCode.UNKNOWN_APPLICATION, 404);
  return row;
}

/** Its commands a server has (globals and the server's), the ones usable in a server, in order. */
async function commandsIn(guildId: bigint, applicationId: bigint) {
  const c = schema.applicationCommands;
  const rows = await db
    .select()
    .from(c)
    .where(and(eq(c.applicationId, applicationId), or(isNull(c.guildId), eq(c.guildId, guildId))))
    .limit(MAX_APPLICATION_COMMANDS);
  return rows
    .filter((row) => commandAllowedIn(row.contexts, 'guild'))
    .sort((a, b) => a.type - b.type || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** The ids of the server's roles and of its channels with a conversation (text and voice). */
async function targetsOf(guildId: bigint) {
  const [roles, channels] = await Promise.all([
    db
      .select({ id: schema.roles.id })
      .from(schema.roles)
      .where(eq(schema.roles.guildId, guildId))
      .limit(MAX_ROLES_PER_GUILD + 1),
    db
      .select({ id: schema.channels.id })
      .from(schema.channels)
      .where(
        and(eq(schema.channels.guildId, guildId), inArray(schema.channels.type, ['text', 'voice'])),
      )
      .limit(MAX_CHANNELS_PER_GUILD),
  ]);
  return {
    roles: new Set(roles.map((row) => row.id.toString())),
    channels: new Set([guildId.toString(), ...channels.map((row) => row.id.toString())]),
  };
}

/**
 * Integrations › a bot › Commands: its commands here, in the person's language, and their entries
 * (only those of roles and channels that still exist). `permissions`: the person's in the server.
 */
export async function guildApplicationCommands(input: {
  readonly guildId: bigint;
  readonly applicationId: bigint;
  readonly permissions: bigint;
  readonly language: Language;
}): Promise<GuildApplicationCommands> {
  const { guildId, applicationId } = input;
  const application = await installedApplication(guildId, applicationId);
  const [commands, rows, targets] = await Promise.all([
    commandsIn(guildId, applicationId),
    commandPermissionsIn(applicationId, guildId),
    targetsOf(guildId),
  ]);

  const known = new Set([applicationId.toString(), ...commands.map((row) => row.id.toString())]);
  const byCommand = new Map<string, CommandPermission[]>();
  for (const row of rows) {
    const commandId = row.commandId.toString();
    const targetId = row.targetId.toString();
    if (!known.has(commandId)) continue;
    if (row.targetType === 'user') continue;
    if (!(row.targetType === 'role' ? targets.roles : targets.channels).has(targetId)) continue;
    const list = byCommand.get(commandId) ?? [];
    list.push({ id: targetId, type: row.targetType, allowed: row.allowed });
    byCommand.set(commandId, list);
  }

  const listed: GuildCommand[] = commands.map((row) => ({
    id: row.id.toString(),
    guildId: row.guildId?.toString() ?? null,
    type: row.type === 2 ? 2 : row.type === 3 ? 3 : 1,
    name: row.name,
    displayName: localized(row.name, row.nameLocalizations, input.language),
    description: localized(row.description, row.descriptionLocalizations, input.language),
    defaultMemberPermissions: row.defaultMemberPermissions?.toString() ?? null,
    editable: canEditCommandPermissions(input.permissions, [row.defaultMemberPermissions]),
  }));
  return {
    application: {
      id: application.id.toString(),
      name: application.displayName,
      iconUrl: application.avatarUrl,
    },
    commands: listed,
    permissions: [...byCommand].map(([commandId, entries]) => ({ commandId, entries })),
    editableAll: canEditCommandPermissions(
      input.permissions,
      commands.map((row) => row.defaultMemberPermissions),
    ),
  };
}

/** An entry as the audit log keeps it. */
interface LoggedEntry {
  readonly id: string;
  readonly type: string;
  readonly allowed: boolean;
}

/**
 * Replaces who can use a command (or, with the application's id, all its commands) in a server.
 * Validated against the server; the rows go in one transaction; then the audit log and the
 * announcement. Returns the entries as they are now.
 */
export async function putCommandPermissions(input: {
  readonly guildId: bigint;
  readonly applicationId: bigint;
  readonly commandId: bigint;
  readonly actorId: bigint;
  /** The actor's permissions in the server. */
  readonly permissions: bigint;
  readonly entries: readonly CommandPermission[];
}): Promise<CommandPermission[]> {
  const { guildId, applicationId, commandId } = input;
  const application = await installedApplication(guildId, applicationId);
  const commands = await commandsIn(guildId, applicationId);
  const command = commandId === applicationId ? null : commands.find((row) => row.id === commandId);
  if (command === undefined) throw new ApiError(ErrorCode.UNKNOWN_COMMAND, 404);
  const requirements =
    command === null
      ? commands.map((row) => row.defaultMemberPermissions)
      : [command.defaultMemberPermissions];
  if (!canEditCommandPermissions(input.permissions, requirements)) {
    throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);
  }
  if (input.entries.length > COMMAND_LIMITS.permissionsPerCommand) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400);
  }

  // Only the server's own roles and its text or voice channels (the server's id: every channel).
  const roleIds = input.entries.filter((entry) => entry.type === 'role').map((entry) => entry.id);
  const channelIds = input.entries
    .filter((entry) => entry.type === 'channel' && entry.id !== guildId.toString())
    .map((entry) => entry.id);
  const [roles, channels] = await Promise.all([
    roleIds.length === 0
      ? []
      : db
          .select({ id: schema.roles.id })
          .from(schema.roles)
          .where(
            and(eq(schema.roles.guildId, guildId), inArray(schema.roles.id, roleIds.map(BigInt))),
          )
          .limit(roleIds.length),
    channelIds.length === 0
      ? []
      : db
          .select({ id: schema.channels.id })
          .from(schema.channels)
          .where(
            and(
              eq(schema.channels.guildId, guildId),
              inArray(schema.channels.id, channelIds.map(BigInt)),
              inArray(schema.channels.type, ['text', 'voice']),
            ),
          )
          .limit(channelIds.length),
  ]);
  const foundRoles = new Set(roles.map((row) => row.id.toString()));
  const missingRole = roleIds.find((id) => !foundRoles.has(id));
  if (missingRole !== undefined) {
    throw new ApiError(ErrorCode.UNKNOWN_ROLE, 400, { id: missingRole });
  }
  const foundChannels = new Set(channels.map((row) => row.id.toString()));
  const missingChannel = channelIds.find((id) => !foundChannels.has(id));
  if (missingChannel !== undefined) {
    throw new ApiError(ErrorCode.UNKNOWN_CHANNEL, 400, { id: missingChannel });
  }

  const table = schema.applicationCommandPermissions;
  const before = await db.transaction(async (tx) => {
    const old = await tx
      .delete(table)
      .where(
        and(
          eq(table.guildId, guildId),
          eq(table.commandId, commandId),
          eq(table.applicationId, applicationId),
        ),
      )
      .returning({
        targetId: table.targetId,
        targetType: table.targetType,
        allowed: table.allowed,
      });
    if (input.entries.length > 0) {
      await tx.insert(table).values(
        input.entries.map((entry) => ({
          guildId,
          commandId,
          applicationId,
          targetId: BigInt(entry.id),
          targetType: entry.type,
          allowed: entry.allowed,
        })),
      );
    }
    return old;
  });

  const logged = (entries: readonly LoggedEntry[]) => ({
    applicationName: application.displayName,
    command:
      command === null
        ? null
        : { id: command.id.toString(), name: command.name, type: command.type },
    entries,
  });
  await audit({
    guildId,
    actorId: input.actorId,
    action: 'guild_update',
    targetId: applicationId,
    changes: {
      commandPermissions: {
        before: logged(
          before.map((row) => ({
            id: row.targetId.toString(),
            type: row.targetType,
            allowed: row.allowed,
          })),
        ),
        after: logged(input.entries),
      },
    },
  });
  await announceGuildCommandsChanged(guildId);
  return [...input.entries];
}
