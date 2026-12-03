/**
 * Restore test of a backup in a clean environment (phase 9).
 *
 *   pnpm db:restore-test                            # the most recent backup in infra/.backups
 *   pnpm db:restore-test infra/.backups/x.dump      # a specific one
 *   pnpm db:restore-test --keep                     # doesn't destroy the environment at the end
 *
 * "An untested backup doesn't exist" (docs/07). This does the whole test:
 *
 *  1. Checks the file's SHA-256 against its fingerprint (the backup's `.json`).
 *  2. Starts a **new and empty** Postgres (`klang-restore`, the same image and the same
 *     initdb as infra/docker-compose.yml, on port 5499) and an empty Valkey
 *     (`klang-restore-valkey`, 6499). It touches nothing of the development environment.
 *  3. Restores with `pg_restore` and measures how long it takes.
 *  4. Compares with the fingerprint: rows of each table and each partition, drizzle
 *     migrations and triggers. It also checks that the repository has no pending migrations
 *     against that database (`drizzle migrate` applies nothing).
 *  5. Starts the built API (3901) and gateway (3903) against the copy, and does what someone
 *     would: /health, sign in, view an invite to a server that already existed, join, read
 *     its channel's messages and open the gateway up to the READY.
 *  6. Stops everything and destroys the containers (also if something fails).
 *
 * Needs Docker and the built apps (`pnpm build`). Reads the root `.env` for what doesn't
 * change (development secrets, LiveKit, R2…) and overrides the database, Valkey and ports.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import {
  ROOT,
  composeImage,
  fingerprint,
  megabytes,
  parseArgs,
  psql,
  repoMigrations,
  run,
  seconds,
} from './lib/postgres.mjs';

const args = parseArgs(['pg-port', 'valkey-port', 'api-port', 'gateway-port', 'keep']);
const PG = 'klang-restore';
const VALKEY = 'klang-restore-valkey';
const PG_PORT = Number(args['pg-port'] ?? 5499);
const VALKEY_PORT = Number(args['valkey-port'] ?? 6499);
const API_PORT = Number(args['api-port'] ?? 3901);
const GATEWAY_PORT = Number(args['gateway-port'] ?? 3903);
const USER = 'klang';
const DATABASE = 'klang';
const DATABASE_URL = `postgres://${USER}:${USER}@localhost:${String(PG_PORT)}/${DATABASE}`;
const API = `http://localhost:${String(API_PORT)}`;
const ORIGIN = 'http://localhost:5173';

function pickBackup() {
  const given = args._?.[0];
  if (given) return resolve(given);
  const folder = join(ROOT, 'infra', '.backups');
  const dumps = existsSync(folder)
    ? readdirSync(folder)
        .filter((f) => f.endsWith('.dump'))
        .sort()
    : [];
  if (dumps.length === 0)
    throw new Error('There are no backups in infra/.backups: pnpm db:backup.');
  return join(folder, dumps[dumps.length - 1]);
}

const timings = {};
async function measure(name, work) {
  const start = Date.now();
  try {
    return await work();
  } finally {
    timings[name] = Date.now() - start;
  }
}

const failures = [];
function check(condition, message) {
  console.log(`  ${condition ? 'ok ' : 'BAD'} ${message}`);
  if (!condition) failures.push(message);
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(description, attempt, { maxMs = 60_000, everyMs = 500 } = {}) {
  const deadline = Date.now() + maxMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await attempt();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await wait(everyMs);
  }
  throw new Error(`Timed out waiting for ${description}. ${last?.message ?? ''}`);
}

const processes = [];
function start(name, script, environment) {
  const child = spawn(process.execPath, ['--env-file-if-exists=.env', script], {
    cwd: ROOT,
    env: { ...process.env, ...environment },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (t) => (log = (log + t).slice(-4000)));
  child.stderr.on('data', (t) => (log = (log + t).slice(-4000)));
  processes.push({ name, child, log: () => log });
  return child;
}

async function destroy() {
  for (const { child } of processes) if (child.exitCode === null) child.kill();
  await run('docker', ['rm', '-f', '-v', PG, VALKEY]).catch(() => {});
}

/** The keys a backup's fingerprint had up to 0.0.20, and their English names. */
const LEGACY_KEYS = {
  fichero: 'file', // spanish-ok: the fingerprint's keys up to 0.0.20
  fecha: 'date', // spanish-ok: the fingerprint's keys up to 0.0.20
  base: 'database', // spanish-ok: the fingerprint's keys up to 0.0.20
  origen: 'source', // spanish-ok: the fingerprint's keys up to 0.0.20
  duracionMs: 'durationMs', // spanish-ok: the fingerprint's keys up to 0.0.20
  entradasDelIndice: 'tocEntries', // spanish-ok: the fingerprint's keys up to 0.0.20
  tamanoBytes: 'sizeBytes', // spanish-ok: the fingerprint's keys up to 0.0.20
  filas: 'rows', // spanish-ok: the fingerprint's keys up to 0.0.20
  migraciones: 'migrations', // spanish-ok: the fingerprint's keys up to 0.0.20
  indices: 'indexes', // spanish-ok: the fingerprint's keys up to 0.0.20
  restricciones: 'constraints', // spanish-ok: the fingerprint's keys up to 0.0.20
};

function withEnglishKeys(fingerprint) {
  return Object.fromEntries(
    Object.entries(fingerprint).map(([key, value]) => [LEGACY_KEYS[key] ?? key, value]),
  );
}

async function main() {
  const file = pickBackup();
  const fingerprintFile = file.replace(/\.dump$/, '.json');
  if (!existsSync(fingerprintFile)) {
    throw new Error(`The backup's fingerprint is missing: ${fingerprintFile}`);
  }
  // The fingerprint is stored with each backup: in Spanish up to 0.0.20 (`filas`…).
  const expected = withEnglishKeys(JSON.parse(readFileSync(fingerprintFile, 'utf8')));

  for (const dist of ['apps/api/dist/index.js', 'apps/gateway/dist/index.js']) {
    if (!existsSync(join(ROOT, dist))) throw new Error(`Missing ${dist}: build with pnpm build.`);
  }

  console.log(`Backup: ${basename(file)} (${megabytes(readFileSync(file).length)})`);
  const sha = createHash('sha256').update(readFileSync(file)).digest('hex');
  check(sha === expected.sha256, "the file's SHA-256 matches its fingerprint's");
  if (failures.length > 0) return;

  const pgImage = composeImage('postgres');
  const valkeyImage = composeImage('valkey');
  const initdb = readFileSync(join(ROOT, 'infra', 'docker-compose.yml'), 'utf8').match(
    /POSTGRES_INITDB_ARGS:\s*'([^']+)'/,
  )?.[1];

  console.log(`\nClean environment: ${pgImage} on :${PG_PORT}, ${valkeyImage} on :${VALKEY_PORT}`);
  await run('docker', ['rm', '-f', '-v', PG, VALKEY]).catch(() => {});
  await measure('startPostgres', async () => {
    await run('docker', [
      'run',
      '-d',
      '--name',
      PG,
      '-e',
      `POSTGRES_USER=${USER}`,
      '-e',
      `POSTGRES_PASSWORD=${USER}`,
      '-e',
      `POSTGRES_DB=${DATABASE}`,
      ...(initdb ? ['-e', `POSTGRES_INITDB_ARGS=${initdb}`] : []),
      '-p',
      `${String(PG_PORT)}:5432`,
      pgImage,
    ]);
    await run('docker', [
      'run',
      '-d',
      '--name',
      VALKEY,
      '-p',
      `${String(VALKEY_PORT)}:6379`,
      valkeyImage,
    ]);
    // Over TCP and not the socket: during initdb the image starts a temporary server that
    // only listens on the socket, and calling it ready then is a mistake.
    await until('Postgres to accept connections', () =>
      run('docker', ['exec', PG, 'pg_isready', '-h', '127.0.0.1', '-U', USER, '-d', DATABASE]),
    );
  });

  const empty = await psql(
    PG,
    USER,
    DATABASE,
    "select count(*) from information_schema.tables where table_schema = 'public'",
  );
  check(empty === '0', 'the new database is empty before restoring');

  console.log('\nRestoring…');
  await measure('restore', async () => {
    // It's copied inside to be able to restore in parallel (-j needs a file, not stdin).
    await run('docker', ['cp', file, `${PG}:/tmp/backup.dump`]);
    // By sections, and not all at once with -j. With a plain `pg_restore -j`, the trigger of
    // `messages` (a partitioned table) is created as soon as the parent table exists —it
    // doesn't wait for the partitions' data, which are other entries— and is cloned into
    // each partition before its COPY: the trigger fires for every row and, since pg_restore
    // empties the search_path, `sync_channel_last_message` can't find `channels` and the
    // restore dies. Measured in the first test (Oct 2026).
    // First the schema, then the data and finally indexes, keys and triggers.
    for (const [section, parallel] of [
      ['pre-data', false],
      ['data', true],
      ['post-data', true],
    ]) {
      await run('docker', [
        'exec',
        PG,
        'pg_restore',
        '-U',
        USER,
        '-d',
        DATABASE,
        '--no-owner',
        '--no-acl',
        '--exit-on-error',
        `--section=${section}`,
        ...(parallel ? ['--jobs=4'] : []),
        '/tmp/backup.dump',
      ]);
    }
    await run('docker', ['exec', PG, 'rm', '/tmp/backup.dump']);
  });
  console.log(`  ${seconds(timings.restore)}`);

  console.log("\nComparing with the source's fingerprint…");
  const restored = await measure('compare', () => fingerprint(PG, USER, DATABASE));
  const tables = new Set([...Object.keys(expected.rows), ...Object.keys(restored.rows)]);
  const different = [...tables].filter((t) => expected.rows[t] !== restored.rows[t]);
  const totalRows = Object.values(restored.rows).reduce((a, b) => a + b, 0);
  check(
    different.length === 0,
    `identical rows per table in ${tables.size} tables (${totalRows} rows)` +
      (different.length
        ? `: differ ${different.map((t) => `${t} ${expected.rows[t]}→${restored.rows[t]}`).join(', ')}`
        : ''),
  );
  check(
    restored.indexes === expected.indexes && restored.constraints === expected.constraints,
    `indexes (${String(restored.indexes)}) and constraints (${String(restored.constraints)}) as in the source`,
  );
  check(
    JSON.stringify(restored.triggers) === JSON.stringify(expected.triggers),
    `triggers present (${restored.triggers.length}): ${restored.triggers.join(', ')}`,
  );
  check(
    JSON.stringify(restored.migrations) === JSON.stringify(expected.migrations),
    `the ${restored.migrations.length} applied migrations are the source's`,
  );

  // Up to date with the repository: all of its migrations are there, in order, and none is
  // left to apply. If the database has some more (from another branch), it's flagged.
  const fromRepo = repoMigrations();
  const applied = restored.migrations.map((m) => Number(m.createdAt));
  const missing = fromRepo.filter((m) => !applied.includes(m.when));
  check(
    missing.length === 0,
    `the repository's ${fromRepo.length} migrations are applied` +
      (missing.length ? `: missing ${missing.map((m) => m.tag).join(', ')}` : ''),
  );
  const extra = applied.length - fromRepo.length;
  if (extra > 0) {
    console.log(
      `  (the database has ${extra} migration(s) this branch doesn't know: they come from another)`,
    );
  }
  await measure('migrate', () =>
    run('pnpm', ['--filter', '@klang/db', 'run', 'migrate'], {
      cwd: ROOT,
      env: { ...process.env, DATABASE_URL },
      shell: process.platform === 'win32',
    }),
  );
  const afterMigrating = await psql(
    PG,
    USER,
    DATABASE,
    'select count(*) from drizzle.__drizzle_migrations',
  );
  check(
    Number(afterMigrating) === restored.migrations.length,
    'drizzle migrate against the copy applies nothing new',
  );

  console.log(
    `\nStarting the API (:${API_PORT}) and the gateway (:${GATEWAY_PORT}) against the copy…`,
  );
  const environment = {
    DATABASE_URL,
    VALKEY_URL: `redis://localhost:${String(VALKEY_PORT)}`,
    LOG_LEVEL: 'warn',
    // Each process leases the snowflake generator in Valkey (docs/02, IDs).
  };
  await measure('startApp', async () => {
    start('api', 'apps/api/dist/index.js', {
      ...environment,
      API_PORT: String(API_PORT),
      BETTER_AUTH_URL: API,
    });
    start('gateway', 'apps/gateway/dist/index.js', {
      ...environment,
      GATEWAY_PORT: String(GATEWAY_PORT),
      GATEWAY_PUBLIC_URL: `ws://localhost:${String(GATEWAY_PORT)}`,
    });
    await until('the API', async () => (await fetch(`${API}/health`)).ok);
    await until(
      'the gateway',
      async () => (await fetch(`http://localhost:${String(GATEWAY_PORT)}/health`)).ok,
    );
  });
  check(true, `API and gateway answer /health (${seconds(timings.startApp)})`);

  // Someone signs in (anonymously: it's the only thing that can be done without knowing passwords).
  const signUp = await fetch(`${API}/api/auth/sign-in/anonymous`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: '{}',
  });
  const cookie = signUp.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
  check(signUp.ok && cookie.length > 0, 'signing in works (anonymous sign-up)');
  const request = async (method, path) => {
    const r = await fetch(`${API}${path}`, {
      method,
      headers: { origin: ORIGIN, 'content-type': 'application/json', cookie },
      ...(method === 'POST' ? { body: '{}' } : {}),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };

  // A server that already existed in the source, with a valid invite and messages.
  const row = await psql(
    PG,
    USER,
    DATABASE,
    `select code, name, member_count, channel_id, message_count, last_id from (
       select i.code, g.name, g.member_count, i.channel_id, i.created_at,
         (select count(*) from messages m where m.channel_id = i.channel_id) as message_count,
         (select max(m.id) from messages m where m.channel_id = i.channel_id) as last_id
       from invites i join guilds g on g.id = i.guild_id
       where (i.expires_at is null or i.expires_at > now())
         and (i.max_uses = 0 or i.uses < i.max_uses)
     ) t where message_count > 0
     order by message_count desc, created_at desc limit 1`,
  );
  if (row) {
    const [code, name, members, channel, messages, last] = row.split('|');
    const view = await request('GET', `/api/v1/invites/${code}`);
    check(
      view.status === 200 &&
        view.body?.guild?.name === name &&
        view.body?.guild?.memberCount === Number(members),
      `the invite ${code} leads to the server «${name}» with its ${members} members`,
    );
    const joined = await request('POST', `/api/v1/invites/${code}`);
    check(joined.status === 200, 'joining that server works');
    const read = await request('GET', `/api/v1/channels/${channel}/messages?limit=50`);
    check(
      read.status === 200 &&
        Array.isArray(read.body) &&
        read.body.length === Math.min(50, Number(messages)) &&
        read.body.some((m) => m.id === last),
      `the channel's messages are read, the last one included (${String(read.body?.length)} of ${messages})`,
    );
  } else {
    console.log('  (there are no valid invites with messages in this backup: reading is skipped)');
  }

  // And the gateway up to the READY, with the ticket the API gives.
  const ticket = await request('POST', '/api/v1/gateway/ticket');
  const ready = await new Promise((resolvePromise) => {
    const ws = new WebSocket(`ws://localhost:${String(GATEWAY_PORT)}/?v=1&encoding=json`);
    const timeout = setTimeout(() => {
      ws.close();
      resolvePromise(null);
    }, 15_000);
    ws.onmessage = (event) => {
      const frame = JSON.parse(String(event.data));
      if (frame.op === 10) ws.send(JSON.stringify({ op: 2, d: { token: ticket.body?.token } }));
      if (frame.op === 0 && frame.t === 'READY') {
        clearTimeout(timeout);
        ws.close();
        resolvePromise(frame.d);
      }
    };
    ws.onerror = () => {
      clearTimeout(timeout);
      resolvePromise(null);
    };
  });
  check(
    ready !== null && ready.guilds.length === (row ? 1 : 0),
    `the gateway gives the READY (${String(ready?.guilds?.length ?? 0)} server(s))`,
  );
}

const startedAt = Date.now();
try {
  await main();
} catch (error) {
  failures.push(error.message);
  console.error(`\n${error.message}`);
  for (const { name, log } of processes) {
    if (log()) console.error(`\n--- ${name} ---\n${log()}`);
  }
} finally {
  if (args.keep) {
    console.log(`\n${PG} and ${VALKEY} are kept (--keep). To remove them:`);
    console.log(`  docker rm -f -v ${PG} ${VALKEY}`);
    for (const { child } of processes) if (child.exitCode === null) child.kill();
  } else {
    await measure('destroy', destroy);
  }
}

console.log(
  `\nTimings: ${Object.entries(timings)
    .map(([k, v]) => `${k} ${seconds(v)}`)
    .join(' · ')} · total ${seconds(Date.now() - startedAt)}`,
);
if (failures.length > 0) {
  console.error(`\nTHE RESTORE CAN'T BE CONSIDERED GOOD (${failures.length} failure(s)).`);
  process.exit(1);
}
console.log('\nRestore verified: the copy is identical to the source and the app starts on it.');
