import type { ChildProcess } from 'node:child_process';

import { Permission, toCompatId } from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  BASIC_INTENTS,
  GUILD_MEMBERS,
  MESSAGE_CONTENT,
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
 * The fanout to bots (docs/03, the bot gateway, events): messages with and without
 * `MESSAGE_CONTENT`, what a bot doesn't see (private channels and their threads), the view diff
 * (`CHANNEL_*`, `GUILD_ROLE_*`), members, installing and removing.
 */
let port = 0;
let gateway: ChildProcess | null = null;
let owner: Person;
let server: TestServer;
/** With MESSAGE_CONTENT and GUILD_MEMBERS. */
let reader: Bot;
/** Without the privileged intents. */
let blind: Bot;
let readerClient: BotClient;
let blindClient: BotClient;

const compat = (id: string): string => toCompatId(BigInt(id)).toString();

beforeAll(async () => {
  port = await freePort();
  gateway = await startBotGateway(port);
  owner = await createDeveloper();
  server = await createGuild(owner, 'Fanout');
  reader = await createBot(owner, { guildMembers: true, messageContent: true });
  blind = await createBot(owner);
  await install(owner, reader, server.id);
  await install(owner, blind, server.id);
  readerClient = await identify(port, reader, BASIC_INTENTS | GUILD_MEMBERS | MESSAGE_CONTENT);
  blindClient = await identify(port, blind, BASIC_INTENTS);
  await readerClient.waitFor((frame) => frame.t === 'GUILD_CREATE', 'reader GUILD_CREATE');
  await blindClient.waitFor((frame) => frame.t === 'GUILD_CREATE', 'blind GUILD_CREATE');
}, 40_000);

afterAll(async () => {
  readerClient.close();
  blindClient.close();
  gateway?.kill('SIGKILL');
  await closeHarness();
});

async function post(channelId: string, content: string): Promise<string> {
  const sent = await as(owner)('POST', `/api/v1/channels/${channelId}/messages`, { content });
  expect(sent.status).toBe(201);
  return String(sent.body['id']);
}

function messageWith(id: string): (frame: Frame) => boolean {
  return (frame) => frame.t === 'MESSAGE_CREATE' && (frame.d as { id: string }).id === compat(id);
}

describe('messages', () => {
  it('MESSAGE_CREATE in Discord’s shape, with the content only for MESSAGE_CONTENT', async () => {
    const id = await post(server.general, 'hello bots');
    const full = (await readerClient.waitFor(messageWith(id), 'reader MESSAGE_CREATE')).d as Record<
      string,
      unknown
    >;
    expect(full).toMatchObject({
      id: compat(id),
      channel_id: compat(server.general),
      guild_id: compat(server.id),
      content: 'hello bots',
      author: { id: compat(owner.id) },
      member: { roles: [], joined_at: expect.any(String) as string },
      channel_type: 0,
      type: 0,
    });
    const emptied = (await blindClient.waitFor(messageWith(id), 'blind MESSAGE_CREATE')).d as {
      content: string;
      embeds: unknown[];
    };
    expect(emptied.content).toBe('');
    expect(emptied.embeds).toEqual([]);
  });

  it('without MESSAGE_CONTENT, a message that mentions the bot keeps its content', async () => {
    const id = await post(server.general, `hey <@${blind.id}> ping`);
    const message = (await blindClient.waitFor(messageWith(id), 'mention')).d as {
      content: string;
      mentions: { id: string }[];
    };
    expect(message.content).toBe(`hey <@${blind.compatId}> ping`);
    expect(message.mentions.map((user) => user.id)).toEqual([blind.compatId]);
  });

  it('MESSAGE_UPDATE and MESSAGE_DELETE', async () => {
    const id = await post(server.general, 'to edit');
    await readerClient.waitFor(messageWith(id), 'created');
    await as(owner)('PATCH', `/api/v1/channels/${server.general}/messages/${id}`, {
      content: 'edited',
    });
    const updated = await readerClient.waitFor(
      (frame) => frame.t === 'MESSAGE_UPDATE' && (frame.d as { id: string }).id === compat(id),
      'MESSAGE_UPDATE',
    );
    expect((updated.d as { content: string }).content).toBe('edited');
    await as(owner)('DELETE', `/api/v1/channels/${server.general}/messages/${id}`);
    const deleted = await readerClient.waitFor(
      (frame) => frame.t === 'MESSAGE_DELETE' && (frame.d as { id: string }).id === compat(id),
      'MESSAGE_DELETE',
    );
    expect(deleted.d).toEqual({
      id: compat(id),
      channel_id: compat(server.general),
      guild_id: compat(server.id),
    });
  });

  it('reactions, with the intent', async () => {
    const id = await post(server.general, 'react to me');
    await as(owner)(
      'PUT',
      `/api/v1/channels/${server.general}/messages/${id}/reactions/${encodeURIComponent('👍')}/@me`,
    );
    const added = await readerClient.waitFor(
      (frame) => frame.t === 'MESSAGE_REACTION_ADD',
      'MESSAGE_REACTION_ADD',
    );
    expect(added.d).toMatchObject({
      message_id: compat(id),
      user_id: compat(owner.id),
      emoji: { id: null, name: '👍' },
      message_author_id: compat(owner.id),
    });
  });
});

describe('what a bot doesn’t see', () => {
  it('a private channel: neither its CHANNEL_CREATE, nor its messages, nor its threads', async () => {
    const hidden = String(
      (
        await as(owner)('POST', `/api/v1/guilds/${server.id}/channels`, {
          type: 'text',
          name: 'staff-only',
        })
      ).body['id'],
    );
    await as(owner)('PUT', `/api/v1/channels/${hidden}/permissions/${server.everyone}`, {
      targetType: 'role',
      allow: '0',
      deny: Permission.VIEW_CHANNEL.toString(),
    });
    // It was public for a moment: created, then hidden (CHANNEL_DELETE), or never seen at all.
    await new Promise((resolve) => setTimeout(resolve, 400));
    const secret = await post(hidden, 'secret plans');
    const thread = (await as(owner)('POST', `/api/v1/channels/${hidden}/threads`, { name: 'Psst' }))
      .body as { id: string };
    const visible = await post(server.general, 'public after the secret');
    await readerClient.waitFor(messageWith(visible), 'the public one');

    expect(readerClient.frames.some(messageWith(secret))).toBe(false);
    expect(
      readerClient.frames.some(
        (frame) =>
          frame.t === 'THREAD_CREATE' && (frame.d as { id: string }).id === compat(thread.id),
      ),
    ).toBe(false);
    // If the CHANNEL_CREATE got out while it was open, its CHANNEL_DELETE followed.
    const created = readerClient.frames.filter(
      (frame) => frame.t === 'CHANNEL_CREATE' && (frame.d as { id: string }).id === compat(hidden),
    );
    const deleted = readerClient.frames.filter(
      (frame) => frame.t === 'CHANNEL_DELETE' && (frame.d as { id: string }).id === compat(hidden),
    );
    expect(created.length).toBe(deleted.length);
  });

  it('a public thread arrives as THREAD_CREATE, and its messages as a thread’s', async () => {
    const thread = (
      await as(owner)('POST', `/api/v1/channels/${server.general}/threads`, { name: 'Open' })
    ).body as { id: string };
    const created = await readerClient.waitFor(
      (frame) =>
        frame.t === 'THREAD_CREATE' && (frame.d as { id: string }).id === compat(thread.id),
      'THREAD_CREATE',
    );
    expect(created.d).toMatchObject({
      type: 11,
      parent_id: compat(server.general),
      guild_id: compat(server.id),
      name: 'Open',
    });
    const id = await post(thread.id, 'in the thread');
    const message = (await readerClient.waitFor(messageWith(id), 'thread message')).d as {
      channel_type: number;
      channel_id: string;
    };
    expect(message.channel_type).toBe(11);
    expect(message.channel_id).toBe(compat(thread.id));
  });
});

describe('the view diff', () => {
  it('a channel created after connecting arrives, and then its messages', async () => {
    const channel = String(
      (
        await as(owner)('POST', `/api/v1/guilds/${server.id}/channels`, {
          type: 'text',
          name: 'brand-new',
        })
      ).body['id'],
    );
    // Right away, without waiting: the CHANNEL_CREATE has to go before the message anyway.
    const id = await post(channel, 'first in the new one');
    await readerClient.waitFor(messageWith(id), 'the new channel’s message');
    const createdAt = readerClient.frames.findIndex(
      (frame) => frame.t === 'CHANNEL_CREATE' && (frame.d as { id: string }).id === compat(channel),
    );
    expect(createdAt).toBeGreaterThanOrEqual(0);
    expect(createdAt).toBeLessThan(readerClient.frames.findIndex(messageWith(id)));
    expect(readerClient.frames[createdAt]?.d).toMatchObject({
      name: 'brand-new',
      type: 0,
      guild_id: compat(server.id),
    });
  });

  it('losing the access gives CHANNEL_DELETE, and getting it back CHANNEL_CREATE', async () => {
    const channel = String(
      (
        await as(owner)('POST', `/api/v1/guilds/${server.id}/channels`, {
          type: 'text',
          name: 'comes-and-goes',
        })
      ).body['id'],
    );
    const isCreate = (frame: Frame): boolean =>
      frame.t === 'CHANNEL_CREATE' && (frame.d as { id: string }).id === compat(channel);
    await blindClient.waitFor(isCreate, 'CHANNEL_CREATE');
    await as(owner)('PUT', `/api/v1/channels/${channel}/permissions/${server.everyone}`, {
      targetType: 'role',
      allow: '0',
      deny: Permission.VIEW_CHANNEL.toString(),
    });
    await blindClient.waitFor(
      (frame) => frame.t === 'CHANNEL_DELETE' && (frame.d as { id: string }).id === compat(channel),
      'CHANNEL_DELETE',
    );
    await as(owner)('DELETE', `/api/v1/channels/${channel}/permissions/${server.everyone}`);
    await blindClient.waitFor(
      (frame) => blindClient.frames.filter(isCreate).length === 2 && isCreate(frame),
      'the second CHANNEL_CREATE',
    );
  });

  it('a role created and changed: GUILD_ROLE_CREATE and GUILD_ROLE_UPDATE', async () => {
    const role = (await as(owner)('POST', `/api/v1/guilds/${server.id}/roles`, { name: 'Mods' }))
      .body as { id: string };
    const created = await readerClient.waitFor(
      (frame) =>
        frame.t === 'GUILD_ROLE_CREATE' &&
        (frame.d as { role: { id: string } }).role.id === compat(role.id),
      'GUILD_ROLE_CREATE',
    );
    expect(created.d).toMatchObject({ guild_id: compat(server.id), role: { name: 'Mods' } });
    await as(owner)('PATCH', `/api/v1/guilds/${server.id}/roles/${role.id}`, {
      name: 'Moderators',
    });
    await readerClient.waitFor(
      (frame) =>
        frame.t === 'GUILD_ROLE_UPDATE' &&
        (frame.d as { role: { name: string } }).role.name === 'Moderators',
      'GUILD_ROLE_UPDATE',
    );
    await as(owner)('DELETE', `/api/v1/guilds/${server.id}/roles/${role.id}`);
    await readerClient.waitFor(
      (frame) =>
        frame.t === 'GUILD_ROLE_DELETE' &&
        (frame.d as { role_id: string }).role_id === compat(role.id),
      'GUILD_ROLE_DELETE',
    );
  });

  it('a renamed server: GUILD_UPDATE', async () => {
    await as(owner)('PATCH', `/api/v1/guilds/${server.id}`, { name: 'Fanout renamed' });
    const update = await readerClient.waitFor(
      (frame) => frame.t === 'GUILD_UPDATE',
      'GUILD_UPDATE',
    );
    expect(update.d).toMatchObject({ id: compat(server.id), name: 'Fanout renamed' });
  });
});

describe('DMs', () => {
  it('a DM with the bot arrives without guild_id, and with its content even without the intent', async () => {
    const opened = await as(owner)('POST', '/api/v1/users/@me/channels', {
      recipientIds: [blind.id],
    });
    expect(opened.status).toBe(200);
    const channelId = String(opened.body['channelId']);
    // The bot's gateway subscribes to the new DM when the API announces it.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const id = await post(channelId, 'psst, bot');
    const message = (await blindClient.waitFor(messageWith(id), 'the DM')).d as Record<
      string,
      unknown
    >;
    expect(message['content']).toBe('psst, bot');
    expect(message['channel_type']).toBe(1);
    expect(message['channel_id']).toBe(compat(channelId));
    expect(message['guild_id']).toBeUndefined();
    expect(message['member']).toBeUndefined();
    // Another bot isn't in that DM.
    expect(await readerClient.arrives(messageWith(id))).toBe(false);
  });
});

describe('members', () => {
  it('GUILD_MEMBER_ADD and REMOVE only with GUILD_MEMBERS', async () => {
    const newcomer = await createPerson();
    const invite = await as(owner)('POST', `/api/v1/channels/${server.general}/invites`, {});
    await as(newcomer)('POST', `/api/v1/invites/${String(invite.body['code'])}`);
    const added = await readerClient.waitFor(
      (frame) =>
        frame.t === 'GUILD_MEMBER_ADD' &&
        (frame.d as { user: { id: string } }).user.id === compat(newcomer.id),
      'GUILD_MEMBER_ADD',
    );
    expect(added.d).toMatchObject({ guild_id: compat(server.id), roles: [] });

    // Their message carries their member, from the cache.
    const said = await as(newcomer)('POST', `/api/v1/channels/${server.general}/messages`, {
      content: 'hi, I’m new',
    });
    const message = (await readerClient.waitFor(messageWith(String(said.body['id'])), 'newcomer'))
      .d as { member?: unknown };
    expect(message.member).toBeDefined();

    await as(newcomer)('DELETE', `/api/v1/guilds/${server.id}/members/@me`);
    await readerClient.waitFor(
      (frame) =>
        frame.t === 'GUILD_MEMBER_REMOVE' &&
        (frame.d as { user: { id: string } }).user.id === compat(newcomer.id),
      'GUILD_MEMBER_REMOVE',
    );
    expect(blindClient.dispatches('GUILD_MEMBER_ADD')).toHaveLength(0);
    expect(blindClient.dispatches('GUILD_MEMBER_REMOVE')).toHaveLength(0);
  });
});

describe('installing and removing', () => {
  it('installing a connected bot sends GUILD_CREATE; removing it, GUILD_DELETE', async () => {
    const other = await createGuild(owner, 'Second home');
    await install(owner, blind, other.id);
    const created = await blindClient.waitFor(
      (frame) => frame.t === 'GUILD_CREATE' && (frame.d as { id: string }).id === compat(other.id),
      'GUILD_CREATE on install',
    );
    expect(created.d).toMatchObject({ name: 'Second home', unavailable: false });

    // It listens there now.
    const id = String(
      (
        await as(owner)('POST', `/api/v1/channels/${other.general}/messages`, {
          content: 'welcome, bot',
        })
      ).body['id'],
    );
    await blindClient.waitFor(messageWith(id), 'a message in the new server');

    const removed = await as(owner)('DELETE', `/api/v1/guilds/${other.id}/bots/${blind.id}`);
    expect(removed.status).toBe(204);
    const deleted = await blindClient.waitFor(
      (frame) => frame.t === 'GUILD_DELETE' && (frame.d as { id: string }).id === compat(other.id),
      'GUILD_DELETE',
    );
    expect(deleted.d).toEqual({ id: compat(other.id), unavailable: false });

    // And it no longer hears it.
    const after = String(
      (
        await as(owner)('POST', `/api/v1/channels/${other.general}/messages`, {
          content: 'are you gone?',
        })
      ).body['id'],
    );
    expect(await blindClient.arrives(messageWith(after))).toBe(false);
  });
});
