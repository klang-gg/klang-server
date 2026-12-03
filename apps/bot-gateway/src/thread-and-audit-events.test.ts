import type { ChildProcess } from 'node:child_process';

import { Permission, toCompatId } from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  API,
  BASIC_INTENTS,
  GUILD_MEMBERS,
  as,
  closeHarness,
  createBot,
  createDeveloper,
  createGuild,
  createPerson,
  freePort,
  identify,
  install,
  startBotGateway,
  type Bot,
  type BotClient,
  type Frame,
  type Person,
  type TestServer,
} from './testing/harness.js';

/**
 * The bot gateway's events of Klang 0.0.28 (U6; docs/03, the bot gateway): who gets them.
 *
 * - `GUILD_AUDIT_LOG_ENTRY_CREATE`: only bots that can read the log (`VIEW_AUDIT_LOG`) and asked
 *   for `GUILD_MODERATION`, with Discord's numbers and the `X-Audit-Log-Reason`.
 * - `WEBHOOKS_UPDATE`: with `GUILD_WEBHOOKS`, the channel where they changed.
 * - `THREAD_MEMBERS_UPDATE`: someone else's joins and leaves with `GUILD_MEMBERS`; the bot's own
 *   always.
 * - `THREAD_LIST_SYNC`: the active threads of a channel the bot has just come to see.
 */
const GUILD_MODERATION = 1 << 2;
const GUILD_WEBHOOKS = 1 << 5;
const VIEW_AUDIT_LOG = 1n << 7n;
const MANAGE_WEBHOOKS = 1n << 29n;
/** Discord's VIEW_CHANNEL, SEND_MESSAGES and READ_MESSAGE_HISTORY. */
const BASIC = (1n << 10n) | (1n << 11n) | (1n << 16n);

let port = 0;
let gateway: ChildProcess | null = null;
let owner: Person;
let server: TestServer;
let invite = '';
/** Reads the log and manages webhooks; GUILD_MODERATION, GUILD_WEBHOOKS and GUILD_MEMBERS. */
let logger: Bot;
/** Reads the log too, without any of those intents. */
let quiet: Bot;
/** GUILD_MODERATION without VIEW_AUDIT_LOG; no GUILD_MEMBERS. */
let plain: Bot;
let loggerClient: BotClient;
let quietClient: BotClient;
let plainClient: BotClient;

const compat = (id: string): string => toCompatId(BigInt(id)).toString();

async function botCall(bot: Bot, method: string, path: string, body?: unknown, reason?: string) {
  const response = await fetch(`${API}/api/v10${path}`, {
    method,
    headers: {
      authorization: `Bot ${bot.token}`,
      ...(reason === undefined ? {} : { 'x-audit-log-reason': reason }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: (text === '' ? {} : JSON.parse(text)) as Record<string, unknown>,
  };
}

async function joined(): Promise<Person> {
  const person = await createPerson();
  const entered = await as(person)('POST', `/api/v1/invites/${invite}`);
  expect(entered.status).toBe(200);
  return person;
}

function auditEntry(actionType: number, targetId: string): (frame: Frame) => boolean {
  return (frame) =>
    frame.t === 'GUILD_AUDIT_LOG_ENTRY_CREATE' &&
    (frame.d as { action_type?: number }).action_type === actionType &&
    (frame.d as { target_id?: string }).target_id === compat(targetId);
}

function threadMembers(threadId: string): (frame: Frame) => boolean {
  return (frame) =>
    frame.t === 'THREAD_MEMBERS_UPDATE' && (frame.d as { id?: string }).id === compat(threadId);
}

async function newThread(channelId: string, name: string): Promise<string> {
  const created = await as(owner)('POST', `/api/v1/channels/${channelId}/threads`, { name });
  expect(created.status).toBe(201);
  return String(created.body['id']);
}

beforeAll(async () => {
  port = await freePort();
  gateway = await startBotGateway(port);
  owner = await createDeveloper();
  server = await createGuild(owner, 'Events of 0.0.28');
  invite = String(
    (await as(owner)('POST', `/api/v1/channels/${server.general}/invites`, {})).body['code'],
  );
  logger = await createBot(owner, { guildMembers: true });
  quiet = await createBot(owner);
  plain = await createBot(owner);
  await install(owner, logger, server.id, String(BASIC | VIEW_AUDIT_LOG | MANAGE_WEBHOOKS));
  await install(owner, quiet, server.id, String(BASIC | VIEW_AUDIT_LOG));
  await install(owner, plain, server.id);
  loggerClient = await identify(
    port,
    logger,
    BASIC_INTENTS | GUILD_MODERATION | GUILD_WEBHOOKS | GUILD_MEMBERS,
  );
  quietClient = await identify(port, quiet, BASIC_INTENTS);
  plainClient = await identify(port, plain, BASIC_INTENTS | GUILD_MODERATION | GUILD_WEBHOOKS);
  for (const client of [loggerClient, quietClient, plainClient]) {
    await client.waitFor((frame) => frame.t === 'GUILD_CREATE', 'GUILD_CREATE');
  }
}, 40_000);

afterAll(async () => {
  loggerClient.close();
  quietClient.close();
  plainClient.close();
  gateway?.kill('SIGKILL');
  await closeHarness();
});

describe('GUILD_AUDIT_LOG_ENTRY_CREATE', () => {
  it('a person’s action: Discord’s entry, only with VIEW_AUDIT_LOG and GUILD_MODERATION', async () => {
    const role = await as(owner)('POST', `/api/v1/guilds/${server.id}/roles`, { name: 'Logged' });
    expect(role.status).toBe(201);
    const roleId = String(role.body['id']);
    const entry = await loggerClient.waitFor(auditEntry(30, roleId), 'role_create entry');
    expect(entry.d).toMatchObject({
      guild_id: compat(server.id),
      user_id: compat(owner.id),
      target_id: compat(roleId),
      action_type: 30,
    });
    expect((entry.d as { id: string }).id).toMatch(/^\d+$/);
    // It reads the log, but didn't ask for GUILD_MODERATION.
    expect(await quietClient.arrives(auditEntry(30, roleId))).toBe(false);
    // It asked for it, but can't read the log.
    expect(await plainClient.arrives(auditEntry(30, roleId), 50)).toBe(false);
  });

  it('a bot’s action with X-Audit-Log-Reason: the reason in the entry', async () => {
    const created = await botCall(
      logger,
      'POST',
      `/channels/${compat(server.general)}/webhooks`,
      { name: 'Audited' },
      'for the changelog',
    );
    expect(created.status).toBe(200);
    const hookId = String(created.body['id']);
    const entry = await loggerClient.waitFor(
      (frame) =>
        frame.t === 'GUILD_AUDIT_LOG_ENTRY_CREATE' &&
        (frame.d as { action_type?: number }).action_type === 50 &&
        (frame.d as { target_id?: string }).target_id === hookId,
      'webhook_create entry',
    );
    expect(entry.d).toMatchObject({
      user_id: logger.compatId,
      reason: 'for the changelog',
      guild_id: compat(server.id),
    });
  });

  it('actions Discord has no number for don’t go out (pausing and resuming the joins)', async () => {
    const before = loggerClient.dispatches('GUILD_AUDIT_LOG_ENTRY_CREATE').length;
    const route = `/api/v1/guilds/${server.id}/join-pause`;
    expect((await as(owner)('PUT', route, { durationSeconds: 3600 })).status).toBe(200);
    expect((await as(owner)('DELETE', route)).status).toBeLessThan(300);
    // A mapped one after them, as a marker: only it arrives.
    const role = await as(owner)('POST', `/api/v1/guilds/${server.id}/roles`, { name: 'Marker' });
    await loggerClient.waitFor(auditEntry(30, String(role.body['id'])), 'marker entry');
    expect(loggerClient.dispatches('GUILD_AUDIT_LOG_ENTRY_CREATE')).toHaveLength(before + 1);
  });
});

describe('WEBHOOKS_UPDATE', () => {
  it('with GUILD_WEBHOOKS: where they changed; without the intent, nothing', async () => {
    const hook = await as(owner)('POST', `/api/v1/channels/${server.general}/webhooks`, {
      name: 'Watched',
    });
    expect(hook.status).toBe(201);
    const isUpdate = (frame: Frame) =>
      frame.t === 'WEBHOOKS_UPDATE' &&
      (frame.d as { channel_id?: string }).channel_id === compat(server.general);
    const update = await loggerClient.waitFor(isUpdate, 'WEBHOOKS_UPDATE');
    expect(update.d).toEqual({
      guild_id: compat(server.id),
      channel_id: compat(server.general),
    });
    await plainClient.waitFor(isUpdate, 'plain WEBHOOKS_UPDATE');
    expect(await quietClient.arrives(isUpdate)).toBe(false);
  });
});

describe('THREAD_MEMBERS_UPDATE', () => {
  it('someone else follows and unfollows: with GUILD_MEMBERS only', async () => {
    const thread = await newThread(server.general, 'Followed');
    const ines = await joined();
    expect((await as(ines)('PUT', `/api/v1/channels/${thread}/members/@me`)).status).toBe(204);
    const added = await loggerClient.waitFor(
      (frame) =>
        threadMembers(thread)(frame) &&
        (frame.d as { added_members?: { user_id: string }[] }).added_members?.[0]?.user_id ===
          compat(ines.id),
      'added THREAD_MEMBERS_UPDATE',
    );
    expect(added.d).toMatchObject({
      id: compat(thread),
      guild_id: compat(server.id),
      member_count: 2,
      added_members: [
        {
          id: compat(thread),
          user_id: compat(ines.id),
          flags: 0,
          join_timestamp: expect.any(String) as string,
          member: { user: { id: compat(ines.id) } },
        },
      ],
    });
    expect(added.d).not.toHaveProperty('removed_member_ids');
    expect(await plainClient.arrives(threadMembers(thread))).toBe(false);

    expect((await as(ines)('DELETE', `/api/v1/channels/${thread}/members/@me`)).status).toBe(204);
    const removed = await loggerClient.waitFor(
      (frame) =>
        threadMembers(thread)(frame) &&
        (frame.d as { removed_member_ids?: string[] }).removed_member_ids?.[0] === compat(ines.id),
      'removed THREAD_MEMBERS_UPDATE',
    );
    expect(removed.d).toMatchObject({ member_count: 1 });
    expect(removed.d).not.toHaveProperty('added_members');
  });

  it('the bot joins and leaves through /api/v10: it gets its own without GUILD_MEMBERS', async () => {
    const thread = await newThread(server.general, 'Bot joins');
    expect(
      (await botCall(plain, 'PUT', `/channels/${compat(thread)}/thread-members/@me`)).status,
    ).toBe(204);
    const own = await plainClient.waitFor(threadMembers(thread), 'own THREAD_MEMBERS_UPDATE');
    expect(own.d).toMatchObject({
      added_members: [{ user_id: plain.compatId }],
      member_count: 2,
    });
    // The logger sees someone else join.
    await loggerClient.waitFor(threadMembers(thread), 'logger sees the bot join');
    expect(
      (await botCall(plain, 'DELETE', `/channels/${compat(thread)}/thread-members/%40me`)).status,
    ).toBe(204);
    await plainClient.waitFor(
      (frame) =>
        threadMembers(thread)(frame) &&
        (frame.d as { removed_member_ids?: string[] }).removed_member_ids?.[0] === plain.compatId,
      'own leave',
    );
  });

  it('writing in a thread follows it: the author’s join goes out too', async () => {
    const thread = await newThread(server.general, 'Writers');
    const juan = await joined();
    expect(
      (await as(juan)('POST', `/api/v1/channels/${thread}/messages`, { content: 'hi' })).status,
    ).toBe(201);
    await loggerClient.waitFor(
      (frame) =>
        threadMembers(thread)(frame) &&
        (frame.d as { added_members?: { user_id: string }[] }).added_members?.some(
          (member) => member.user_id === compat(juan.id),
        ) === true,
      'writer joins',
    );
  });
});

describe('THREAD_LIST_SYNC', () => {
  it('a channel the bot comes to see: its CHANNEL_CREATE, then its active threads', async () => {
    const created = await as(owner)('POST', `/api/v1/guilds/${server.id}/channels`, {
      type: 'text',
      name: 'staff-only',
    });
    expect(created.status).toBe(201);
    const channel = String(created.body['id']);
    expect(
      (
        await as(owner)('PUT', `/api/v1/channels/${channel}/permissions/${server.everyone}`, {
          targetType: 'role',
          allow: '0',
          deny: Permission.VIEW_CHANNEL.toString(),
        })
      ).status,
    ).toBe(204);
    const thread = await newThread(channel, 'Hidden plans');
    // The plain bot doesn't see it yet: its threads didn't reach it.
    expect(
      await plainClient.arrives(
        (frame) =>
          frame.t === 'THREAD_CREATE' && (frame.d as { id?: string }).id === compat(thread),
      ),
    ).toBe(false);

    expect(
      (
        await as(owner)('PUT', `/api/v1/channels/${channel}/permissions/${plain.id}`, {
          targetType: 'member',
          allow: Permission.VIEW_CHANNEL.toString(),
          deny: '0',
        })
      ).status,
    ).toBe(204);
    const sync = await plainClient.waitFor(
      (frame) =>
        frame.t === 'THREAD_LIST_SYNC' &&
        (frame.d as { channel_ids?: string[] }).channel_ids?.includes(compat(channel)) === true,
      'THREAD_LIST_SYNC',
    );
    expect(sync.d).toMatchObject({
      guild_id: compat(server.id),
      channel_ids: [compat(channel)],
      threads: [{ id: compat(thread), parent_id: compat(channel), type: 11 }],
      members: [],
    });
    const channelCreate = plainClient.frames.find(
      (frame) =>
        frame.t === 'CHANNEL_CREATE' && (frame.d as { id?: string }).id === compat(channel),
    );
    expect(channelCreate).toBeDefined();
    expect(channelCreate?.s ?? 0).toBeLessThan(sync.s ?? 0);

    // A channel created where it sees it has no threads: no sync.
    const fresh = await as(owner)('POST', `/api/v1/guilds/${server.id}/channels`, {
      type: 'text',
      name: 'fresh',
    });
    const freshId = String(fresh.body['id']);
    await plainClient.waitFor(
      (frame) =>
        frame.t === 'CHANNEL_CREATE' && (frame.d as { id?: string }).id === compat(freshId),
      'fresh CHANNEL_CREATE',
    );
    expect(
      await plainClient.arrives(
        (frame) =>
          frame.t === 'THREAD_LIST_SYNC' &&
          (frame.d as { channel_ids?: string[] }).channel_ids?.includes(compat(freshId)) === true,
      ),
    ).toBe(false);
  });
});
