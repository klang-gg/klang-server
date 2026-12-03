/**
 * Postgres backup in `pg_dump`'s custom format, with its fingerprint (phase 9).
 *
 *   pnpm db:backup                       # the development database (klang-postgres container)
 *   pnpm db:backup --target /path        # into another folder (by default infra/.backups)
 *   pnpm db:backup --url postgres://…    # against any Postgres, with the machine's pg_dump
 *                                        # and psql (production)
 *
 * In production the URL has to go **straight to Postgres**, never to PgBouncer: in
 * transaction mode the exported snapshot doesn't survive between statements and pg_dump
 * fails. It leaves two files with the date in the name:
 *
 *   klang-20261009T163000Z.dump       the backup (pg_dump -Fc, compressed), UTC time
 *   klang-20261009T163000Z.json       its fingerprint: SHA-256, size, and rows per table,
 *                                     migrations and triggers at the same instant
 *
 * The fingerprint is what allows really checking a restore (scripts/restore-postgres.mjs):
 * it isn't enough for `pg_restore` to finish without errors, what comes out has to be what
 * went in. So that the counts are from the **same instant** as the dump, even if the
 * database keeps receiving writes, a REPEATABLE READ transaction is opened, its snapshot is
 * exported and `pg_dump --snapshot` reads from that same picture.
 *
 * The keys of the `.json` (`file`, `date`, `rows`…) are read back by the restore test; it also
 * reads the Spanish ones of the backups taken up to 0.0.20 (`fichero`, `fecha`, `filas`…).
 *
 * Read only: `pg_dump` writes nothing to the source database.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';

import { FINGERPRINT_SQL, ROOT, megabytes, parseArgs, run, seconds } from './lib/postgres.mjs';

const args = parseArgs(['container', 'user', 'database', 'target', 'url']);
const container = args.container ?? 'klang-postgres';
const user = args.user ?? 'klang';
const url = typeof args.url === 'string' ? args.url : null;
const database = args.database ?? (url ? new URL(url).pathname.slice(1) : 'klang');

/**
 * The command for a Postgres tool: inside the development container, or the machine's
 * against `--url`. With `withDatabase` false it doesn't connect to any database.
 */
function tool(binary, rest, withDatabase = true) {
  if (url) return [binary, withDatabase ? [...rest, `--dbname=${url}`] : rest];
  return [
    'docker',
    [
      'exec',
      '-i',
      container,
      binary,
      ...(withDatabase ? ['-U', user, '-d', database] : []),
      ...rest,
    ],
  ];
}
const target = resolve(args.target ?? join(ROOT, 'infra', '.backups'));

const now = new Date();
// In UTC: the name sorts the same as time and doesn't depend on the machine's time zone.
const stamp = now
  .toISOString()
  .replace(/[-:]/g, '')
  .replace(/\.\d+Z$/, 'Z');
const name = `${database}-${stamp}`;
const dumpFile = join(target, `${name}.dump`);
const fingerprintFile = join(target, `${name}.json`);

mkdirSync(target, { recursive: true });

/**
 * A `psql` session that stays open with the snapshot's transaction. It's written to through
 * stdin and its output is read line by line.
 */
function psqlSession() {
  const [command, rest] = tool('psql', ['-tAq', '-v', 'ON_ERROR_STOP=1']);
  const child = spawn(command, rest, { stdio: ['pipe', 'pipe', 'pipe'] });
  let pending = '';
  let errors = '';
  const lines = [];
  let waiting = null;

  child.stdout.on('data', (chunk) => {
    pending += chunk;
    const parts = pending.split('\n');
    pending = parts.pop() ?? '';
    for (const line of parts) if (line.trim()) lines.push(line.trim());
    waiting?.();
  });
  child.stderr.on('data', (chunk) => (errors += chunk));

  return {
    /** Sends SQL and waits for the next line of output. */
    ask(sql) {
      child.stdin.write(`${sql}\n`);
      return new Promise((resolvePromise, rejectPromise) => {
        const check = () => {
          if (lines.length > 0) {
            waiting = null;
            resolvePromise(lines.shift());
          } else if (child.exitCode !== null) {
            rejectPromise(new Error(`psql exited: ${errors.trim()}`));
          }
        };
        waiting = check;
        child.once('exit', check);
        check();
      });
    },
    close() {
      child.stdin.end('COMMIT;\n\\q\n');
      return new Promise((resolvePromise) => child.on('close', resolvePromise));
    },
  };
}

const session = psqlSession();
await session.ask('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\nSELECT 1;');
const snapshot = await session.ask('SELECT pg_export_snapshot();');

console.log(`Backup of «${database}» (${url ? 'by URL' : container}) → ${dumpFile}`);
const start = Date.now();

{
  const [command, rest] = tool('pg_dump', [
    '--format=custom',
    '--compress=6',
    `--snapshot=${snapshot}`,
  ]);
  const dump = spawn(command, rest, { stdio: ['ignore', 'pipe', 'pipe'] });
  let errors = '';
  dump.stderr.on('data', (chunk) => (errors += chunk));
  const end = new Promise((resolvePromise, rejectPromise) => {
    dump.on('error', rejectPromise);
    dump.on('close', resolvePromise);
  });
  await pipeline(dump.stdout, createWriteStream(dumpFile));
  const code = await end;
  if (code !== 0) {
    await session.close();
    throw new Error(`pg_dump exited with ${code}: ${errors.trim()}`);
  }
}

const durationMs = Date.now() - start;
const data = JSON.parse(await session.ask(FINGERPRINT_SQL));
await session.close();

// That the file can be read whole: `pg_restore --list` walks the dump's table of contents.
const toc = await run(...tool('pg_restore', ['--list'], false), {
  input: readFileSync(dumpFile),
});
const entries = toc.split('\n').filter((line) => line && !line.startsWith(';')).length;

const bytes = statSync(dumpFile).size;
const sha256 = createHash('sha256').update(readFileSync(dumpFile)).digest('hex');

// Stored keys (see the header).
const manifest = {
  file: `${name}.dump`,
  date: now.toISOString(),
  database,
  source: url ? new URL(url).host : container,
  sha256,
  bytes,
  durationMs,
  tocEntries: entries,
  ...data,
};
writeFileSync(fingerprintFile, `${JSON.stringify(manifest, null, 2)}\n`);

const rows = Object.values(data.rows).reduce((total, n) => total + n, 0);
console.log(
  [
    `  ${megabytes(bytes)} in ${seconds(durationMs)} (database of ${megabytes(data.sizeBytes)} on disk)`,
    `  ${Object.keys(data.rows).length} tables, ${rows} rows, ${data.migrations.length} migrations, ${data.triggers.length} triggers`,
    `  ${entries} objects in the dump's table of contents · SHA-256 ${sha256.slice(0, 16)}…`,
    `  Fingerprint: ${fingerprintFile}`,
  ].join('\n'),
);
