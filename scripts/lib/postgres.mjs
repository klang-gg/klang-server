/**
 * What the Postgres backup and restore test share (phase 9).
 *
 * No dependencies: everything goes through `docker exec` against the container, with the
 * `pg_dump`, `pg_restore` and `psql` of the same version as the server. That way PostgreSQL
 * doesn't need to be installed on the machine and client versions are never mixed.
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * A database's "fingerprint": what has to be identical between the source and the restored
 * copy. Rows per table (also each partition of `messages`), drizzle migrations and triggers.
 * The counts are exact (`count(*)`), not `pg_class`'s estimates: a restore that loses ten
 * rows has to show.
 *
 * Raw SQL on purpose: it's an operations tool running in `psql` inside the container, not
 * app code, and there's no Drizzle on the other side. Its keys (`sizeBytes`, `rows`,
 * `migrations`…) are stored in the backups' `.json` (up to 0.0.20, in Spanish: the restore
 * test reads both).
 */
export const FINGERPRINT_SQL = `
select json_build_object(
  'version', current_setting('server_version'),
  'sizeBytes', pg_database_size(current_database()),
  'rows', (
    select json_object_agg(t.name, t.row_count order by t.name)
    from (
      select format('%s.%s', table_schema, table_name) as name,
        (xpath('/row/c/text()', query_to_xml(
          format('select count(*) as c from %I.%I', table_schema, table_name), false, true, ''
        )))[1]::text::bigint as row_count
      from information_schema.tables
      where table_type = 'BASE TABLE' and table_schema in ('public', 'drizzle')
    ) t
  ),
  'migrations', (
    select coalesce(json_agg(json_build_object('hash', hash, 'createdAt', created_at) order by id), '[]')
    from drizzle.__drizzle_migrations
  ),
  'indexes', (select count(*) from pg_indexes where schemaname in ('public', 'drizzle')),
  'constraints', (
    select count(*) from pg_constraint c join pg_namespace n on n.oid = c.connamespace
    where n.nspname in ('public', 'drizzle')
  ),
  'triggers', (
    select coalesce(json_agg(name order by name), '[]')
    from (
      select format('%s.%s', tgrelid::regclass, tgname) as name
      from pg_trigger where not tgisinternal
    ) t
  )
);`
  .replace(/\s+/g, ' ')
  .trim();

/** Runs a command and returns its output; if it fails, throws with its stderr. */
export function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], ...options });
    let output = '';
    let errors = '';
    child.stdout?.on('data', (chunk) => (output += chunk));
    child.stderr?.on('data', (chunk) => (errors += chunk));
    child.on('error', reject);
    // `pg_restore --list` only reads the table of contents at the start and closes its input
    // without waiting for the rest: that isn't a failure, what counts is its exit code.
    child.stdin?.on('error', () => {});
    child.on('close', (code) => {
      if (code === 0) resolve(output);
      else reject(new Error(`${command} ${args.join(' ')} → ${code}\n${errors.trim()}`));
    });
    if (options.input !== undefined) child.stdin?.end(options.input);
    else child.stdin?.end();
  });
}

/** A query with `psql` inside the container; returns the output without decoration. */
export async function psql(container, user, database, query) {
  const output = await run(
    'docker',
    ['exec', '-i', container, 'psql', '-U', user, '-d', database, '-tAq', '-v', 'ON_ERROR_STOP=1'],
    { input: query },
  );
  return output.trim();
}

export async function fingerprint(container, user, database) {
  return JSON.parse(await psql(container, user, database, FINGERPRINT_SQL));
}

/**
 * The migrations the repository says exist (drizzle-kit's journal). A restored database is
 * "up to date" if it has exactly these, in this order.
 */
export function repoMigrations() {
  const journal = JSON.parse(
    readFileSync(join(ROOT, 'packages', 'db', 'drizzle', 'meta', '_journal.json'), 'utf8'),
  );
  return journal.entries.map((entry) => ({ tag: entry.tag, when: entry.when }));
}

/** A service's image as infra/docker-compose.yml pins it. */
export function composeImage(service) {
  const compose = readFileSync(join(ROOT, 'infra', 'docker-compose.yml'), 'utf8');
  const block = compose.split(new RegExp(`^  ${service}:\\s*$`, 'm'))[1];
  const image = block?.match(/^\s+image:\s*(\S+)/m)?.[1];
  if (!image) throw new Error(`Can't find the image of «${service}» in the compose file.`);
  return image;
}

/**
 * Command-line `--key value` arguments. With `known`, an option that isn't one of them stops
 * the script: a scheduled job with a misspelled or old option (`--destino`, `--base`, their
 * names up to 0.0.20) must not write somewhere else, or back up another database, without a word.
 */
export function parseArgs(known) {
  const result = {};
  const list = process.argv.slice(2);
  for (let i = 0; i < list.length; i++) {
    const current = list[i];
    if (!current.startsWith('--')) {
      result._ = [...(result._ ?? []), current];
      continue;
    }
    if (known && !known.includes(current.slice(2))) {
      process.stderr.write(`Unknown option ${current}. The options are: --${known.join(', --')}.
`);
      process.exit(1);
    }
    const next = list[i + 1];
    if (next === undefined || next.startsWith('--')) result[current.slice(2)] = true;
    else {
      result[current.slice(2)] = next;
      i++;
    }
  }
  return result;
}

export function megabytes(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function seconds(ms) {
  return `${(ms / 1000).toFixed(1)} s`;
}
