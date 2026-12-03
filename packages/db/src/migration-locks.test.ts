import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/** The statements of a migration, without their comments. */
function statements(file: string): string[] {
  return readFileSync(new URL(`../drizzle/${file}`, import.meta.url), 'utf8')
    .split('--> statement-breakpoint')
    .map((statement) =>
      statement
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('--'))
        .join('\n')
        .trim(),
    )
    .filter((statement) => statement !== '');
}

const M0061 = statements('0061_english_jsonb_keys_only.sql');
const M0062 = statements('0062_english_postgres_objects.sql');
const indexOf = (list: string[], includes: string): number =>
  list.findIndex((statement) => statement.includes(includes));

describe('migrations 0061 and 0062, applied in one transaction while 0.0.20 runs', () => {
  it('bound every lock wait: the first statement sets lock_timeout', () => {
    expect(M0061[0]).toBe("SET LOCAL lock_timeout = '5s';");
    expect(M0062[0]).toBe("SET LOCAL lock_timeout = '5s';");
  });

  it('the long waits go first and the ACCESS EXCLUSIVE renames last', () => {
    const stats = indexOf(M0062, 'ALTER TABLE "stats_daily" ADD COLUMN');
    const firstRename = indexOf(M0062, 'RENAME');
    const counter = indexOf(M0062, 'RENAME CONSTRAINT "overture_counter_una_fila"');
    expect(stats).toBe(1);
    expect(stats).toBeLessThan(firstRename);
    expect(counter).toBe(M0062.length - 1);
  });

  it('leaves the tables every READY reads alone', () => {
    for (const statement of M0062) {
      expect(statement).not.toMatch(/"user_settings"|"plan_grants"/);
    }
  });
});

const M0063 = statements('0063_english_names_contract.sql');

describe('migration 0063, applied while 0.0.21 runs', () => {
  it('bounds every lock wait and goes from the long waits to the READY tables', () => {
    expect(M0063[0]).toBe("SET LOCAL lock_timeout = '5s';");
    // The stats first (ACCESS EXCLUSIVE behind the panels' queries).
    expect(M0063[1]).toContain('DROP TRIGGER "stats_daily_series_sync"');
    // The tables every READY reads, last, after a shorter timeout.
    const shorter = M0063.indexOf("SET LOCAL lock_timeout = '1s';");
    expect(shorter).toBe(M0063.length - 3);
    for (const statement of M0063.slice(0, shorter)) {
      expect(statement).not.toMatch(/"user_settings"|"plan_grants"/);
    }
    expect(M0063.slice(shorter + 1).every((s) => s.includes('RENAME CONSTRAINT'))).toBe(true);
  });

  it("keeps what a 0.0.21 API still names: the stats' `serie` column and the search index", () => {
    expect(M0063.some((s) => /DROP COLUMN/i.test(s))).toBe(false);
    expect(M0063).toContain('ALTER TABLE "stats_daily" ALTER COLUMN "serie" DROP NOT NULL;');
    expect(M0063).toContain('ALTER TABLE "stats_hourly" ALTER COLUMN "serie" DROP NOT NULL;');
    expect(M0063.some((s) => /DROP INDEX|CREATE INDEX/i.test(s))).toBe(false);
  });
});

const M0067 = statements('0067_drop_stats_serie.sql');

describe('migration 0067, applied while 0.0.22 runs', () => {
  it("bounds the lock wait and only drops the stats' `serie`, which 0.0.22 never names", () => {
    expect(M0067).toEqual([
      "SET LOCAL lock_timeout = '5s';",
      'ALTER TABLE "stats_daily" DROP COLUMN IF EXISTS "serie";',
      'ALTER TABLE "stats_hourly" DROP COLUMN IF EXISTS "serie";',
    ]);
  });
});

const M0066 = statements('0066_platform_decisions.sql');

describe('migration 0066, applied while 0.0.21 runs', () => {
  it('bounds every lock wait, and the hot tables go last with a shorter one', () => {
    expect(M0066[0]).toBe("SET LOCAL lock_timeout = '5s';");
    const shorter = M0066.indexOf("SET LOCAL lock_timeout = '1s';");
    const shortest = M0066.indexOf("SET LOCAL lock_timeout = '500ms';");
    expect(shorter).toBeGreaterThan(0);
    expect(shortest).toBeGreaterThan(shorter);
    const indexed = /"(relationships|sessions)"/;
    // ACCESS EXCLUSIVE on what every READY reads (the second 0.0.22 review): the last ones.
    const exclusive = /"(platform_sanctions|guilds)"/;
    const hot = /"(relationships|sessions|platform_sanctions|guilds)"/;
    // Before the shorter timeout, nothing touches what every request or READY reads.
    for (const statement of M0066.slice(0, shorter)) expect(statement).not.toMatch(hot);
    // Then the index builds on `relationships` and `sessions` (a SHARE lock), only those.
    const builds = M0066.slice(shorter + 1, shortest);
    expect(builds.length).toBeGreaterThan(0);
    for (const statement of builds) {
      expect(statement).toMatch(indexed);
      expect(statement).toMatch(/^CREATE INDEX/);
    }
    // Last, `platform_sanctions` and `guilds`, so their ACCESS EXCLUSIVE isn't held through
    // the builds above, only for their own statements.
    const last = M0066.slice(shortest + 1);
    expect(last.length).toBeGreaterThan(0);
    for (const statement of last) {
      expect(statement).toMatch(exclusive);
      expect(statement).not.toMatch(indexed);
    }
  });

  it('is additive: no column dropped or renamed, no table rewrite', () => {
    expect(M0066.some((s) => /DROP COLUMN|RENAME COLUMN|DROP TABLE/i.test(s))).toBe(false);
    // The only rename is the audit log's index, after building the new one under another name.
    const renames = M0066.filter((s) => /RENAME/i.test(s));
    expect(renames).toEqual([
      'ALTER INDEX "staff_audit_logs_target_id_idx" RENAME TO "staff_audit_logs_target_idx";',
    ]);
    const built = M0066.findIndex((s) =>
      s.includes('CREATE INDEX "staff_audit_logs_target_id_idx"'),
    );
    const dropped = M0066.indexOf('DROP INDEX "staff_audit_logs_target_idx";');
    expect(built).toBeGreaterThan(0);
    expect(built).toBeLessThan(dropped);
    // A new column is nullable or has a default.
    for (const statement of M0066.filter((s) => /ADD COLUMN/i.test(s))) {
      if (/NOT NULL/i.test(statement)) expect(statement).toMatch(/DEFAULT/i);
    }
  });

  it('uses no value it adds to an existing enum in the same transaction', () => {
    const added = M0066.flatMap((s) => {
      const match = /ALTER TYPE "public"\."\w+" ADD VALUE '(\w+)'/.exec(s);
      return match?.[1] === undefined ? [] : [match[1]];
    });
    expect(added).toContain('feature_limit');
    // A type created here (`staff_note_target`'s `decision`) can be used: only the added values can't.
    const rest = M0066.filter((s) => !/^(ALTER|CREATE) TYPE/.test(s));
    for (const value of ['content_removal', 'feature_limit', 'decision']) {
      // Only compared as text (`type::text = '…'`), which doesn't look the value up.
      for (const statement of rest.filter((s) => s.includes(`'${value}'`))) {
        expect(statement).toMatch(new RegExp(`::text (=|<>) '${value}'`));
      }
    }
  });
});

const M0068 = statements('0068_incoming_webhooks.sql');

describe('migration 0068 (incoming webhooks), applied while 0.0.22 runs', () => {
  it('bounds every lock wait and touches messages last, with a shorter wait', () => {
    expect(M0068[0]).toBe("SET LOCAL lock_timeout = '5s';");
    const shorter = M0068.indexOf("SET LOCAL lock_timeout = '1s';");
    expect(shorter).toBe(M0068.length - 2);
    const last = M0068.at(-1) ?? '';
    expect(last).toMatch(/^ALTER TABLE "messages" ADD COLUMN/);
    // Nothing else touches messages, and nothing before the short wait does.
    expect(M0068.filter((s) => s.includes('"messages"'))).toEqual([last]);
  });

  it('only adds: nullable columns without a default on messages, and new enum values unused here', () => {
    const last = M0068.at(-1) ?? '';
    expect(last).not.toMatch(/NOT NULL|DEFAULT/i);
    expect(M0068.some((s) => /\b(DROP|RENAME)\b/i.test(s))).toBe(false);
    const added = M0068.flatMap((s) => {
      const match = /ALTER TYPE "public"\."\w+" ADD VALUE '(\w+)'/.exec(s);
      return match?.[1] === undefined ? [] : [match[1]];
    });
    expect(added).toEqual(['webhook_create', 'webhook_update', 'webhook_delete', 'webhook_remove']);
    const rest = M0068.filter((s) => !s.startsWith('ALTER TYPE'));
    for (const value of added) {
      expect(rest.some((s) => s.includes(`'${value}'`))).toBe(false);
    }
  });
});

const M0069 = statements('0069_threads.sql');

describe('migration 0069 (public threads), applied while 0.0.23 runs', () => {
  it('bounds every lock wait and goes from the cold part to channels, last and shortest', () => {
    expect(M0069[0]).toBe("SET LOCAL lock_timeout = '5s';");
    const shorter = M0069.indexOf("SET LOCAL lock_timeout = '1s';");
    const shortest = M0069.indexOf("SET LOCAL lock_timeout = '500ms';");
    expect(shorter).toBeGreaterThan(0);
    expect(shortest).toBeGreaterThan(shorter);
    const hot = /"(channels|users|roles)"/;
    // Before the shorter wait, nothing touches a table every READY reads.
    for (const statement of M0069.slice(0, shorter)) expect(statement).not.toMatch(hot);
    // Then only the roles' backfill (an UPDATE: reads go on).
    const roles = M0069.slice(shorter + 1, shortest);
    expect(roles).toHaveLength(1);
    expect(roles[0]).toMatch(/^UPDATE "roles"/);
    // Last, the foreign keys and the columns of `channels`, and nothing else.
    const last = M0069.slice(shortest + 1);
    expect(last.length).toBeGreaterThan(0);
    for (const statement of last)
      expect(statement).toMatch(/^ALTER TABLE "(channels|thread_members)"/);
    // The one ACCESS EXCLUSIVE on `channels` is one statement.
    expect(last.filter((s) => s.startsWith('ALTER TABLE "channels" ADD COLUMN'))).toHaveLength(1);
  });

  it('builds no index on channels in the transaction: thread-indexes.ts does, concurrently', () => {
    expect(M0069.some((s) => /INDEX[^;]*"channels"/i.test(s))).toBe(false);
    expect(M0069.some((s) => /CONCURRENTLY/i.test(s))).toBe(false);
  });

  it('is additive and uses no value it adds to an enum', () => {
    expect(M0069.some((s) => /\b(DROP|RENAME)\b/i.test(s))).toBe(false);
    const columns = M0069.find((s) => s.startsWith('ALTER TABLE "channels" ADD COLUMN')) ?? '';
    // A NOT NULL column carries a constant default (no rewrite).
    expect(columns).toContain('"locked" boolean DEFAULT false NOT NULL');
    expect(columns).not.toMatch(/"owner_id" bigint NOT NULL|"message_count" integer NOT NULL/);
    const added = M0069.flatMap((s) => {
      const match = /ALTER TYPE "public"\."\w+" ADD VALUE '(\w+)'/.exec(s);
      return match?.[1] === undefined ? [] : [match[1]];
    });
    expect(added).toEqual(['thread', 'thread_created', 'thread_update', 'thread_delete']);
    const rest = M0069.filter((s) => !s.startsWith('ALTER TYPE'));
    for (const value of added) {
      expect(rest.some((s) => s.includes(`'${value}'`))).toBe(false);
    }
  });

  it('grants the thread bits to @everyone with SEND_MESSAGES and MANAGE_THREADS with MANAGE_MESSAGES', () => {
    const update = M0069.find((s) => s.startsWith('UPDATE "roles"')) ?? '';
    // 15 | 16 = 98304; 32 = 4294967296; SEND_MESSAGES = 2; MANAGE_MESSAGES = 4.
    expect(98304).toBe(2 ** 15 + 2 ** 16);
    expect(4294967296).toBe(2 ** 32);
    expect(update).toContain('"is_everyone" AND ("permissions" & 2) <> 0 THEN 98304');
    expect(update).toContain('("permissions" & 4) <> 0 THEN 4294967296');
  });
});

const M0071 = statements('0071_bots_and_applications.sql');

describe('migration 0071 (bots and applications), applied while 0.0.24 runs', () => {
  const hot = /"(users|roles|guilds|channel_overwrites)"/;
  const exclusive = /^ALTER TABLE "(users|roles|channel_overwrites)" ADD COLUMN/;

  it('bounds every lock wait and leaves the hot tables for the end, with a shorter wait', () => {
    expect(M0071[0]).toBe("SET LOCAL lock_timeout = '5s';");
    const shorter = M0071.indexOf("SET LOCAL lock_timeout = '1s';");
    expect(shorter).toBeGreaterThan(0);
    // Before the shorter wait, nothing touches a table everyone reads.
    for (const statement of M0071.slice(0, shorter)) expect(statement).not.toMatch(hot);
    // After it, first the foreign keys into them (reads go on), then the ACCESS EXCLUSIVE
    // column changes, one per table, `users` the very last.
    const rest = M0071.slice(shorter + 1);
    const firstExclusive = rest.findIndex((s) => exclusive.test(s));
    expect(firstExclusive).toBeGreaterThan(0);
    for (const statement of rest.slice(0, firstExclusive)) {
      expect(statement).toMatch(/^ALTER TABLE "\w+" ADD CONSTRAINT "\w+" FOREIGN KEY/);
      expect(statement).not.toMatch(/^ALTER TABLE "(users|roles|guilds|channel_overwrites)"/);
    }
    const last = rest.slice(firstExclusive);
    expect(last).toHaveLength(3);
    for (const statement of last) expect(statement).toMatch(exclusive);
    expect(last[2]).toBe('ALTER TABLE "users" ADD COLUMN "bot" boolean DEFAULT false NOT NULL;');
  });

  it('is additive: nullable columns, or a constant default, and nothing dropped or renamed', () => {
    // (`ON UPDATE no action` in the foreign keys isn't an UPDATE.)
    expect(M0071.some((s) => /\b(DROP|RENAME)\b/i.test(s) || s.startsWith('UPDATE '))).toBe(false);
    for (const statement of M0071.filter((s) =>
      /^ALTER TABLE "(roles|channel_overwrites)"/.test(s),
    ))
      expect(statement).not.toMatch(/NOT NULL|DEFAULT/);
  });

  it('uses no value it adds to an enum in the same transaction', () => {
    const added = M0071.flatMap((s) => {
      const match = /ALTER TYPE "public"\."\w+" ADD VALUE '(\w+)'/.exec(s);
      return match?.[1] === undefined ? [] : [match[1]];
    });
    expect(added).toEqual(['bot_add', 'bot_remove']);
    const rest = M0071.filter((s) => !s.startsWith('ALTER TYPE'));
    for (const value of added) expect(rest.some((s) => s.includes(`'${value}'`))).toBe(false);
  });
});

const M0072 = statements('0072_bot_staff_actions.sql');

describe('migration 0072, applied while 0.0.24 runs', () => {
  it('bounds the lock wait and only adds enum values, never touching a table', () => {
    expect(M0072[0]).toBe("SET LOCAL lock_timeout = '5s';");
    const rest = M0072.slice(1);
    for (const statement of rest) {
      expect(statement).toMatch(
        /^ALTER TYPE "public"\."(sanction_type|staff_action)" ADD VALUE '\w+';$/,
      );
    }
    expect(rest).toHaveLength(6);
  });
});

const M0073 = statements('0073_bot_beta_requests.sql');

describe('migration 0073 (bots beta requests), applied while 0.0.24 runs', () => {
  it('bounds every lock wait and leaves the foreign keys into users for the end', () => {
    expect(M0073[0]).toBe("SET LOCAL lock_timeout = '5s';");
    const shorter = M0073.indexOf("SET LOCAL lock_timeout = '1s';");
    expect(shorter).toBeGreaterThan(0);
    for (const statement of M0073.slice(0, shorter)) expect(statement).not.toMatch(/"users"/);
    const rest = M0073.slice(shorter + 1);
    expect(rest).toHaveLength(2);
    for (const statement of rest) {
      expect(statement).toMatch(
        /^ALTER TABLE "bot_beta_requests" ADD CONSTRAINT "\w+" FOREIGN KEY \("\w+"\) REFERENCES "public"\."users"/,
      );
    }
  });

  it('is additive: nothing dropped, renamed or updated, and no other table altered', () => {
    expect(M0073.some((s) => /\b(DROP|RENAME)\b/i.test(s) || s.startsWith('UPDATE '))).toBe(false);
    for (const statement of M0073.filter((s) => s.startsWith('ALTER TABLE'))) {
      expect(statement).toMatch(/^ALTER TABLE "bot_beta_requests"/);
    }
  });

  it('uses no value it adds to an existing enum in the same transaction', () => {
    const added = M0073.flatMap((s) => {
      const match = /ALTER TYPE "public"\."\w+" ADD VALUE '(\w+)'/.exec(s);
      return match?.[1] === undefined ? [] : [match[1]];
    });
    expect(added).toEqual([
      'bot_beta_request_approve',
      'bot_beta_request_reject',
      'bot_beta_request',
    ]);
    const rest = M0073.filter((s) => !s.startsWith('ALTER TYPE'));
    for (const value of added) expect(rest.some((s) => s.includes(`'${value}'`))).toBe(false);
  });
});

const M0074 = statements('0074_application_commands.sql');

describe('migration 0074 (application commands), applied while 0.0.25 runs', () => {
  const hot = /"(users|roles|guilds|channel_overwrites|applications|messages)"/;

  it('bounds every lock wait and goes from the cold part to messages, the very last', () => {
    expect(M0074[0]).toBe("SET LOCAL lock_timeout = '5s';");
    const shorter = M0074.indexOf("SET LOCAL lock_timeout = '1s';");
    expect(shorter).toBeGreaterThan(0);
    // Before the shorter wait, nothing touches a table someone else reads.
    for (const statement of M0074.slice(0, shorter)) expect(statement).not.toMatch(hot);
    const rest = M0074.slice(shorter + 1);
    // First the foreign keys from the new tables, then the two backfills, then the catalog changes.
    expect(
      rest.slice(0, 4).every((s) => /^ALTER TABLE "application_command\w*" ADD CONSTRAINT/.test(s)),
    ).toBe(true);
    expect(rest[4]).toMatch(/^UPDATE "roles"/);
    expect(rest[5]).toMatch(/^UPDATE "channel_overwrites"/);
    expect(rest.slice(6)).toEqual([
      'ALTER TABLE "applications" ADD COLUMN "verify_key" text, ADD COLUMN "signing_key_encrypted" "bytea", ADD COLUMN "interactions_endpoint_url" text;',
      'ALTER TABLE "messages" ADD COLUMN "application_id" bigint, ADD COLUMN "interaction_metadata" jsonb;',
    ]);
    // Only the last statement touches messages.
    expect(M0074.filter((s) => s.includes('"messages"'))).toEqual([M0074.at(-1)]);
  });

  it('is additive: nullable columns without a default, nothing dropped or renamed', () => {
    expect(M0074.some((s) => /\b(DROP|RENAME)\b/i.test(s))).toBe(false);
    for (const statement of M0074.filter((s) => /^ALTER TABLE "(applications|messages)"/.test(s)))
      expect(statement).not.toMatch(/NOT NULL|DEFAULT/);
  });

  it('uses no value it adds to an enum in the same transaction', () => {
    const added = M0074.flatMap((s) => {
      const match = /ALTER TYPE "public"\."\w+" ADD VALUE '(\w+)'/.exec(s);
      return match?.[1] === undefined ? [] : [match[1]];
    });
    expect(added).toEqual(['chat_input_command', 'context_menu_command']);
    const rest = M0074.filter((s) => !s.startsWith('ALTER TYPE'));
    for (const value of added) expect(rest.some((s) => s.includes(`'${value}'`))).toBe(false);
  });

  it('gives bit 17 to every @everyone and copies it from SEND_MESSAGES, or from a bot’s bit 31', () => {
    // 17 = 131072 (USE_APPLICATION_COMMANDS); SEND_MESSAGES = 2; Discord's 31 = 2147483648.
    expect(131072).toBe(2 ** 17);
    expect(2147483648).toBe(2 ** 31);
    const roles = M0074.find((s) => s.startsWith('UPDATE "roles"')) ?? '';
    expect(roles).toContain('"is_everyone" OR CASE');
    expect(roles).toContain('WHEN "compat_permissions" IS NULL THEN ("permissions" & 2) <> 0');
    expect(roles).toContain('ELSE ("compat_permissions" & 2147483648) <> 0');
    const overwrites = M0074.find((s) => s.startsWith('UPDATE "channel_overwrites"')) ?? '';
    for (const side of ['allow', 'deny']) {
      expect(overwrites).toContain(
        `CASE WHEN "compat_${side}" IS NULL THEN ("${side}" & 2) <> 0 ELSE ("compat_${side}" & 2147483648) <> 0 END`,
      );
    }
  });

  it('names its constraints within Postgres’s 63 characters', () => {
    for (const statement of M0074) {
      for (const match of statement.matchAll(/CONSTRAINT "(\w+)"/g)) {
        expect(match[1]?.length ?? 0, match[1]).toBeLessThanOrEqual(63);
      }
    }
  });
});

const M0076 = statements('0076_message_components.sql');

describe('migration 0076 (message components), applied while 0.0.26 runs', () => {
  it('only adds a nullable column without a default to `messages`, with a short lock wait', () => {
    expect(M0076).toEqual([
      "SET LOCAL lock_timeout = '1s';",
      'ALTER TABLE "messages" ADD COLUMN "components" jsonb;',
    ]);
  });
});

const M0077 = statements('0077_profile_and_privacy.sql');

describe('migration 0077 (profile and privacy), applied while 0.0.27 runs', () => {
  const short = M0077.indexOf("SET LOCAL lock_timeout = '1s';");

  it('bounds every lock wait, and the tables only after the shorter one', () => {
    expect(M0077[0]).toBe("SET LOCAL lock_timeout = '5s';");
    expect(short).toBeGreaterThan(0);
    for (const statement of M0077.slice(1, short)) {
      expect(statement).toMatch(/^(CREATE TYPE|ALTER TYPE)/);
    }
  });

  it('locks each table once: `guild_members` first with its index, `users` the very last', () => {
    const tables = M0077.slice(short + 1).map(
      (s) => /^(?:ALTER TABLE|CREATE INDEX "\w+" ON) "(\w+)"/.exec(s)?.[1],
    );
    expect(tables).toEqual([
      'guild_members',
      'guild_members',
      'applications',
      'applications',
      'attachments',
      'user_settings',
      'users',
    ]);
    // `messages` isn't touched.
    expect(M0077.some((s) => s.includes('"messages"'))).toBe(false);
  });

  it('is additive: nullable columns or constant defaults, nothing dropped, renamed or backfilled', () => {
    expect(M0077.some((s) => /\b(DROP|RENAME|UPDATE)\b/i.test(s))).toBe(false);
    for (const statement of M0077.filter((s) => s.startsWith('ALTER TABLE'))) {
      for (const column of statement.split(/,\s*ADD COLUMN/)) {
        // A NOT NULL column carries its constant default (catalog only, no rewrite).
        if (column.includes('NOT NULL')) expect(column).toMatch(/DEFAULT ('\w+'|true)/);
        expect(column).not.toMatch(/DEFAULT \w+\(/);
      }
    }
  });

  it('uses no value it adds to an enum in the same transaction', () => {
    const added = M0077.flatMap((s) => {
      const match = /ALTER TYPE "public"\."\w+" ADD VALUE '(\w+)'/.exec(s);
      return match?.[1] === undefined ? [] : [match[1]];
    });
    expect(added).toEqual([
      'application',
      'application_verification_approve',
      'application_verification_reject',
    ]);
    const rest = M0077.filter((s) => !s.startsWith('ALTER TYPE'));
    for (const value of added) expect(rest.some((s) => s.includes(`'${value}'`))).toBe(false);
  });
});
