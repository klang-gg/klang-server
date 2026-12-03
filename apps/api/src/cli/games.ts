/**
 * The game catalog (docs/02, games) and its covers (docs/02, game covers), by hand.
 *
 *   pnpm --filter @klang/api games                       # the GAMES_CATALOG_URL list
 *   pnpm --filter @klang/api games -- --url <u>          # another one, with the same shape
 *   pnpm --filter @klang/api games -- --covers           # the covers that are due (IGDB)
 *   pnpm --filter @klang/api games -- --covers --all     # all of them, even if not due
 *
 * The list is always fetched whole, even if it hasn't changed: it's what's used to seed a
 * new database or to fix one by hand. Covers need IGDB_CLIENT_ID and IGDB_CLIENT_SECRET;
 * `--igdb-url` and `--token-url` ask for them somewhere else (a fake IGDB, to measure).
 * The API's sweep does both by itself.
 */
import { sql } from '../db.js';
import { env } from '../env.js';
import { importCatalog, refreshCovers } from '../games.js';
import { clientFromEnv } from '../igdb/index.js';
import { leaseSnowflake } from '../snowflake.js';

function argument(name: string): string | undefined {
  const position = process.argv.indexOf(`--${name}`);
  return position === -1 ? undefined : process.argv[position + 1];
}
const flag = (name: string): boolean => process.argv.includes(`--${name}`);
const seconds = (from: number): string => String(Math.round((Date.now() - from) / 100) / 10);

// It creates rows: with its own snowflake generator, different from any live API's.
await leaseSnowflake('cli:games');

const started = Date.now();
try {
  if (flag('covers')) {
    const igdbUrl = argument('igdb-url');
    const tokenUrl = argument('token-url');
    const client = clientFromEnv({
      ...(igdbUrl === undefined ? {} : { apiUrl: igdbUrl }),
      ...(tokenUrl === undefined ? {} : { tokenUrl }),
    });
    if (!client) {
      throw new Error('IGDB_CLIENT_ID and IGDB_CLIENT_SECRET are missing (see .env.example).');
    }
    console.log(`Looking for covers in IGDB${flag('all') ? ' (all)' : ''}…`);
    const r = await refreshCovers(client, { all: flag('all') });
    console.log(
      [
        `Done in ${seconds(started)} s, with ${String(r.requests)} requests to IGDB.`,
        `Catalog: ${String(r.checked)} checked; ${String(r.byDiscord)} by Discord, ${String(r.bySteam)} by Steam, ${String(r.byName)} by name, ${String(r.refreshed)} refreshed by id, ${String(r.notFound)} not found.`,
        `With a cover: ${String(r.withCover)}. Own games: ${String(r.ownGames)} checked, ${String(r.ownGamesWithCover)} with a cover.`,
      ].join('\n'),
    );
  } else {
    const url = argument('url') ?? env.GAMES_CATALOG_URL;
    if (url === '') throw new Error('GAMES_CATALOG_URL is not set: set it or pass --url <list>.');
    console.log(`Downloading the game list from ${url}…`);
    const result = await importCatalog({
      url,
      force: true,
      // A test list, shorter, is also fine if asked for by hand.
      ...(argument('url') === undefined ? {} : { minimum: 1 }),
    });
    console.log(
      `Done in ${seconds(started)} s: ${String(result.games)} games with executables, ${String(result.added)} new, ${String(result.removed)} removed.`,
    );
  }
} catch (error) {
  console.error('Could not do it:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
await sql.end();
// Valkey stays connected: exiting closes it.
process.exit(process.exitCode ?? 0);
