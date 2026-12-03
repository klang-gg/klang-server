import type { ChildProcess } from 'node:child_process';

import { toCompatId } from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  BASIC_INTENTS,
  BotClient,
  GUILD_MEMBERS,
  MESSAGE_CONTENT,
  allowIdentify,
  closeHarness,
  createBot,
  createDeveloper,
  createGuild,
  freePort,
  identify,
  install,
  startBotGateway,
  type Bot,
  type Person,
  type TestServer,
} from './testing/harness.js';

/**
 * The bot gateway's handshake (docs/03, the bot gateway): HELLO, IDENTIFY with the bot's token
 * and its checks (4004, 4013, 4014, 4010, 4002, 4012, 4003), the READY and a GUILD_CREATE per
 * server in Discord's shape with compatible ids, heartbeats, and the limits.
 */
let port = 0;
let gateway: ChildProcess | null = null;
let owner: Person;
let server: TestServer;
let full: Bot;
let plain: Bot;

beforeAll(async () => {
  port = await freePort();
  gateway = await startBotGateway(port);
  owner = await createDeveloper();
  server = await createGuild(owner, 'Handshake');
  full = await createBot(owner, { guildMembers: true, messageContent: true });
  plain = await createBot(owner);
  await install(owner, full, server.id);
  await install(owner, plain, server.id);
}, 30_000);

afterAll(async () => {
  gateway?.kill('SIGKILL');
  await closeHarness();
});

const compat = (id: string): string => toCompatId(BigInt(id)).toString();

describe('the handshake', () => {
  it('says HELLO with Discord’s interval, and answers heartbeats', async () => {
    const client = new BotClient(port);
    const hello = await client.waitFor((frame) => frame.op === 10, 'HELLO');
    expect(hello.d).toEqual({ heartbeat_interval: 41250 });
    expect(hello.s).toBeNull();
    client.send(1, null);
    await client.waitFor((frame) => frame.op === 11, 'HEARTBEAT_ACK');
    client.close();
  });

  it('closes with 4004 a token that doesn’t hold, without touching anything', async () => {
    for (const token of [
      'nonsense',
      `${full.token.slice(0, -1)}x`,
      plain.token.replace(/\.[^.]+\./, '.AAAAAA.'),
    ]) {
      const client = new BotClient(port);
      await client.waitFor((frame) => frame.op === 10, 'HELLO');
      client.send(2, { token, intents: 1, properties: {} });
      expect(await client.waitClose()).toBe(4004);
    }
  });

  it('checks the intents: 4013 for an unknown bit, 4014 for a privileged one not switched on', async () => {
    const unknown = await identify(port, plain, 1 << 30);
    expect(await unknown.waitClose()).toBe(4013);
    const content = await identify(port, plain, BASIC_INTENTS | MESSAGE_CONTENT);
    expect(await content.waitClose()).toBe(4014);
    const members = await identify(port, plain, BASIC_INTENTS | GUILD_MEMBERS);
    expect(await members.waitClose()).toBe(4014);
    // Presences aren't offered yet, even switched on.
    const presences = await identify(port, full, BASIC_INTENTS | (1 << 8));
    expect(await presences.waitClose()).toBe(4014);
  });

  it('only takes the shard [0, 1] (4010), and ignores compress: true', async () => {
    const shard = await identify(port, plain, BASIC_INTENTS, { shard: [1, 2] });
    expect(await shard.waitClose()).toBe(4010);
    // What discord.py sends in every IDENTIFY: it connects as if it weren't there.
    const compressed = await identify(port, plain, BASIC_INTENTS, { compress: true });
    await compressed.waitFor((frame) => frame.t === 'READY', 'READY with compress: true');
    compressed.close();
  });

  it('refuses a wrong URL: 4012 for the version, 4002 for ETF', async () => {
    const old = new BotClient(port, '?v=8&encoding=json');
    expect(await old.waitClose()).toBe(4012);
    const etf = new BotClient(port, '?v=10&encoding=etf');
    expect(await etf.waitClose()).toBe(4002);
    // v9 is an alias of v10.
    const nine = new BotClient(port, '?v=9&encoding=json');
    await nine.waitFor((frame) => frame.op === 10, 'HELLO on v9');
    nine.close();
  });

  it('closes 4003 what comes before identifying, 4002 what isn’t JSON, 4001 an unknown op', async () => {
    const early = new BotClient(port);
    await early.waitFor((frame) => frame.op === 10, 'HELLO');
    early.send(3, { status: 'online', activities: [], afk: false, since: null });
    expect(await early.waitClose()).toBe(4003);

    const garbage = new BotClient(port);
    await garbage.waitFor((frame) => frame.op === 10, 'HELLO');
    garbage.sendRaw('{not json');
    expect(await garbage.waitClose()).toBe(4002);

    const client = await identify(port, plain, BASIC_INTENTS);
    await client.waitFor((frame) => frame.t === 'READY', 'READY');
    client.send(42, null);
    expect(await client.waitClose()).toBe(4001);
  });

  it('sends READY with the servers unavailable and then their GUILD_CREATE, with compatible ids', async () => {
    const client = await identify(port, full, BASIC_INTENTS | GUILD_MEMBERS | MESSAGE_CONTENT, {
      shard: [0, 1],
    });
    const ready = await client.waitFor((frame) => frame.t === 'READY', 'READY');
    expect(ready.op).toBe(0);
    expect(ready.s).toBe(1);
    const data = ready.d as Record<string, unknown>;
    expect(data).toMatchObject({
      v: 10,
      user: { id: full.compatId, bot: true, username: expect.any(String) as string },
      guilds: [{ id: compat(server.id), unavailable: true }],
      shard: [0, 1],
      application: { id: full.compatId, flags: (1 << 15) | (1 << 19) },
      resume_gateway_url: `ws://localhost:${String(port)}`,
    });
    expect(data['session_id']).toMatch(/^[0-9a-f]{32}$/);

    const guild = await client.waitFor((frame) => frame.t === 'GUILD_CREATE', 'GUILD_CREATE');
    expect(guild.s).toBe(2);
    const created = guild.d as Record<string, unknown> & {
      channels: { id: string; guild_id: string; type: number }[];
      roles: { id: string; managed: boolean; tags?: { bot_id: string } }[];
      members: { user: { id: string } }[];
    };
    expect(created).toMatchObject({
      id: compat(server.id),
      name: 'Handshake',
      unavailable: false,
      large: false,
      member_count: 3,
      presences: [],
      voice_states: [],
      stage_instances: [],
      guild_scheduled_events: [],
      soundboard_sounds: [],
      threads: [],
    });
    expect(typeof created['joined_at']).toBe('string');
    expect(created.channels.map((channel) => channel.id)).toContain(compat(server.general));
    for (const channel of created.channels) expect(channel.guild_id).toBe(compat(server.id));
    // @everyone goes with the guild's id, and the bot's managed role names it.
    expect(created.roles.map((role) => role.id)).toContain(compat(server.id));
    expect(created.roles.find((role) => role.tags?.bot_id === full.compatId)?.managed).toBe(true);
    // With GUILD_MEMBERS and a small server: everyone (the owner and the two bots).
    expect(created.members).toHaveLength(3);
    client.close();
  });

  it('without GUILD_MEMBERS, only itself in the members', async () => {
    const client = await identify(port, plain, BASIC_INTENTS);
    const guild = await client.waitFor((frame) => frame.t === 'GUILD_CREATE', 'GUILD_CREATE');
    const members = (guild.d as { members: { user: { id: string } }[] }).members;
    expect(members.map((member) => member.user.id)).toEqual([plain.compatId]);
    client.close();
  });

  it('a second IDENTIFY on the same connection is 4005', async () => {
    const client = await identify(port, plain, BASIC_INTENTS);
    await client.waitFor((frame) => frame.t === 'READY', 'READY');
    await allowIdentify(plain);
    client.send(2, { token: plain.token, intents: BASIC_INTENTS, properties: {} });
    expect(await client.waitClose()).toBe(4005);
  });
});

describe('the limits', () => {
  it('one IDENTIFY every 5 s per application: the second closes with 4008', async () => {
    const first = await identify(port, plain, BASIC_INTENTS);
    await first.waitFor((frame) => frame.t === 'READY', 'READY');
    const second = new BotClient(port);
    await second.waitFor((frame) => frame.op === 10, 'HELLO');
    second.send(2, { token: plain.token, intents: BASIC_INTENTS, properties: {} });
    expect(await second.waitClose()).toBe(4008);
    first.close();
  });

  it('120 frames a minute per connection, heartbeats included: past it, 4008', async () => {
    const client = new BotClient(port);
    await client.waitFor((frame) => frame.op === 10, 'HELLO');
    for (let index = 0; index < 125; index++) client.send(1, null);
    expect(await client.waitClose()).toBe(4008);
  });
});
