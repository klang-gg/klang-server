/**
 * An application's commands in Postgres (Klang 0.0.26, U2; docs/12, 6.1 and 12.9; docs/02,
 * `application_commands`): what the routes of `routes-commands.ts` read and write, global
 * (`guild_id` NULL) or of one server. Everything comes in already validated (`@klang/bot-api`'s
 * `apiCommandInputSchema`, in Klang's terms), and every change publishes `commands:invalidate`
 * and `APPLICATION_COMMANDS_UPDATE` once it's committed (`command-changes.ts`).
 *
 * - **Writes are serialized per application**: each transaction locks the application's row
 *   (`FOR UPDATE`) before reading the scope, so two `PUT`s at once (a bot started twice) can't
 *   both create the same name, and the caps are counted on what's really there.
 * - **An unchanged command isn't written** (`sameCommand`): the libraries send their whole list
 *   on every start, and that keeps its version, writes nothing and tells nobody.
 * - **The caps**: 100 slash, 15 user and 15 message commands per scope (`30032`), and 200
 *   creations a day per application and server (`30034`, a counter in Valkey by UTC day; an
 *   update doesn't count, as in Discord).
 */
import {
  apiError,
  ApiJsonError,
  internalId,
  invalidFormBody,
  sameCommand,
  type CommandInput,
} from '@klang/bot-api';
import { and, asc, eq, inArray, isNull, or, schema } from '@klang/db';
import { COMMAND_LIMITS, CommandType, generate, type StoredCommand } from '@klang/shared';

import { publishCommandsChanged } from '../command-changes.js';
import { db } from '../db.js';
import { SUSPENDED_GUILDS } from '../validity.js';
import { valkey } from '../valkey.js';

import { BotApiResponseError } from './plugin.js';

type CommandRow = typeof schema.applicationCommands.$inferSelect;
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Whose commands, and where: global (`guildId` null) or one server's. */
export interface CommandScope {
  readonly applicationId: bigint;
  readonly guildId: bigint | null;
}

/** The most commands a scope can hold: 100 + 15 + 15. */
const MAX_PER_SCOPE =
  COMMAND_LIMITS.chatInputPerScope + COMMAND_LIMITS.userPerScope + COMMAND_LIMITS.messagePerScope;

const CAP_OF: Readonly<Record<number, number>> = {
  [CommandType.CHAT_INPUT]: COMMAND_LIMITS.chatInputPerScope,
  [CommandType.USER]: COMMAND_LIMITS.userPerScope,
  [CommandType.MESSAGE]: COMMAND_LIMITS.messagePerScope,
};

/**
 * Command permissions an application can have in a server: up to 100 per command, for each of
 * the 130 of the server, the 130 global ones and the application itself.
 */
const MAX_PERMISSION_ROWS = (2 * MAX_PER_SCOPE + 1) * COMMAND_LIMITS.permissionsPerCommand;

// --- Errors in Discord's shape ---

export function unknownCommand(): BotApiResponseError {
  return new BotApiResponseError(
    apiError(404, ApiJsonError.UNKNOWN_COMMAND, 'Unknown application command'),
  );
}

function tooManyCommands(cap: number): BotApiResponseError {
  return new BotApiResponseError(
    apiError(
      400,
      ApiJsonError.MAX_APPLICATION_COMMANDS,
      `Maximum number of application commands reached (${String(cap)})`,
    ),
  );
}

function tooManyCreates(): BotApiResponseError {
  return new BotApiResponseError(
    apiError(
      400,
      ApiJsonError.MAX_DAILY_COMMAND_CREATES,
      `Max number of daily application command creates has been reached (${String(COMMAND_LIMITS.createsPerGuildPerDay)})`,
    ),
  );
}

/** A rename onto another command of the same type and scope (`PATCH`): a `50035` on `name`. */
function nameTaken(): BotApiResponseError {
  return new BotApiResponseError(
    invalidFormBody([
      {
        path: ['name'],
        code: 'custom',
        message: 'Application command names must be unique.',
      },
    ]),
  );
}

// --- Reading ---

/** A row as Klang's code takes it (`StoredCommand`, ids as text). */
export function storedCommand(row: CommandRow): StoredCommand {
  return {
    id: row.id.toString(),
    applicationId: row.applicationId.toString(),
    guildId: row.guildId?.toString() ?? null,
    type: row.type,
    name: row.name,
    nameLocalizations: row.nameLocalizations ?? null,
    description: row.description,
    descriptionLocalizations: row.descriptionLocalizations ?? null,
    options: row.options,
    defaultMemberPermissions: row.defaultMemberPermissions,
    contexts: row.contexts,
    nsfw: row.nsfw,
    version: row.version.toString(),
  };
}

function inScope(scope: CommandScope) {
  return and(
    eq(schema.applicationCommands.applicationId, scope.applicationId),
    scope.guildId === null
      ? isNull(schema.applicationCommands.guildId)
      : eq(schema.applicationCommands.guildId, scope.guildId),
  );
}

/**
 * A scope's commands, by id (the order they were created). By the unique index
 * `(application_id, guild_id, type, name)`, NULL included.
 */
export function listCommands(
  scope: CommandScope,
  executor: Transaction | typeof db = db,
): Promise<CommandRow[]> {
  return executor
    .select()
    .from(schema.applicationCommands)
    .where(inScope(scope))
    .orderBy(asc(schema.applicationCommands.id))
    .limit(MAX_PER_SCOPE);
}

/** One command of the scope, or `null` (by the primary key). */
export async function findCommand(
  scope: CommandScope,
  commandId: bigint,
): Promise<StoredCommand | null> {
  const [row] = await db
    .select()
    .from(schema.applicationCommands)
    .where(and(eq(schema.applicationCommands.id, commandId), inScope(scope)))
    .limit(1);
  return row === undefined ? null : storedCommand(row);
}

/**
 * That the application is installed in that server (and the server isn't suspended): Discord's
 * `50001` otherwise, whether the server exists or not. By the installation's primary key.
 */
export async function requireInstalled(applicationId: bigint, guildId: bigint): Promise<void> {
  const [[installation], suspended] = await Promise.all([
    db
      .select({ guildId: schema.applicationInstallations.guildId })
      .from(schema.applicationInstallations)
      .where(
        and(
          eq(schema.applicationInstallations.applicationId, applicationId),
          eq(schema.applicationInstallations.guildId, guildId),
        ),
      )
      .limit(1),
    valkey.sismember(SUSPENDED_GUILDS, guildId.toString()),
  ]);
  if (installation === undefined || suspended === 1) {
    throw new BotApiResponseError(apiError(403, ApiJsonError.MISSING_ACCESS, 'Missing Access'));
  }
}

// --- The daily creations (Valkey) ---

/**
 * Adds `ARGV[1]` creations to the day's counter unless that passes `ARGV[2]`: the new total, or
 * -1 (and nothing added). KEYS[1] the counter; ARGV[3] its life in seconds.
 */
const RESERVE_CREATES_SCRIPT = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
local count = tonumber(ARGV[1])
if current + count > tonumber(ARGV[2]) then return -1 end
local total = redis.call('INCRBY', KEYS[1], count)
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[3]))
return total
`;

/** The counter of an application's creations in a server on a UTC day (`YYYY-MM-DD`). */
export function dailyCreatesKey(
  applicationId: bigint,
  guildId: bigint,
  now: Date = new Date(),
): string {
  const day = now.toISOString().slice(0, 10);
  return `commands-created:${applicationId.toString()}:${guildId.toString()}:${day}`;
}

/** The counter outlives its day: the key carries the day, so a later one starts at 0. */
const DAILY_CREATES_TTL_SECONDS = 2 * 24 * 60 * 60;

/** What was reserved, to give it back if the transaction fails. */
interface Reservation {
  key: string | null;
  count: number;
}

async function reserveCreates(
  scope: CommandScope,
  count: number,
  reservation: Reservation,
): Promise<void> {
  if (scope.guildId === null || count === 0) return;
  const key = dailyCreatesKey(scope.applicationId, scope.guildId);
  const total = (await valkey.eval(
    RESERVE_CREATES_SCRIPT,
    1,
    key,
    String(count),
    String(COMMAND_LIMITS.createsPerGuildPerDay),
    String(DAILY_CREATES_TTL_SECONDS),
  )) as number;
  if (total < 0) throw tooManyCreates();
  reservation.key = key;
  reservation.count = count;
}

async function giveBack(reservation: Reservation): Promise<void> {
  if (reservation.key === null) return;
  await valkey.decrby(reservation.key, reservation.count).catch(() => undefined);
}

// --- Writing ---

/** Locks the application's row: its command writes go one at a time. */
async function lockApplication(tx: Transaction, applicationId: bigint): Promise<void> {
  await tx
    .select({ id: schema.applications.id })
    .from(schema.applications)
    .where(eq(schema.applications.id, applicationId))
    .limit(1)
    .for('update');
}

function columnsOf(scope: CommandScope, input: CommandInput, version: bigint) {
  return {
    applicationId: scope.applicationId,
    guildId: scope.guildId,
    type: input.type,
    name: input.name,
    nameLocalizations: input.nameLocalizations,
    description: input.description,
    descriptionLocalizations: input.descriptionLocalizations,
    options: input.options,
    defaultMemberPermissions: input.defaultMemberPermissions,
    contexts: input.contexts,
    nsfw: input.nsfw,
    version,
  };
}

function announce(scope: CommandScope): Promise<void> {
  return publishCommandsChanged(
    scope.guildId === null ? { applicationId: scope.applicationId } : { guildId: scope.guildId },
  );
}

/** Runs a write with its reservation given back if it fails. */
async function withReservation<T>(work: (reservation: Reservation) => Promise<T>): Promise<T> {
  const reservation: Reservation = { key: null, count: 0 };
  try {
    return await work(reservation);
  } catch (error) {
    await giveBack(reservation);
    throw error;
  }
}

/**
 * `POST`: creates the command, or **updates** the one of the same name and type in the scope
 * (Discord's upsert: `created` false is a `200`, with its id kept).
 */
export async function upsertCommand(
  scope: CommandScope,
  input: CommandInput,
): Promise<{ command: StoredCommand; created: boolean }> {
  const result = await withReservation((reservation) =>
    db.transaction(async (tx) => {
      await lockApplication(tx, scope.applicationId);
      const rows = await listCommands(scope, tx);
      const existing = rows.find((row) => row.type === input.type && row.name === input.name);
      if (existing !== undefined) {
        const stored = storedCommand(existing);
        if (sameCommand(stored, input)) return { command: stored, created: false, changed: false };
        const [row] = await tx
          .update(schema.applicationCommands)
          .set(columnsOf(scope, input, generate()))
          .where(eq(schema.applicationCommands.id, existing.id))
          .returning();
        if (row === undefined) throw unknownCommand();
        return { command: storedCommand(row), created: false, changed: true };
      }
      const cap = CAP_OF[input.type] ?? 0;
      if (rows.filter((row) => row.type === input.type).length >= cap) throw tooManyCommands(cap);
      await reserveCreates(scope, 1, reservation);
      const [row] = await tx
        .insert(schema.applicationCommands)
        .values({ id: generate(), ...columnsOf(scope, input, generate()) })
        .returning();
      if (row === undefined) throw new Error('The command was not inserted.');
      return { command: storedCommand(row), created: true, changed: true };
    }),
  );
  if (result.changed) await announce(scope);
  return { command: result.command, created: result.created };
}

/**
 * The bulk `PUT`: the scope becomes exactly this list, in one transaction. A command keeps its id
 * when an item names it (`id`, compatible or internal, of the same type) or has its name and
 * type; the rest of the scope is deleted (with its permissions), and the new ones count as
 * creations. Returns the list in the order it came.
 */
export async function replaceCommands(
  scope: CommandScope,
  inputs: readonly CommandInput[],
): Promise<StoredCommand[]> {
  const result = await withReservation((reservation) =>
    db.transaction(async (tx) => {
      await lockApplication(tx, scope.applicationId);
      const rows = await listCommands(scope, tx);
      const byId = new Map(rows.map((row) => [row.id, row]));
      const byKey = new Map(rows.map((row) => [`${String(row.type)}:${row.name}`, row]));
      const claimed = new Set<bigint>();
      const matches: (CommandRow | undefined)[] = inputs.map(() => undefined);
      // First the items that name their id, then the rest by name and type.
      inputs.forEach((input, index) => {
        if (input.id === undefined) return;
        const id = internalId(input.id);
        const row = id === null ? undefined : byId.get(id);
        if (row?.type !== input.type || claimed.has(row.id)) return;
        claimed.add(row.id);
        matches[index] = row;
      });
      inputs.forEach((input, index) => {
        if (matches[index] !== undefined) return;
        const row = byKey.get(`${String(input.type)}:${input.name}`);
        if (row === undefined || claimed.has(row.id)) return;
        claimed.add(row.id);
        matches[index] = row;
      });

      const removed = rows.filter((row) => !claimed.has(row.id));
      const changed = inputs.map((input, index) => {
        const row = matches[index];
        return row === undefined || !sameCommand(storedCommand(row), input);
      });
      if (removed.length === 0 && !changed.includes(true)) {
        return {
          commands: matches.flatMap((row) => (row === undefined ? [] : [storedCommand(row)])),
          changed: false,
        };
      }

      await reserveCreates(scope, matches.filter((row) => row === undefined).length, reservation);
      // The changed ones are deleted and inserted again with their ids: renames between two
      // commands of the list can't trip over the unique name on the way.
      const rewritten = matches.filter(
        (row, index): row is CommandRow => row !== undefined && changed[index] === true,
      );
      const gone = [...removed, ...rewritten].map((row) => row.id);
      if (gone.length > 0) {
        await tx
          .delete(schema.applicationCommands)
          .where(inArray(schema.applicationCommands.id, gone));
      }
      if (removed.length > 0) {
        await tx.delete(schema.applicationCommandPermissions).where(
          and(
            eq(schema.applicationCommandPermissions.applicationId, scope.applicationId),
            inArray(
              schema.applicationCommandPermissions.commandId,
              removed.map((row) => row.id),
            ),
          ),
        );
      }
      const version = generate();
      const ids = matches.map((row) => row?.id ?? generate());
      const values = inputs.flatMap((input, index) => {
        if (changed[index] !== true) return [];
        const row = matches[index];
        const id = ids[index] ?? generate();
        return [
          row === undefined
            ? { id, ...columnsOf(scope, input, version) }
            : { id, createdAt: row.createdAt, ...columnsOf(scope, input, version) },
        ];
      });
      const written =
        values.length === 0
          ? []
          : await tx.insert(schema.applicationCommands).values(values).returning();
      const writtenById = new Map(written.map((row) => [row.id, row]));
      const commands = inputs.map((_input, index) => {
        const row =
          (changed[index] === true ? undefined : matches[index]) ??
          writtenById.get(ids[index] ?? 0n);
        if (row === undefined) throw new Error('A command of the bulk PUT was not written.');
        return storedCommand(row);
      });
      return { commands, changed: true };
    }),
  );
  if (result.changed) await announce(scope);
  return result.commands;
}

/**
 * `PATCH`: `merge` gets the stored command and gives the new one (merged and validated by the
 * route); a name another command of the type already has is a `50035`.
 */
export async function editCommand(
  scope: CommandScope,
  commandId: bigint,
  merge: (stored: StoredCommand) => CommandInput,
): Promise<StoredCommand> {
  const result = await db.transaction(async (tx) => {
    await lockApplication(tx, scope.applicationId);
    const rows = await listCommands(scope, tx);
    const existing = rows.find((row) => row.id === commandId);
    if (existing === undefined) throw unknownCommand();
    const stored = storedCommand(existing);
    const input = merge(stored);
    if (
      rows.some(
        (row) => row.id !== existing.id && row.type === input.type && row.name === input.name,
      )
    ) {
      throw nameTaken();
    }
    if (sameCommand(stored, input)) return { command: stored, changed: false };
    const [row] = await tx
      .update(schema.applicationCommands)
      .set(columnsOf(scope, input, generate()))
      .where(eq(schema.applicationCommands.id, existing.id))
      .returning();
    if (row === undefined) throw unknownCommand();
    return { command: storedCommand(row), changed: true };
  });
  if (result.changed) await announce(scope);
  return result.command;
}

/** `DELETE`: the command and its permissions in every server. `10063` if it isn't there. */
export async function deleteCommand(scope: CommandScope, commandId: bigint): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .delete(schema.applicationCommands)
      .where(and(eq(schema.applicationCommands.id, commandId), inScope(scope)))
      .returning({ id: schema.applicationCommands.id });
    if (row === undefined) throw unknownCommand();
    await tx
      .delete(schema.applicationCommandPermissions)
      .where(
        and(
          eq(schema.applicationCommandPermissions.applicationId, scope.applicationId),
          eq(schema.applicationCommandPermissions.commandId, commandId),
        ),
      );
  });
  await announce(scope);
}

// --- Permissions (read only for bots) ---

/**
 * An application's command permissions in a server (all, or one command's), by command. By the
 * index `(application_id, guild_id)`.
 */
export function commandPermissionsIn(applicationId: bigint, guildId: bigint, commandId?: bigint) {
  return db
    .select({
      commandId: schema.applicationCommandPermissions.commandId,
      targetId: schema.applicationCommandPermissions.targetId,
      targetType: schema.applicationCommandPermissions.targetType,
      allowed: schema.applicationCommandPermissions.allowed,
    })
    .from(schema.applicationCommandPermissions)
    .where(
      and(
        eq(schema.applicationCommandPermissions.applicationId, applicationId),
        eq(schema.applicationCommandPermissions.guildId, guildId),
        commandId === undefined
          ? undefined
          : eq(schema.applicationCommandPermissions.commandId, commandId),
      ),
    )
    .orderBy(
      asc(schema.applicationCommandPermissions.commandId),
      asc(schema.applicationCommandPermissions.targetId),
    )
    .limit(MAX_PERMISSION_ROWS);
}

/** Whether a command of the application is one a server has: that server's, or a global one. */
export async function commandVisibleIn(
  applicationId: bigint,
  guildId: bigint,
  commandId: bigint,
): Promise<boolean> {
  const [row] = await db
    .select({ id: schema.applicationCommands.id })
    .from(schema.applicationCommands)
    .where(
      and(
        eq(schema.applicationCommands.id, commandId),
        eq(schema.applicationCommands.applicationId, applicationId),
        or(
          isNull(schema.applicationCommands.guildId),
          eq(schema.applicationCommands.guildId, guildId),
        ),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** The server's `@everyone` role (Discord's id for it is the server's). */
export async function everyoneRoleOf(guildId: bigint): Promise<string> {
  const [row] = await db
    .select({ id: schema.roles.id })
    .from(schema.roles)
    .where(and(eq(schema.roles.guildId, guildId), eq(schema.roles.isEveryone, true)))
    .limit(1);
  return row?.id.toString() ?? guildId.toString();
}
