/**
 * The command catalogue of a server, in this API's memory (Klang 0.0.26, U3; docs/12, 12.4;
 * docs/04, "Comandos de apps"): which bots are in it and live, their commands (the globals and
 * the server's own) and the server's command permissions (`application_command_permissions`).
 * What a person can use is computed from it **per request**, with their cached permissions
 * (`canUseCommand`): the catalogue is the same for everyone in the server, so it's cached once.
 *
 * In a DM with a bot the catalogue is that bot's global commands (context `BOT_DM`), keyed by
 * the DM's guild.
 *
 * **Loading** is one round trip to Postgres (four queries at once, by the indexes of
 * `application_installations (guild_id)`, the unique key of `application_commands`
 * `(application_id, guild_id, …)`, the primary key of `application_command_permissions`
 * `(guild_id, …)` and `roles (guild_id)`), then it's memory.
 *
 * **Invalidation**, like the access cache (access-cache.ts): first in this process and then in
 * the others through Valkey, `commands:invalidate` (`COMMANDS_INVALIDATION_CHANNEL`):
 * - `{ guildId }`: a server's own commands changed (U2), its command permissions (U8,
 *   `announceGuildCommandsChanged`), or a bot was installed or removed (applications.ts);
 * - `{ applicationId }`: an application's global commands (U2), or it was suspended,
 *   reactivated or deleted (`announceApplicationCommandsChanged`): every catalogue it's in.
 * And `bot:token-revoked`, which every suspension and deletion already publishes, drops the
 * application too (a safety net if an announcement is missed). Roles and overwrites need
 * nothing here: the person's and the bot's permissions come from the access cache, which they
 * already invalidate. A load that started before an invalidation isn't kept, each catalogue
 * lives 5 minutes at most, and if the subscription drops, everything is emptied when it's back.
 */
import { and, eq, inArray, isNull, or, schema, type SQL } from '@klang/db';
import { MAX_BOTS_PER_GUILD, type CommandPermissionEntry, type StoredCommand } from '@klang/shared';
import {
  BOT_TOKEN_REVOKED_CHANNEL,
  COMMANDS_INVALIDATION_CHANNEL,
} from '@klang/shared/server-only';
import { Valkey } from 'iovalkey';

import { publishCommandsChanged } from './command-changes.js';
import { db } from './db.js';
import { env } from './env.js';
import { logger } from './logger.js';
import { valkey } from './valkey.js';

/** An application whose commands can be used: installed, not suspended nor deleted, in the beta. */
export interface CatalogueApplication {
  readonly id: string;
  readonly name: string;
  /** Its bot's avatar (the application's icon). */
  readonly iconUrl: string | null;
  /** Where its interactions go by HTTP (U5); `null`: its gateway. */
  readonly interactionsEndpointUrl: string | null;
}

export interface CommandCatalogue {
  readonly guildId: string;
  readonly kind: 'server' | 'dm';
  /** The server's `@everyone` role (the target "everyone"); `''` in a DM. */
  readonly everyoneRoleId: string;
  /** Only the live ones; a command of an application not here can't be used. */
  readonly applications: ReadonlyMap<string, CatalogueApplication>;
  /** By application, type and name (the picker's order). */
  readonly commands: readonly StoredCommand[];
  readonly byId: ReadonlyMap<string, StoredCommand>;
  /** The server's command permissions, by application. Empty in a DM. */
  readonly entries: ReadonlyMap<string, readonly CommandPermissionEntry[]>;
  /**
   * Every application of the place, live or not (a suspended one too): what an invalidation by
   * application looks for, so lifting a suspension drops the catalogues that left it out.
   */
  readonly knownApplications: readonly string[];
}

/** The longest a catalogue lives without anyone invalidating it. */
const TTL_MS = 5 * 60_000;
/** Catalogues kept per process; past it, the oldest go. */
const MAX_CATALOGUES = 10_000;
/**
 * The most rows a server can have: 25 bots × (100 + 15 + 15) commands, global and the server's.
 * And of permissions, 100 per command; far more than any server sets.
 */
const MAX_COMMANDS = MAX_BOTS_PER_GUILD * 130 * 2;
const MAX_PERMISSION_ROWS = 10_000;

interface Slot {
  readonly promise: Promise<CommandCatalogue>;
  readonly expiresAt: number;
  /** `knownApplications`, for invalidating by application. Set when it's loaded. */
  applications: readonly string[];
}

const slots = new Map<string, Slot>();
let generation = 0;

/** Drops a server's catalogue (`guildId`), every one an application is in, or everything. */
export function forgetCatalogues(scope: { guildId?: string; applicationId?: string } | null): void {
  generation++;
  if (scope === null || (scope.guildId === undefined && scope.applicationId === undefined)) {
    slots.clear();
    return;
  }
  if (scope.guildId !== undefined) slots.delete(scope.guildId);
  if (scope.applicationId !== undefined) {
    for (const [guildId, slot] of slots) {
      if (slot.applications.includes(scope.applicationId)) slots.delete(guildId);
    }
  }
}

function toStored(row: typeof schema.applicationCommands.$inferSelect): StoredCommand {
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

/** By application, type and name: each bot's slash commands together, as the picker groups them. */
function byPickerOrder(a: StoredCommand, b: StoredCommand): number {
  if (a.applicationId !== b.applicationId) return a.applicationId < b.applicationId ? -1 : 1;
  if (a.type !== b.type) return a.type - b.type;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/** The live applications among some (installed in the server, or the DM's bot). */
function applicationsWhere(which: SQL | undefined) {
  const a = schema.applications;
  return (
    db
      .select({
        id: a.id,
        name: a.name,
        interactionsEndpointUrl: a.interactionsEndpointUrl,
        suspendedAt: a.suspendedAt,
        deletedAt: a.deletedAt,
        avatarUrl: schema.users.avatarUrl,
        developer: schema.botDevelopers.userId,
      })
      .from(a)
      .innerJoin(schema.users, eq(schema.users.id, a.id))
      // Out of the beta its applications are suspended; this is the safety net (bot-rest/auth.ts).
      .leftJoin(schema.botDevelopers, eq(schema.botDevelopers.userId, a.ownerId))
      .where(which)
      .limit(MAX_BOTS_PER_GUILD + 5)
  );
}

async function load(guildId: bigint, place: CataloguePlace): Promise<CommandCatalogue> {
  const c = schema.applicationCommands;
  let applicationRows: Awaited<ReturnType<typeof applicationsWhere>>;
  let commandRows: (typeof c.$inferSelect)[];
  let permissionRows: (typeof schema.applicationCommandPermissions.$inferSelect)[] = [];
  let everyoneRoleId = '';

  if (place.kind === 'server') {
    const installed = db
      .select({ id: schema.applicationInstallations.applicationId })
      .from(schema.applicationInstallations)
      .where(eq(schema.applicationInstallations.guildId, guildId));
    const [apps, commands, permissions, everyone] = await Promise.all([
      applicationsWhere(inArray(schema.applications.id, installed)),
      db
        .select()
        .from(c)
        .where(
          and(inArray(c.applicationId, installed), or(isNull(c.guildId), eq(c.guildId, guildId))),
        )
        .limit(MAX_COMMANDS),
      db
        .select()
        .from(schema.applicationCommandPermissions)
        .where(eq(schema.applicationCommandPermissions.guildId, guildId))
        .limit(MAX_PERMISSION_ROWS),
      db
        .select({ id: schema.roles.id })
        .from(schema.roles)
        .where(and(eq(schema.roles.guildId, guildId), eq(schema.roles.isEveryone, true)))
        .limit(1),
    ]);
    applicationRows = apps;
    commandRows = commands;
    permissionRows = permissions;
    everyoneRoleId = everyone[0]?.id.toString() ?? '';
  } else {
    const [apps, commands] = await Promise.all([
      applicationsWhere(eq(schema.applications.id, place.botId)),
      db
        .select()
        .from(c)
        .where(and(eq(c.applicationId, place.botId), isNull(c.guildId)))
        .limit(MAX_COMMANDS),
    ]);
    applicationRows = apps;
    commandRows = commands;
  }

  const applications = new Map<string, CatalogueApplication>();
  for (const row of applicationRows) {
    if (row.suspendedAt !== null || row.deletedAt !== null || row.developer === null) continue;
    applications.set(row.id.toString(), {
      id: row.id.toString(),
      name: row.name,
      iconUrl: row.avatarUrl,
      interactionsEndpointUrl: row.interactionsEndpointUrl,
    });
  }
  const commands = commandRows
    .map(toStored)
    .filter((command) => applications.has(command.applicationId))
    .sort(byPickerOrder);
  const entries = new Map<string, CommandPermissionEntry[]>();
  for (const row of permissionRows) {
    const key = row.applicationId.toString();
    const list = entries.get(key) ?? [];
    list.push({
      commandId: row.commandId.toString(),
      targetId: row.targetId.toString(),
      targetType: row.targetType,
      allowed: row.allowed,
    });
    entries.set(key, list);
  }
  if (permissionRows.length >= MAX_PERMISSION_ROWS) {
    logger.warn({ guildId: guildId.toString() }, 'command permissions: the catalogue was cut');
  }
  return {
    guildId: guildId.toString(),
    kind: place.kind,
    everyoneRoleId,
    applications,
    commands,
    byId: new Map(commands.map((command) => [command.id, command])),
    entries,
    knownApplications:
      place.kind === 'dm'
        ? [place.botId.toString()]
        : applicationRows.map((row) => row.id.toString()),
  };
}

/** Where: a server, or the DM with a bot (its id). */
export type CataloguePlace =
  { readonly kind: 'server' } | { readonly kind: 'dm'; readonly botId: bigint };

/**
 * A server's (or a bot DM's) catalogue: from memory, or loaded (one round trip) and kept. Two
 * requests at once share one load. With bots switched off (`BOTS_ENABLED`), always empty.
 */
export function commandCatalogue(
  guildId: bigint,
  place: CataloguePlace,
): Promise<CommandCatalogue> {
  const key = guildId.toString();
  if (!env.BOTS_ENABLED) return Promise.resolve(emptyCatalogue(key, place.kind));
  const existing = slots.get(key);
  if (existing !== undefined && existing.expiresAt > Date.now()) return existing.promise;

  const atStart = generation;
  const promise = load(guildId, place);
  const slot: Slot = { promise, expiresAt: Date.now() + TTL_MS, applications: [] };
  while (slots.size >= MAX_CATALOGUES) {
    const oldest = slots.keys().next().value;
    if (oldest === undefined) break;
    slots.delete(oldest);
  }
  slots.set(key, slot);
  promise.then(
    (catalogue) => {
      // Invalidated while loading: what was read may predate the change. The requests that were
      // waiting use it (as if they had come a moment earlier); the next one loads again.
      if (generation !== atStart && slots.get(key) === slot) slots.delete(key);
      else slot.applications = catalogue.knownApplications;
    },
    () => {
      if (slots.get(key) === slot) slots.delete(key);
    },
  );
  return promise;
}

function emptyCatalogue(guildId: string, kind: 'server' | 'dm'): CommandCatalogue {
  return {
    guildId,
    kind,
    everyoneRoleId: '',
    applications: new Map(),
    commands: [],
    byId: new Map(),
    entries: new Map(),
    knownApplications: [],
  };
}

// --- Announcing changes -----------------------------------------------------------------------

/**
 * A server's usable commands changed (a bot installed or removed; its command permissions,
 * which U8 writes): its catalogue goes here at once, and U2's `publishCommandsChanged` tells the
 * other APIs (`commands:invalidate`) and the people in it (`APPLICATION_COMMANDS_UPDATE`: they
 * ask for the list again next time). After the change is in Postgres. Never
 * throws: the change is done, and the catalogue expires anyway.
 */
export async function announceGuildCommandsChanged(guildId: bigint): Promise<void> {
  forgetCatalogues({ guildId: guildId.toString() });
  await publishCommandsChanged({ guildId });
}

/**
 * Everything an application is in changed (suspended, reactivated or deleted): its catalogues
 * go, and every server where it's installed hears `APPLICATION_COMMANDS_UPDATE`. The DMs with its
 * bot don't hear it (finding them is a scan); there the web learns it when using one
 * (`UNKNOWN_COMMAND`) and asks for the list again. Never throws, like the one above.
 */
export async function announceApplicationCommandsChanged(applicationId: bigint): Promise<void> {
  forgetCatalogues({ applicationId: applicationId.toString() });
  await publishCommandsChanged({ applicationId });
}

/**
 * Something of the application the catalogue keeps changed, but not its commands (its
 * interactions URL, U5): its catalogues go here and, by `commands:invalidate`, in the other APIs.
 * No `APPLICATION_COMMANDS_UPDATE`: what people can use is the same. Never throws.
 */
export async function forgetApplicationCatalogues(applicationId: bigint): Promise<void> {
  forgetCatalogues({ applicationId: applicationId.toString() });
  try {
    await valkey.publish(
      COMMANDS_INVALIDATION_CHANNEL,
      JSON.stringify({ applicationId: applicationId.toString() }),
    );
  } catch (error) {
    logger.error({ err: error }, 'commands: cannot publish an application’s change');
  }
}

// --- Listening -------------------------------------------------------------------------------

let subscriber: Valkey | null = null;

function onNotice(channel: string, raw: string): void {
  try {
    const notice = JSON.parse(raw) as { guildId?: unknown; applicationId?: unknown };
    const scope = {
      ...(typeof notice.guildId === 'string' ? { guildId: notice.guildId } : {}),
      ...(typeof notice.applicationId === 'string' ? { applicationId: notice.applicationId } : {}),
    };
    if (scope.guildId === undefined && scope.applicationId === undefined) {
      if (channel === COMMANDS_INVALIDATION_CHANNEL) forgetCatalogues(null);
      return;
    }
    forgetCatalogues(scope);
  } catch {
    // Unreadable: everything out. Overdoing it costs a load; falling short, a stale command.
    forgetCatalogues(null);
  }
}

/**
 * Listens to the other APIs' notices (and to `bot:token-revoked`). Its own connection, opened on
 * startup, like the access cache's.
 */
export function subscribeToCommandInvalidations(): void {
  if (subscriber) return;
  subscriber = new Valkey(env.VALKEY_URL);
  let firstTime = true;
  subscriber.on('ready', () => {
    if (!firstTime) forgetCatalogues(null);
    firstTime = false;
  });
  subscriber.on('message', (channel: string, raw: string) => {
    if (channel !== COMMANDS_INVALIDATION_CHANNEL && channel !== BOT_TOKEN_REVOKED_CHANNEL) return;
    onNotice(channel, raw);
  });
  subscriber
    .subscribe(COMMANDS_INVALIDATION_CHANNEL, BOT_TOKEN_REVOKED_CHANNEL)
    .catch((error: unknown) => {
      logger.error({ err: error }, 'commands: cannot listen to invalidations');
    });
}
