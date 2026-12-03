import { readFileSync } from 'node:fs';

import { toDiscordBits } from '@klang/bot-api';
import { createDatabase } from '@klang/db';
import { DiscordPermission, Permission } from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Migration 0074 (docs/02, `application_commands`; docs/04, "Comandos de apps") over rows in their
 * 0.0.25 shape, in a scratch database of its own, as migration-0069.test.ts does: the migrations
 * up to 0073 are applied, roles and overwrites are written as 0.0.25 wrote them (a bot's managed
 * role with its `compat_permissions` included), then 0074 in its own transaction, as the deploy
 * does. The scratch database is dropped at the end; the development one isn't touched.
 */
const BASE_URL = process.env['DATABASE_URL'] ?? 'postgres://klang:klang@localhost:5432/klang';
const SUFFIX = `_m0074_${Math.random().toString(36).slice(2, 8)}`;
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

const K = Permission;
const D = DiscordPermission;
const USE = K.USE_APPLICATION_COMMANDS;
const SEND = K.SEND_MESSAGES;
const VIEW = K.VIEW_CHANNEL;

const OWNER = 900000000000000001n;
const BOT = 900000000000000002n;
const QUIET_BOT = 900000000000000003n;
const GUILD = 900000000000000010n;
const CLOSED_GUILD = 900000000000000011n;
const CHANNEL = 900000000000000020n;

interface RoleRow {
  readonly id: bigint;
  readonly guild: bigint;
  readonly permissions: bigint;
  readonly everyone: boolean;
  readonly compat: bigint | null;
  readonly application?: bigint;
}

const ROLES = {
  // An @everyone that writes, and one of a server where nobody writes (P2: it gets it anyway).
  everyone: {
    id: 900000000000000100n,
    guild: GUILD,
    permissions: VIEW | SEND,
    everyone: true,
    compat: null,
  },
  closedEveryone: {
    id: 900000000000000101n,
    guild: CLOSED_GUILD,
    permissions: VIEW,
    everyone: true,
    compat: null,
  },
  writers: {
    id: 900000000000000102n,
    guild: CLOSED_GUILD,
    permissions: SEND,
    everyone: false,
    compat: null,
  },
  mods: {
    id: 900000000000000103n,
    guild: GUILD,
    permissions: K.MANAGE_MESSAGES,
    everyone: false,
    compat: null,
  },
  // Managed roles of 0.0.25: installed asking for USE_APPLICATION_COMMANDS (kept in compat), and
  // installed writing but without it.
  bot: {
    id: 900000000000000104n,
    guild: GUILD,
    permissions: VIEW | SEND,
    everyone: false,
    compat: D.USE_APPLICATION_COMMANDS | D.EMBED_LINKS,
    application: BOT,
  },
  quietBot: {
    id: 900000000000000105n,
    guild: GUILD,
    permissions: VIEW | SEND,
    everyone: false,
    compat: D.EMBED_LINKS,
    application: QUIET_BOT,
  },
} satisfies Record<string, RoleRow>;

interface OverwriteRow {
  readonly target: bigint;
  readonly allow: bigint;
  readonly deny: bigint;
  readonly compatAllow: bigint | null;
  readonly compatDeny: bigint | null;
}

/** A read-only channel: @everyone can't write, the mods can; and a bot wrote one overwrite. */
const OVERWRITES = {
  everyone: {
    target: ROLES.everyone.id,
    allow: 0n,
    deny: SEND,
    compatAllow: null,
    compatDeny: null,
  },
  mods: {
    target: ROLES.mods.id,
    allow: SEND | K.ATTACH_FILES,
    deny: 0n,
    compatAllow: null,
    compatDeny: null,
  },
  bot: {
    target: ROLES.bot.id,
    allow: SEND,
    deny: 0n,
    compatAllow: 0n,
    compatDeny: D.USE_APPLICATION_COMMANDS,
  },
} satisfies Record<string, OverwriteRow>;

/** What a bot read until 0.0.25: bit 31 synthesized from SEND_MESSAGES, or compat's. */
function readBy025(
  klang: bigint,
  compat: bigint | null,
  kind: 'permissions' | 'overwrite',
): bigint {
  const base = toDiscordBits(klang, compat, kind) & ~D.USE_APPLICATION_COMMANDS;
  if (compat !== null) return base | (compat & D.USE_APPLICATION_COMMANDS);
  return (klang & SEND) !== 0n ? base | D.USE_APPLICATION_COMMANDS : base;
}

describe('migration 0074 over rows of 0.0.25', () => {
  beforeAll(async () => {
    await admin.sql.unsafe(`CREATE DATABASE "${SCRATCH_NAME}"`);
    scratch = createDatabase(SCRATCH, { max: 1 });
    const last = journal.findIndex((entry) => entry.tag.startsWith('0074_'));
    expect(last).toBeGreaterThan(0);
    await apply(journal.slice(0, last));

    const sql = scratch.sql;
    for (const [id, name, bot] of [
      [OWNER, 'm0074owner', false],
      [BOT, 'm0074bot', true],
      [QUIET_BOT, 'm0074quiet', true],
    ] as const) {
      await sql`insert into users (id, username, display_name, email, bot)
        values (${id.toString()}, ${name}, ${name}, ${`${name}@example.com`}, ${bot})`;
    }
    for (const id of [BOT, QUIET_BOT]) {
      await sql`insert into applications (id, owner_id, name)
        values (${id.toString()}, ${OWNER.toString()}, 'Bot')`;
    }
    for (const id of [GUILD, CLOSED_GUILD]) {
      await sql`insert into guilds (id, type, name, owner_id)
        values (${id.toString()}, 'server', 'Old server', ${OWNER.toString()})`;
    }
    for (const role of Object.values(ROLES) as RoleRow[]) {
      await sql`insert into roles (id, guild_id, name, permissions, position, is_everyone,
          compat_permissions, application_id)
        values (${role.id.toString()}, ${role.guild.toString()}, 'role',
          ${role.permissions.toString()}, ${role.everyone ? 0 : 1}, ${role.everyone},
          ${role.compat === null ? null : role.compat.toString()},
          ${role.application === undefined ? null : role.application.toString()})`;
    }
    await sql`insert into channels (id, guild_id, type, name)
      values (${CHANNEL.toString()}, ${GUILD.toString()}, 'text', 'announcements')`;
    for (const ow of Object.values(OVERWRITES) as OverwriteRow[]) {
      await sql`insert into channel_overwrites (channel_id, target_id, target_type, allow, deny,
          compat_allow, compat_deny)
        values (${CHANNEL.toString()}, ${ow.target.toString()}, 'role', ${ow.allow.toString()},
          ${ow.deny.toString()}, ${ow.compatAllow === null ? null : ow.compatAllow.toString()},
          ${ow.compatDeny === null ? null : ow.compatDeny.toString()})`;
    }

    // And 0074, on its own, as the 0.0.26 deploy applies it.
    await apply(journal.slice(last, last + 1));
  }, 180_000);

  afterAll(async () => {
    await scratch.sql.end();
    await admin.sql.unsafe(`DROP DATABASE IF EXISTS "${SCRATCH_NAME}" WITH (FORCE)`);
    await admin.sql.end();
  });

  async function rolesNow(): Promise<Map<bigint, bigint>> {
    const rows = await scratch.sql<{ id: string; permissions: string }[]>`
      select id::text, permissions::text from roles order by id`;
    return new Map(rows.map((row) => [BigInt(row.id), BigInt(row.permissions)]));
  }

  it('gives USE_APPLICATION_COMMANDS to every @everyone, to who writes, and to bots that had it', async () => {
    const of = await rolesNow();
    expect(of.get(ROLES.everyone.id)).toBe(VIEW | SEND | USE);
    // P2: an @everyone that can't write gets it too.
    expect(of.get(ROLES.closedEveryone.id)).toBe(VIEW | USE);
    expect(of.get(ROLES.writers.id)).toBe(SEND | USE);
    // Who doesn't write and isn't @everyone stays as it was.
    expect(of.get(ROLES.mods.id)).toBe(K.MANAGE_MESSAGES);
    // A managed role follows its stored bit 31, not SEND_MESSAGES.
    expect(of.get(ROLES.bot.id)).toBe(VIEW | SEND | USE);
    expect(of.get(ROLES.quietBot.id)).toBe(VIEW | SEND);
  });

  it('copies it from SEND_MESSAGES on each side of the overwrites: a read-only channel stays so', async () => {
    const rows = await scratch.sql<{ target_id: string; allow: string; deny: string }[]>`
      select target_id::text, allow::text, deny::text from channel_overwrites`;
    const of = new Map(
      rows.map((row) => [BigInt(row.target_id), [BigInt(row.allow), BigInt(row.deny)]]),
    );
    expect(of.get(OVERWRITES.everyone.target)).toEqual([0n, SEND | USE]);
    expect(of.get(OVERWRITES.mods.target)).toEqual([SEND | K.ATTACH_FILES | USE, 0n]);
    // The bot's own overwrite: its compat columns decide (it denied 31, allowed nothing of it).
    expect(of.get(OVERWRITES.bot.target)).toEqual([SEND, USE]);
  });

  it('bots read the same bits as before, except an @everyone that can’t write (P2)', async () => {
    const of = await rolesNow();
    for (const [name, role] of Object.entries(ROLES) as [string, RoleRow][]) {
      const before = readBy025(role.permissions, role.compat, 'permissions');
      const after = toDiscordBits(of.get(role.id) ?? 0n, role.compat, 'permissions');
      if (role.id === ROLES.closedEveryone.id) {
        expect(after, name).toBe(before | D.USE_APPLICATION_COMMANDS);
      } else {
        expect(after, name).toBe(before);
      }
    }
    const rows = await scratch.sql<{ target_id: string; allow: string; deny: string }[]>`
      select target_id::text, allow::text, deny::text from channel_overwrites`;
    for (const ow of Object.values(OVERWRITES) as OverwriteRow[]) {
      const row = rows.find((r) => BigInt(r.target_id) === ow.target);
      expect(toDiscordBits(BigInt(row?.allow ?? '0'), ow.compatAllow, 'overwrite')).toBe(
        readBy025(ow.allow, ow.compatAllow, 'overwrite'),
      );
      expect(toDiscordBits(BigInt(row?.deny ?? '0'), ow.compatDeny, 'overwrite')).toBe(
        readBy025(ow.deny, ow.compatDeny, 'overwrite'),
      );
    }
  });

  it('a command name is unique per application, scope and type, globals included', async () => {
    const sql = scratch.sql;
    const insert = (id: number, guild: bigint | null, type: number, name: string) =>
      sql`insert into application_commands (id, application_id, guild_id, type, name, description, version)
        values (${id}, ${BOT.toString()}, ${guild === null ? null : guild.toString()}, ${type},
          ${name}, 'x', ${id})`;
    await insert(1, null, 1, 'dado');
    // Two globals with one name: NULLS NOT DISTINCT.
    await expect(insert(2, null, 1, 'dado')).rejects.toThrow(/application_commands_name_key/);
    // Another scope or another type, fine.
    await insert(3, GUILD, 1, 'dado');
    await insert(4, null, 2, 'dado');
    await expect(insert(5, GUILD, 1, 'dado')).rejects.toThrow(/application_commands_name_key/);
    const [row] = await sql<{ options: unknown; nsfw: boolean; contexts: unknown }[]>`
      select options, nsfw, contexts from application_commands where id = 1`;
    expect(row).toEqual({ options: [], nsfw: false, contexts: null });
  });

  it('per-command permissions: one row per command and target, cleared with the application', async () => {
    const sql = scratch.sql;
    const insert = (target: bigint, type: string) =>
      sql`insert into application_command_permissions
          (guild_id, command_id, application_id, target_id, target_type, allowed)
        values (${GUILD.toString()}, 3, ${BOT.toString()}, ${target.toString()}, ${type}, true)`;
    await insert(ROLES.mods.id, 'role');
    await insert(CHANNEL, 'channel');
    await expect(insert(ROLES.mods.id, 'role')).rejects.toThrow(
      /application_command_permissions_pk/,
    );
    await sql`delete from applications where id = ${QUIET_BOT.toString()}`;
    const [{ count } = { count: -1 }] = await sql<{ count: number }[]>`
      select count(*)::int as count from application_command_permissions`;
    expect(count).toBe(2);
  });

  it('applications and messages get their new columns, empty', async () => {
    const sql = scratch.sql;
    const [app] = await sql<
      {
        verify_key: string | null;
        signing_key_encrypted: Buffer | null;
        interactions_endpoint_url: string | null;
      }[]
    >`select verify_key, signing_key_encrypted, interactions_endpoint_url from applications
      where id = ${BOT.toString()}`;
    expect(app).toEqual({
      verify_key: null,
      signing_key_encrypted: null,
      interactions_endpoint_url: null,
    });
    // After the commit, the new message types can be written, with their two columns.
    const id = (BigInt(Date.now() - 1735689600000) << 22n).toString();
    await sql`insert into messages (id, channel_id, guild_id, author_id, type, content,
        application_id, interaction_metadata)
      values (${id}, ${CHANNEL.toString()}, ${GUILD.toString()}, ${BOT.toString()},
        'chat_input_command', 'Rolled a 4', ${BOT.toString()},
        ${JSON.stringify({ id: '1', type: 2, userId: OWNER.toString(), name: 'dado' })}::jsonb)`;
    const [message] = await sql<{ type: string; interaction_metadata: unknown }[]>`
      select type::text, interaction_metadata from messages where id = ${id}`;
    expect(message).toEqual({
      type: 'chat_input_command',
      interaction_metadata: { id: '1', type: 2, userId: OWNER.toString(), name: 'dado' },
    });
  });
});
