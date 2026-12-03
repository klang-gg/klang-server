import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres, { type Sql } from 'postgres';

import * as schema from './schema/index.js';

export type Database = PostgresJsDatabase<typeof schema>;

export interface DatabaseConnection {
  /** Raw postgres.js client. Use it only to close the connection or to migrate. */
  readonly sql: Sql;
  readonly db: Database;
  /** Whether its statements go prepared (`CreateDatabaseOptions.prepare`). */
  readonly prepared: boolean;
}

export interface CreateDatabaseOptions {
  /** Maximum pool connections **per process**. See the note about PgBouncer. */
  max?: number;
  /**
   * Named prepared statements (see the note on `createDatabase`). Off by default: the CLIs and
   * the migration don't need them. The API and the gateway decide it with `DATABASE_PREPARE`.
   */
  prepare?: boolean;
  /**
   * Called with every statement Drizzle sends, in the async context of whoever asks for it:
   * it's what counts the queries of each API request (`Server-Timing`, docs/01). It doesn't
   * see a transaction's `BEGIN` or `COMMIT`, which postgres.js sends. It receives neither the
   * query nor its parameters: they carry people's content.
   */
  onQuery?: () => void;
  /**
   * Seconds a connection lives before postgres.js closes it and opens another one on demand;
   * `null`, never. Without it, postgres.js's default: between 30 and 60 minutes, at random.
   *
   * Each new connection starts with no statement prepared, and postgres.js pays an extra round
   * trip for every statement the first time on each connection (`Parse` + `Describe`, and
   * only then `Bind`), during which that connection takes nothing else in its pipeline. The
   * gateways keep theirs (Klang 0.0.30 and 0.0.31, docs/01, "Medir el READY"): with few
   * connections a minute, recycling them every half hour kept the `READY` cold. The API keeps
   * them a day (0.0.31): postgres.js never forgets a statement it prepared on a connection, and
   * the API sends far more different ones than a gateway.
   */
  maxLifetime?: number | null;
}

/**
 * Opens the pool against Postgres.
 *
 * **Prepared statements** (October 2026, docs/01, a message's path). Unprepared,
 * postgres.js pays **two** round trips for every query with parameters: first it asks
 * Postgres for the types (`Parse` + `Describe`) and then it runs it. Prepared, the first time
 * on each connection is the same and the following ones are a single one. With 6 ms between
 * the API and its managed Postgres, it was half of what a message took.
 *
 * Before, it always went unprepared because a PgBouncer in transaction mode didn't support
 * them: the statement was prepared on one server connection and the next one went to another.
 * Since PgBouncer 1.21 (`max_prepared_statements`, which managed Postgres providers often set
 * to 200) it
 * tracks them per client and prepares them again wherever needed. If a PgBouncer didn't have
 * it set, `DATABASE_PREPARE=false` goes back to how it was without touching code.
 *
 * Also, with PgBouncer in front each process's pool must be small: PgBouncer is the one that
 * multiplexes, not us.
 */
export function createDatabase(
  url: string,
  options: CreateDatabaseOptions = {},
): DatabaseConnection {
  const connection = connectionFromUrl(url);
  const sql = postgres(connection.url, {
    ...(connection.ssl === undefined ? {} : { ssl: connection.ssl }),
    prepare: options.prepare ?? false,
    max: options.max ?? 10,
    ...(options.maxLifetime === undefined ? {} : { max_lifetime: options.maxLifetime }),
    // Snowflakes are 64-bit bigints: never downgrade them to Number.
    types: {
      bigint: postgres.BigInt,
    },
  });

  const prepared = options.prepare === true;
  return {
    sql,
    db: drizzleOver(prepared ? preparing(sql) : sql, options.onQuery),
    prepared,
  };
}

function drizzleOver(client: Sql, onQuery?: () => void): Database {
  return drizzle(client, {
    schema,
    casing: 'snake_case',
    ...(onQuery === undefined
      ? {}
      : {
          logger: {
            logQuery: () => {
              onQuery();
            },
          },
        }),
  });
}

/**
 * Runs `work` once on **each** connection of the pool, all at the same time, so the
 * statements it sends are prepared on every connection before anyone needs them (Klang 0.0.30,
 * docs/01, "Medir el READY", 0.0.30).
 *
 * Which connection gets a query is up to postgres.js, so warming "through the pool" leaves
 * gaps: each connection is reserved here and `work` gets a `Database` over that one. The first
 * time, each statement costs two round trips on its connection (see `maxLifetime`); that's the
 * point of paying it here, at startup, and not in someone's `READY`.
 *
 * Without prepared statements it does nothing: nothing would stay prepared. If a connection
 * fails to open or `work` fails, the error comes out after releasing every connection.
 */
export async function warmConnections(
  connection: DatabaseConnection,
  work: (db: Database) => Promise<unknown>,
): Promise<void> {
  if (!connection.prepared) return;
  const count = connection.sql.options.max;
  const reserving = await Promise.allSettled(
    Array.from({ length: count }, () => connection.sql.reserve()),
  );
  const reserved = reserving.flatMap((result) =>
    result.status === 'fulfilled' ? [result.value] : [],
  );
  try {
    const failed = reserving.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
    await Promise.all(
      reserved.map((client) =>
        // A reserved client has no `options` of its own (postgres.js only puts them on the pool's),
        // and Drizzle reads its parsers from there: the pool's, which are the ones its
        // connections use.
        work(drizzleOver(preparing(Object.assign(client, { options: connection.sql.options })))),
      ),
    );
  } finally {
    for (const client of reserved) client.release();
  }
}

/**
 * The client given to Drizzle, preparing its statements.
 *
 * Drizzle sends everything through `sql.unsafe(query, parameters)`, and postgres.js prepares
 * what goes through `unsafe` **only** if asked on every call (its default there is
 * `prepare: false`, even if the client says otherwise). So, without this, the client option
 * was useless. The same inside a transaction or a savepoint, which get their own `sql`.
 *
 * `prepare: true` goes **last**, over whatever the caller says: since drizzle-orm 0.45 every
 * query passes `{ prepare: false }` itself (it only prepares the ones named with `.prepare()`),
 * and with the option first that `false` won. Every query paid two round trips again, with
 * `DATABASE_PREPARE` on, and nobody noticed: measured in Klang 0.0.26 (docs/01, "Medir el
 * READY"). Exported for its test, which goes through Drizzle so another change like that fails.
 */
export function preparing<T extends Sql>(client: T): T {
  return new Proxy(client, {
    get(target, property, receiver) {
      if (property === 'unsafe') {
        return (query: string, params?: unknown[], queryOptions?: object) =>
          target.unsafe(query, params as never, { ...queryOptions, prepare: true });
      }
      if (property === 'begin' || property === 'savepoint') {
        const original = Reflect.get(target, property, receiver) as (...args: unknown[]) => unknown;
        return (...args: unknown[]) => {
          const last = args.length - 1;
          const work = args[last];
          if (typeof work === 'function') {
            args[last] = (tx: Sql) => (work as (tx: Sql) => unknown)(preparing(tx));
          }
          return original.apply(target, args);
        };
      }
      return Reflect.get(target, property, receiver) as unknown;
    },
  });
}

/**
 * The URL postgres.js accepts and how to encrypt, from the one the provider gives.
 *
 * Managed Postgres providers give libpq URLs with `sslmode=verify-full&sslrootcert=system`.
 * postgres.js doesn't know `sslrootcert` and passes it to the server as a session parameter,
 * which rejects it ("unrecognized configuration parameter"). `system` means "the system's
 * CAs", which is exactly what Node uses by default, so it's removed without losing anything;
 * and `verify-full` translates into checking the certificate and the server name. An
 * `sslrootcert` with a file of its own isn't supported: it warns instead of connecting
 * without verifying.
 */
export function connectionFromUrl(url: string): {
  url: string;
  ssl: { rejectUnauthorized: true } | undefined;
} {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { url, ssl: undefined };
  }
  const rootCert = parsed.searchParams.get('sslrootcert');
  if (rootCert === null) return { url, ssl: undefined };
  if (rootCert !== 'system') {
    throw new Error(
      'DATABASE_URL: sslrootcert only takes "system" (the system CAs); for another CA, NODE_EXTRA_CA_CERTS.',
    );
  }
  parsed.searchParams.delete('sslrootcert');
  const mode = parsed.searchParams.get('sslmode');
  if (mode === 'verify-full' || mode === 'verify-ca') {
    parsed.searchParams.delete('sslmode');
    return { url: parsed.toString(), ssl: { rejectUnauthorized: true } };
  }
  return { url: parsed.toString(), ssl: undefined };
}
