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
 * Moderation events to bots (Klang 0.0.25, U19; docs/03, the bot gateway): `GUILD_BAN_ADD` and
 * `GUILD_BAN_REMOVE` with `GUILD_MODERATION`, only to bots that can ban (the API publishes them
 * on the moderators' own channels, or on the server's when `@everyone` can ban); the
 * `GUILD_MEMBER_UPDATE` of a timeout and of a role given by a bot; and `MESSAGE_DELETE_BULK`.
 */
const GUILD_MODERATION = 1 << 2;
/** Discord's VIEW_CHANNEL, SEND_MESSAGES, READ_MESSAGE_HISTORY, and the moderation ones. */
const MODERATOR_PERMISSIONS = String(
  (1n << 10n) |
    (1n << 11n) |
    (1n << 16n) |
    (1n << 2n) | // BAN_MEMBERS
    (1n << 13n) | // MANAGE_MESSAGES
    (1n << 28n) | // MANAGE_ROLES
    (1n << 40n), // MODERATE_MEMBERS
);

let port = 0;
let gateway: ChildProcess | null = null;
let owner: Person;
let server: TestServer;
let invite = '';
/** Can ban, with GUILD_MODERATION and GUILD_MEMBERS. */
let moderator: Bot;
/** Can ban, without GUILD_MODERATION. */
let quiet: Bot;
/** GUILD_MODERATION, but can't ban. */
let plain: Bot;
/** GUILD_MODERATION and VIEW_AUDIT_LOG, as a logging bot: it learns of bans, it can't ban. */
let auditor: Bot;
let auditorClient: BotClient;
let moderatorClient: BotClient;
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
  return response.status;
}

async function joined(): Promise<Person> {
  const person = await createPerson();
  const entered = await as(person)('POST', `/api/v1/invites/${invite}`);
  expect(entered.status).toBe(200);
  return person;
}

function banOf(type: string, userId: string): (frame: Frame) => boolean {
  return (frame) =>
    frame.t === type && (frame.d as { user?: { id?: string } }).user?.id === compat(userId);
}

beforeAll(async () => {
  port = await freePort();
  gateway = await startBotGateway(port);
  owner = await createDeveloper();
  server = await createGuild(owner, 'Moderation');
  invite = String(
    (await as(owner)('POST', `/api/v1/channels/${server.general}/invites`, {})).body['code'],
  );
  moderator = await createBot(owner, { guildMembers: true });
  quiet = await createBot(owner);
  plain = await createBot(owner);
  auditor = await createBot(owner);
  await install(owner, moderator, server.id, MODERATOR_PERMISSIONS);
  await install(owner, quiet, server.id, MODERATOR_PERMISSIONS);
  await install(owner, plain, server.id);
  // VIEW_CHANNEL, SEND_MESSAGES, READ_MESSAGE_HISTORY and VIEW_AUDIT_LOG.
  await install(
    owner,
    auditor,
    server.id,
    String((1n << 10n) | (1n << 11n) | (1n << 16n) | (1n << 7n)),
  );
  moderatorClient = await identify(
    port,
    moderator,
    BASIC_INTENTS | GUILD_MODERATION | GUILD_MEMBERS,
  );
  quietClient = await identify(port, quiet, BASIC_INTENTS);
  plainClient = await identify(port, plain, BASIC_INTENTS | GUILD_MODERATION);
  auditorClient = await identify(port, auditor, BASIC_INTENTS | GUILD_MODERATION);
  for (const client of [moderatorClient, quietClient, plainClient, auditorClient]) {
    await client.waitFor((frame) => frame.t === 'GUILD_CREATE', 'GUILD_CREATE');
  }
}, 40_000);

afterAll(async () => {
  moderatorClient.close();
  quietClient.close();
  plainClient.close();
  auditorClient.close();
  gateway?.kill('SIGKILL');
  await closeHarness();
});

describe('bans', () => {
  it('GUILD_BAN_ADD and GUILD_BAN_REMOVE with the user, only with GUILD_MODERATION and BAN_MEMBERS or VIEW_AUDIT_LOG', async () => {
    const luis = await joined();
    expect((await as(owner)('PUT', `/api/v1/guilds/${server.id}/bans/${luis.id}`, {})).status).toBe(
      204,
    );
    const added = await moderatorClient.waitFor(banOf('GUILD_BAN_ADD', luis.id), 'GUILD_BAN_ADD');
    expect(added.d).toMatchObject({
      guild_id: compat(server.id),
      user: { id: compat(luis.id), username: expect.any(String) as string, discriminator: '0' },
    });
    expect(Object.keys(added.d as object).sort()).toEqual(['guild_id', 'user']);
    // Whoever reads the audit log learns of it too (it's written there anyway).
    await auditorClient.waitFor(banOf('GUILD_BAN_ADD', luis.id), 'auditor GUILD_BAN_ADD');
    expect(await quietClient.arrives(banOf('GUILD_BAN_ADD', luis.id))).toBe(false);
    expect(await plainClient.arrives(banOf('GUILD_BAN_ADD', luis.id), 50)).toBe(false);

    expect((await as(owner)('DELETE', `/api/v1/guilds/${server.id}/bans/${luis.id}`)).status).toBe(
      204,
    );
    const removed = await moderatorClient.waitFor(
      banOf('GUILD_BAN_REMOVE', luis.id),
      'GUILD_BAN_REMOVE',
    );
    expect(removed.d).toMatchObject({ guild_id: compat(server.id), user: { id: compat(luis.id) } });
  });

  it('a ban by the bot itself, through /api/v10, reaches it too', async () => {
    const carla = await joined();
    expect(
      await botCall(moderator, 'PUT', `/guilds/${compat(server.id)}/bans/${compat(carla.id)}`, {}),
    ).toBe(204);
    await moderatorClient.waitFor(banOf('GUILD_BAN_ADD', carla.id), 'own GUILD_BAN_ADD');
  });

  it('when @everyone can ban, it goes on the server’s channel and every bot with the intent gets it', async () => {
    const patched = await as(owner)(
      'PATCH',
      `/api/v1/guilds/${server.id}/roles/${server.everyone}`,
      {
        permissions: String(
          Permission.VIEW_CHANNEL | Permission.SEND_MESSAGES | Permission.BAN_MEMBERS,
        ),
      },
    );
    expect(patched.status).toBe(200);
    try {
      const dani = await joined();
      expect(
        (await as(owner)('PUT', `/api/v1/guilds/${server.id}/bans/${dani.id}`, {})).status,
      ).toBe(204);
      await plainClient.waitFor(banOf('GUILD_BAN_ADD', dani.id), 'plain GUILD_BAN_ADD');
      await moderatorClient.waitFor(banOf('GUILD_BAN_ADD', dani.id), 'moderator GUILD_BAN_ADD');
      expect(await quietClient.arrives(banOf('GUILD_BAN_ADD', dani.id))).toBe(false);
    } finally {
      await as(owner)('PATCH', `/api/v1/guilds/${server.id}/roles/${server.everyone}`, {
        permissions: String(Permission.VIEW_CHANNEL | Permission.SEND_MESSAGES),
      });
    }
  });
});

describe('members and messages', () => {
  it('a timeout and a role given through /api/v10: GUILD_MEMBER_UPDATE', async () => {
    const eva = await joined();
    const until = new Date(Date.now() + 5 * 60_000).toISOString();
    expect(
      await botCall(moderator, 'PATCH', `/guilds/${compat(server.id)}/members/${compat(eva.id)}`, {
        communication_disabled_until: until,
      }),
    ).toBe(200);
    const timed = await moderatorClient.waitFor(
      (frame) =>
        frame.t === 'GUILD_MEMBER_UPDATE' &&
        (frame.d as { user: { id: string } }).user.id === compat(eva.id) &&
        (frame.d as { communication_disabled_until: string | null })
          .communication_disabled_until !== null,
      'timeout GUILD_MEMBER_UPDATE',
    );
    expect(
      Date.parse(
        (timed.d as { communication_disabled_until: string }).communication_disabled_until,
      ),
    ).toBe(Date.parse(until));

    const role = String(
      (await as(owner)('POST', `/api/v1/guilds/${server.id}/roles`, { name: 'Member' })).body['id'],
    );
    expect(
      await botCall(
        moderator,
        'PUT',
        `/guilds/${compat(server.id)}/members/${compat(eva.id)}/roles/${compat(role)}`,
      ),
    ).toBe(204);
    await moderatorClient.waitFor(
      (frame) =>
        frame.t === 'GUILD_MEMBER_UPDATE' &&
        (frame.d as { roles: string[] }).roles.includes(compat(role)),
      'role GUILD_MEMBER_UPDATE',
    );
  });

  it('a bulk delete: one MESSAGE_DELETE_BULK with the compatible ids', async () => {
    const ids: string[] = [];
    for (const content of ['one', 'two', 'three']) {
      const sent = await as(owner)('POST', `/api/v1/channels/${server.general}/messages`, {
        content,
      });
      ids.push(String(sent.body['id']));
    }
    expect(
      await botCall(moderator, 'POST', `/channels/${compat(server.general)}/messages/bulk-delete`, {
        messages: ids.map(compat),
      }),
    ).toBe(204);
    for (const client of [moderatorClient, plainClient]) {
      const bulk = await client.waitFor(
        (frame) =>
          frame.t === 'MESSAGE_DELETE_BULK' &&
          (frame.d as { ids: string[] }).ids.includes(compat(ids[0] ?? '')),
        'MESSAGE_DELETE_BULK',
      );
      expect(bulk.d).toEqual({
        ids: ids.map(compat),
        channel_id: compat(server.general),
        guild_id: compat(server.id),
      });
    }
  });
});
