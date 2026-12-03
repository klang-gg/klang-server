import { readFileSync } from 'node:fs';

import { createDatabase } from '@klang/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Migration 0066 (docs/02, staff decisions and the 0.0.22 panel) over rows in their 0.0.21
 * shape, in a scratch database of its own: the migrations up to 0065 are applied, rows are
 * written as a 0.0.21 API wrote them, then 0066 is applied in its own transaction, as the
 * deploy does, and what it backfills and enforces is checked. The scratch database is dropped
 * at the end; the development one isn't touched.
 *
 * The SQL files are applied statement by statement (`--> statement-breakpoint`), each
 * migration batch in one transaction, like drizzle's migrator.
 */
const BASE_URL = process.env['DATABASE_URL'] ?? 'postgres://klang:klang@localhost:5432/klang';
const SUFFIX = `_m0066_${Math.random().toString(36).slice(2, 8)}`;
const SCRATCH = (() => {
  const url = new URL(BASE_URL);
  url.pathname = `${url.pathname}${SUFFIX}`;
  return url.toString();
})();
const SCRATCH_NAME = new URL(SCRATCH).pathname.slice(1);
const FOLDER = new URL('../../../packages/db/drizzle/', import.meta.url);

interface JournalEntry {
  readonly idx: number;
  readonly tag: string;
}

function statementsOf(tag: string): string[] {
  return readFileSync(new URL(`${tag}.sql`, FOLDER), 'utf8')
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter((statement) => statement.replace(/--.*$/gm, '').trim() !== '');
}

const journal = (
  JSON.parse(readFileSync(new URL('meta/_journal.json', FOLDER), 'utf8')) as {
    entries: JournalEntry[];
  }
).entries;

const admin = createDatabase(BASE_URL, { max: 1 });
let scratch: ReturnType<typeof createDatabase>;

async function apply(entries: readonly JournalEntry[]): Promise<void> {
  await scratch.sql.begin(async (tx) => {
    for (const entry of entries) {
      for (const statement of statementsOf(entry.tag)) await tx.unsafe(statement);
    }
  });
}

// Fixed ids, as a 0.0.21 API generated them (snowflakes; any distinct bigints do here).
const OWNER = 900000000000000001n;
const MEMBER = 900000000000000002n;
const GUILD = 900000000000000010n;
const R = {
  open: 900000000000000100n,
  resolved: 900000000000000101n,
  dismissed: 900000000000000102n,
  appealDismissed: 900000000000000103n,
  appealResolved: 900000000000000104n,
};
const S = {
  fromReport: 900000000000000200n,
  ownReview: 900000000000000201n,
  guild: 900000000000000202n,
};
const INVESTIGATION = 900000000000000300n;

describe('migration 0066 over rows of 0.0.21', () => {
  beforeAll(async () => {
    await admin.sql.unsafe(`CREATE DATABASE "${SCRATCH_NAME}"`);
    scratch = createDatabase(SCRATCH, { max: 1 });
    const last = journal.findIndex((entry) => entry.tag.startsWith('0066_'));
    expect(last).toBeGreaterThan(0);
    // Up to 0065: what a 0.0.21 deploy had.
    await apply(journal.slice(0, last));

    const sql = scratch.sql;
    for (const [id, name] of [
      [OWNER, 'owner'],
      [MEMBER, 'member'],
    ] as const) {
      await sql`insert into users (id, username, display_name, email)
        values (${id.toString()}, ${`m0066${name}`}, ${name}, ${`${name}@example.com`})`;
    }
    await sql`insert into guilds (id, type, name, owner_id)
      values (${GUILD.toString()}, 'server', 'Old server', ${OWNER.toString()})`;
    const report = (id: bigint, status: string, targetType: string, sanction: bigint | null) =>
      sql`insert into reports (id, reporter_id, target_type, target_user_id, sanction_id, reason,
          priority, status, resolution, resolved_at)
        values (${id.toString()}, ${OWNER.toString()}, ${targetType}, ${MEMBER.toString()},
          ${sanction?.toString() ?? null}, 'spam', 3, ${status},
          ${status === 'open' ? null : 'done'}, ${status === 'open' ? null : new Date().toISOString()})`;
    await report(R.open, 'open', 'user', null);
    await report(R.resolved, 'resolved', 'user', null);
    await report(R.dismissed, 'dismissed', 'message', null);
    await report(R.appealDismissed, 'dismissed', 'appeal', S.fromReport);
    await report(R.appealResolved, 'resolved', 'appeal', S.ownReview);
    await sql`insert into platform_sanctions (id, user_id, type, reason, report_id, created_by)
      values (${S.fromReport.toString()}, ${MEMBER.toString()}, 'warning', 'free text',
        ${R.resolved.toString()}, ${OWNER.toString()})`;
    await sql`insert into platform_sanctions (id, user_id, type, reason, created_by, expires_at)
      values (${S.ownReview.toString()}, ${MEMBER.toString()}, 'suspension', 'free text',
        ${OWNER.toString()}, now() + interval '1 day')`;
    await sql`insert into platform_sanctions (id, guild_id, type, reason, created_by)
      values (${S.guild.toString()}, ${GUILD.toString()}, 'guild_suspension', 'free text',
        ${OWNER.toString()})`;
    await sql`insert into investigations (id, staff_id, channel_id, reason, expires_at)
      values (${INVESTIGATION.toString()}, ${OWNER.toString()}, 1, 'an old investigation',
        now() + interval '1 day')`;

    // And 0066, on its own, as the 0.0.22 deploy applies it.
    await apply(journal.slice(last, last + 1));
  }, 180_000);

  afterAll(async () => {
    await scratch.sql.end();
    await admin.sql.unsafe(`DROP DATABASE IF EXISTS "${SCRATCH_NAME}" WITH (FORCE)`);
    await admin.sql.end();
  });

  it('backfills the outcome of the reports with what they meant', async () => {
    const rows = await scratch.sql<{ id: bigint; outcome: string | null; status: string }[]>`
      select id, outcome, status from reports where id >= ${R.open.toString()} order by id`;
    const outcome = new Map(rows.map((row) => [row.id, row.outcome]));
    expect(outcome.get(R.open)).toBeNull();
    expect(outcome.get(R.resolved)).toBeNull();
    expect(outcome.get(R.dismissed)).toBe('no_violation');
    expect(outcome.get(R.appealDismissed)).toBe('decision_upheld');
    expect(outcome.get(R.appealResolved)).toBe('decision_reversed');
    // The status isn't touched.
    expect(rows.map((row) => row.status)).toEqual([
      'open',
      'resolved',
      'dismissed',
      'dismissed',
      'resolved',
    ]);
  });

  it('backfills the decisions: source, recipient, treatment; no code nor notice invented', async () => {
    const rows = await scratch.sql<
      {
        id: bigint;
        source: string;
        notice_recipient_id: bigint | null;
        treatment: string;
        automated_detection: boolean;
        reason_code: string | null;
        notice: unknown;
      }[]
    >`select id, source, notice_recipient_id, treatment, automated_detection, reason_code, notice
      from platform_sanctions order by id`;
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(S.fromReport)).toMatchObject({ source: 'report' });
    expect(byId.get(S.ownReview)).toMatchObject({ source: 'staff_review' });
    expect(BigInt(byId.get(S.fromReport)?.notice_recipient_id ?? 0)).toBe(MEMBER);
    expect(BigInt(byId.get(S.ownReview)?.notice_recipient_id ?? 0)).toBe(MEMBER);
    // A server's owner back then isn't known.
    expect(byId.get(S.guild)?.notice_recipient_id).toBeNull();
    for (const row of rows) {
      expect(row).toMatchObject({
        treatment: 'standard',
        automated_detection: false,
        reason_code: null,
        notice: null,
      });
    }
  });

  it('leaves the old investigations and servers as they were', async () => {
    const [investigation] = await scratch.sql<{ channel_id: bigint | null; user_id: unknown }[]>`
      select channel_id, user_id from investigations where id = ${INVESTIGATION.toString()}`;
    expect(investigation?.user_id).toBeNull();
    expect(BigInt(investigation?.channel_id ?? 0)).toBe(1n);
    const [guild] = await scratch.sql<{ joins_paused_by_staff: boolean }[]>`
      select joins_paused_by_staff from guilds where id = ${GUILD.toString()}`;
    expect(guild?.joins_paused_by_staff).toBe(false);
  });

  it('accepts the new enum values afterwards, and its checks hold', async () => {
    const sql = scratch.sql;
    const insertDecision = (id: number, values: string) =>
      sql.unsafe(
        `insert into platform_sanctions (id, user_id, type, reason, created_by, reason_code,
          treatment, limits, expires_at, evidence_preserved, authority_notice)
         values (${(900000000000001000n + BigInt(id)).toString()}, ${MEMBER.toString()}, ${values})`,
      );
    // A feature limit with its limits and its end; a removal; a restricted one done right.
    await insertDecision(
      1,
      `'feature_limit', '', ${OWNER.toString()}, 'spam', 'standard', '{direct_messages}', now() + interval '1 day', null, null`,
    );
    await insertDecision(
      2,
      `'content_removal', '', ${OWNER.toString()}, 'spam', 'standard', null, null, null, null`,
    );
    await insertDecision(
      3,
      `'ban', '', ${OWNER.toString()}, 'child_sexual_content', 'restricted', null, null, true, 'sent'`,
    );
    // A limit without limits, or without an end: rejected.
    await expect(
      insertDecision(
        4,
        `'feature_limit', '', ${OWNER.toString()}, 'spam', 'standard', null, now() + interval '1 day', null, null`,
      ),
    ).rejects.toThrow(/platform_sanctions_limits_check/);
    await expect(
      insertDecision(
        5,
        `'feature_limit', '', ${OWNER.toString()}, 'spam', 'standard', '{reports}', null, null, null`,
      ),
    ).rejects.toThrow(/platform_sanctions_limit_expiry_check/);
    // A restricted one with a note for the person, or without its confirmations: rejected.
    await expect(
      insertDecision(
        6,
        `'ban', 'a note', ${OWNER.toString()}, 'child_sexual_content', 'restricted', null, null, true, 'sent'`,
      ),
    ).rejects.toThrow(/platform_sanctions_restricted_check/);
    await expect(
      insertDecision(
        7,
        `'ban', '', ${OWNER.toString()}, 'child_sexual_content', 'restricted', null, null, null, 'sent'`,
      ),
    ).rejects.toThrow(/platform_sanctions_restricted_check/);
    // A code that isn't one.
    await expect(
      insertDecision(
        8,
        `'warning', '', ${OWNER.toString()}, 'Other!', 'standard', null, null, null, null`,
      ),
    ).rejects.toThrow(/platform_sanctions_reason_code_check/);
    // `source = 'report'` needs its report.
    await expect(
      sql`insert into platform_sanctions (id, user_id, type, reason, created_by, source)
        values (900000000000001009, ${MEMBER.toString()}, 'warning', '', ${OWNER.toString()}, 'report')`,
    ).rejects.toThrow(/platform_sanctions_source_check/);

    // The new values of the other enums too.
    await sql`insert into notifications (id, user_id, type) values
      (900000000000002000, ${MEMBER.toString()}, 'decision')`;
    await sql`insert into staff_audit_logs (id, staff_id, action) values
      (900000000000003000, ${OWNER.toString()}, 'platform_banner_create')`;
    // A duplicate needs its original, and only a duplicate has one.
    await expect(
      sql`update reports set outcome = 'duplicate' where id = ${R.open.toString()}`,
    ).rejects.toThrow(/reports_duplicate_check/);
    await sql`update reports set outcome = 'duplicate', duplicate_of = ${R.resolved.toString()}
      where id = ${R.open.toString()}`;
    // A legal hold carries its reason.
    await expect(
      sql`update reports set legal_hold_until = now() + interval '1 year' where id = ${R.resolved.toString()}`,
    ).rejects.toThrow(/reports_legal_hold_check/);
    // An investigation is on a conversation or on an account: one of the two.
    await expect(
      sql`insert into investigations (id, staff_id, channel_id, user_id, reason, expires_at)
        values (900000000000000301, ${OWNER.toString()}, 1, ${MEMBER.toString()}, 'both', now())`,
    ).rejects.toThrow(/investigations_target_check/);
    await sql`insert into investigations (id, staff_id, user_id, reason, expires_at)
      values (900000000000000302, ${OWNER.toString()}, ${MEMBER.toString()}, 'an account', now())`;
    // A banner: English, and 14 days at most.
    await expect(
      sql`insert into platform_banners (id, text, starts_at, ends_at, created_by)
        values (900000000000004000, '{"es":"hola"}', now(), now() + interval '1 day', 1)`,
    ).rejects.toThrow(/platform_banners_text_check/);
    await expect(
      sql`insert into platform_banners (id, text, starts_at, ends_at, created_by)
        values (900000000000004001, '{"en":"hi"}', now(), now() + interval '15 days', 1)`,
    ).rejects.toThrow(/platform_banners_window_check/);
  });

  it('keeps the internal notes append-only: no update, no delete of a live one', async () => {
    const sql = scratch.sql;
    await sql`insert into staff_notes (id, staff_id, target_type, target_id, body, expires_at)
      values (900000000000005000, 1, 'decision', 1, 'a live note', now() + interval '1 year')`;
    await sql`insert into staff_notes (id, staff_id, target_type, target_id, body, created_at, expires_at)
      values (900000000000005001, 1, 'report', 1, 'an expired note', now() - interval '2 years',
        now() - interval '1 year')`;
    await expect(
      sql`update staff_notes set body = 'changed' where id = 900000000000005000`,
    ).rejects.toThrow(/append-only/);
    await expect(sql`delete from staff_notes where id = 900000000000005000`).rejects.toThrow(
      /append-only/,
    );
    await expect(sql`truncate staff_notes`).rejects.toThrow(/append-only/);
    // The expired one can go: that's the API's cleanup.
    await sql`delete from staff_notes where id = 900000000000005001`;
    const left = await sql<{ id: bigint }[]>`select id from staff_notes order by id`;
    expect(left.map((row) => row.id)).toEqual([900000000000005000n]);
    // A note longer than a year, or empty: rejected.
    await expect(
      sql`insert into staff_notes (id, staff_id, target_type, target_id, body, expires_at)
        values (900000000000005002, 1, 'report', 1, 'too long', now() + interval '400 days')`,
    ).rejects.toThrow(/staff_notes_expiry_check/);
    await expect(
      sql`insert into staff_notes (id, staff_id, target_type, target_id, body, expires_at)
        values (900000000000005003, 1, 'report', 1, '', now() + interval '1 day')`,
    ).rejects.toThrow(/staff_notes_body_check/);
  });

  it('swaps the audit log index for one with `id`, under the same name', async () => {
    const [index] = await scratch.sql<{ indexdef: string }[]>`
      select indexdef from pg_indexes where indexname = 'staff_audit_logs_target_idx'`;
    expect(index?.indexdef).toMatch(/\(target_type, target_id, id\)/);
    const [temporary] = await scratch.sql<{ n: number }[]>`
      select count(*)::int as n from pg_indexes where indexname = 'staff_audit_logs_target_id_idx'`;
    expect(temporary?.n).toBe(0);
  });
});
