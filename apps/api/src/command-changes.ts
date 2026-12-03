/**
 * Telling everyone that an application's commands changed (Klang 0.0.26, U2; docs/12, 12.9;
 * docs/03, "Comandos e interacciones"). Every route that changes what commands exist or who can
 * use them calls `publishCommandsChanged` **after** the change is in Postgres:
 *
 * - **`commands:invalidate`**, the Valkey channel every API process listens to for its cache of
 *   "the commands usable in a channel" (U3): `{"guildId":"<id>"}` when one server's commands
 *   changed, `{"applicationId":"<id>"}` when an application's global ones did (every server where
 *   it's installed, and the DMs with its bot). Internal ids, as text.
 * - **`APPLICATION_COMMANDS_UPDATE`** `{ guildId }` to `guild:{id}` of each affected server: the
 *   web drops its list and asks again the next time someone opens the picker. For a global
 *   change, every server where the application is installed (at most its `guild_limit`, 100 in
 *   the beta). The DMs with the bot aren't told one by one (there can be many): their lists are
 *   read again when the cache is dropped.
 *
 * A failure to publish doesn't undo the change: it's logged and reported, and a client that
 * missed it reads the new list after its next `READY` (as with any event).
 */
import { eq, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import { COMMANDS_INVALIDATION_CHANNEL } from '@klang/shared/server-only';

import { db } from './db.js';
import { publishToGuild } from './gateway.js';
import { logger } from './logger.js';
import { reportError } from './sentry.js';
import { valkey } from './valkey.js';

/**
 * The Valkey channel of command changes (U3 subscribes to it in every API process,
 * command-catalogue.ts). Its name lives in `@klang/shared/server-only`, with the interactions'.
 */
export { COMMANDS_INVALIDATION_CHANNEL };

/** What changed: one server's commands, or an application's global ones. */
export type CommandsChange = { readonly guildId: bigint } | { readonly applicationId: bigint };

/** The message on `commands:invalidate` (internal ids as text). */
export type CommandsInvalidation =
  { readonly guildId: string } | { readonly applicationId: string };

/** Where an application is installed: the servers a global change touches. */
const MAX_INSTALLATIONS = 1000;

async function installedGuilds(applicationId: bigint): Promise<bigint[]> {
  const rows = await db
    .select({ guildId: schema.applicationInstallations.guildId })
    .from(schema.applicationInstallations)
    .where(eq(schema.applicationInstallations.applicationId, applicationId))
    .limit(MAX_INSTALLATIONS);
  return rows.map((row) => row.guildId);
}

/** Publishes a change of commands: the cache's notice and the servers' event (above). */
export async function publishCommandsChanged(change: CommandsChange): Promise<void> {
  try {
    const notice: CommandsInvalidation =
      'guildId' in change
        ? { guildId: change.guildId.toString() }
        : { applicationId: change.applicationId.toString() };
    await valkey.publish(COMMANDS_INVALIDATION_CHANNEL, JSON.stringify(notice));
    const guilds =
      'guildId' in change ? [change.guildId] : await installedGuilds(change.applicationId);
    await Promise.all(
      guilds.map((guildId) =>
        publishToGuild(
          guildId,
          GatewayEvent.APPLICATION_COMMANDS_UPDATE,
          { guildId: guildId.toString() },
          // Who sees what doesn't change: the commands go apart from the access cache.
          { changesAccess: false },
        ),
      ),
    );
  } catch (error) {
    logger.error({ err: error }, 'commands: cannot publish a change');
    reportError(error, { route: 'publishCommandsChanged' });
  }
}
