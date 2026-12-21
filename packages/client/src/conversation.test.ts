import {
  Permission,
  fromTimestamp,
  type GuildMember,
  type GuildRole,
  type Message,
  type Server,
  type ServerChannel,
} from '@klang/shared';
import { describe, expect, it } from 'vitest';

import {
  GROUPING_WINDOW_MS,
  MAX_SUGGESTED_PEOPLE,
  layoutOf,
  mentionsViewer,
  messageActions,
  privateMentionCandidates,
  readAckFor,
  serverChannelPermissions,
  serverMentionCandidates,
  unreadDividerIndex,
} from './conversation.js';

const T0 = Date.parse('2026-12-07T10:00:00Z');

/** A message at `ms` (its id is the snowflake of that instant, so ids and times agree). */
function message(ms: number, fields: Partial<Message> = {}): Message {
  return {
    id: fromTimestamp(ms).toString(),
    channelId: '9',
    guildId: '8',
    author: { id: '1', displayName: 'Ana' } as Message['author'],
    type: 'default',
    content: 'hi',
    replyToId: null,
    mentionsEveryone: false,
    mentionUserIds: [],
    mentionRoleIds: [],
    flags: 0,
    deletedAt: null,
    attachments: [],
    reactions: [],
    embeds: [],
    editedAt: null,
    call: null,
    pinnedAt: null,
    automod: null,
    createdAt: new Date(ms).toISOString(),
    ...fields,
  };
}

const luis = { id: '2', displayName: 'Luis' } as Message['author'];

describe('how the list groups', () => {
  it('the same author within five minutes groups; the first of a day never does', () => {
    const list = [message(T0), message(T0 + 60_000), message(T0 + 60_000 + GROUPING_WINDOW_MS)];
    expect(layoutOf(list, 0)).toEqual({ newDay: true, grouped: false });
    expect(layoutOf(list, 1)).toEqual({ newDay: false, grouped: true });
    expect(layoutOf(list, 2)).toEqual({ newDay: false, grouped: false });
  });

  it('another author, a reply or a notice before it breaks the group', () => {
    const list = [
      message(T0),
      message(T0 + 1000, { author: luis }),
      message(T0 + 2000, { author: luis, replyToId: '5' }),
      message(T0 + 3000, { author: luis, type: 'pin' }),
      message(T0 + 4000, { author: luis }),
    ];
    expect(list.map((_, index) => layoutOf(list, index).grouped)).toEqual([
      false,
      false,
      false,
      true,
      false,
    ]);
  });

  it('a new day carries its separator', () => {
    const list = [message(T0), message(T0 + 24 * 3_600_000)];
    expect(layoutOf(list, 1).newDay).toBe(true);
  });
});

describe('where "New" goes', () => {
  const list = [message(T0), message(T0 + 1000), message(T0 + 2000)];

  it('the first message after the read pointer', () => {
    expect(unreadDividerIndex(list, list[0]?.id ?? null, false)).toBe(1);
    expect(unreadDividerIndex(list, list[2]?.id ?? null, false)).toBe(-1);
    expect(unreadDividerIndex(list, null, false)).toBe(-1);
  });

  it('not on the first loaded one if there are older ones not loaded', () => {
    const before = (BigInt(list[0]?.id ?? '0') - 1n).toString();
    expect(unreadDividerIndex(list, before, true)).toBe(-1);
    expect(unreadDividerIndex(list, before, false)).toBe(0);
  });

  it('never on a pending one', () => {
    const pending = { ...message(T0 + 3000), id: 'pending:abc' };
    expect(unreadDividerIndex([...list, pending], list[2]?.id ?? null, false)).toBe(-1);
  });
});

describe('what is read', () => {
  const last = message(T0);

  it('up to the channel’s latest, even if it is not loaded', () => {
    const later = fromTimestamp(T0 + 5000).toString();
    const ack = readAckFor({ last, channelLast: later, readHere: null, meId: '2', startedAt: 0 });
    expect(ack.upTo).toBe(later);
    expect(ack.mineAlreadyRead).toBe(false);
  });

  it('your own latest, written since the app started, is not asked again', () => {
    const ack = readAckFor({
      last,
      channelLast: last.id,
      readHere: null,
      meId: '1',
      startedAt: T0 - 1,
    });
    expect(ack.mineAlreadyRead).toBe(true);
    expect(ack.unreadFrom).toBeNull();
  });

  it('says where the unread started', () => {
    const read = fromTimestamp(T0 - 5000).toString();
    const ack = readAckFor({ last, channelLast: null, readHere: read, meId: '2', startedAt: 0 });
    expect(ack.unreadFrom).toBe(read);
  });
});

describe('what calls for the viewer', () => {
  it('everyone, them or one of their roles; never their own or a tombstone', () => {
    expect(mentionsViewer(message(T0, { author: luis, mentionUserIds: ['1'] }), '1', [])).toBe(
      true,
    );
    expect(mentionsViewer(message(T0, { author: luis, mentionRoleIds: ['7'] }), '1', ['7'])).toBe(
      true,
    );
    expect(mentionsViewer(message(T0, { mentionsEveryone: true }), '1', [])).toBe(false);
    expect(
      mentionsViewer(
        message(T0, { author: luis, mentionsEveryone: true, deletedAt: 'x' }),
        '1',
        [],
      ),
    ).toBe(false);
  });
});

describe('what can be done to a message', () => {
  const base = { isMine: false, canManage: false, canPin: false, canReact: true };

  it('someone else’s: react, copy, mark unread and report; not edit or delete', () => {
    const actions = messageActions(message(T0, { author: luis }), base);
    expect(actions).toMatchObject({
      menu: true,
      react: true,
      edit: false,
      delete: false,
      report: true,
      copyText: true,
      markUnread: true,
      pin: false,
    });
  });

  it('yours: edit and delete, never report', () => {
    const actions = messageActions(message(T0), { ...base, isMine: true });
    expect(actions).toMatchObject({ edit: true, delete: true, report: false });
  });

  it('with MANAGE_MESSAGES and PIN_MESSAGES: delete anyone’s, pin, and clear reactions', () => {
    const withReactions = message(T0, {
      author: luis,
      reactions: [{ emoji: '👍', count: 2, me: false }],
    });
    const actions = messageActions(withReactions, { ...base, canManage: true, canPin: true });
    expect(actions).toMatchObject({
      delete: true,
      pin: true,
      removeReactions: true,
      viewReactions: true,
    });
  });

  it('a pending one has no menu and nothing to react to; a poll is not edited', () => {
    const pending = { ...message(T0), id: 'pending:1' };
    expect(messageActions(pending, { ...base, isMine: true })).toMatchObject({
      menu: false,
      react: false,
      markUnread: false,
    });
    const poll = message(T0, { poll: {} as Message['poll'] });
    expect(messageActions(poll, { ...base, isMine: true }).edit).toBe(false);
  });

  it('without ADD_REACTIONS, no reacting', () => {
    expect(messageActions(message(T0), { ...base, canReact: false }).react).toBe(false);
  });
});

describe('what the viewer may do in a server channel', () => {
  const all = (...bits: bigint[]): string => bits.reduce((a, b) => a | b, 0n).toString();
  const server = {
    me: { communicationDisabledUntil: null },
  } as unknown as Server;
  const channel = (permissions: string, rateLimitPerUser = 0): ServerChannel =>
    ({ id: '9', permissions, rateLimitPerUser }) as unknown as ServerChannel;

  it('reads the channel’s computed permissions', () => {
    const perms = serverChannelPermissions({
      server,
      channel: channel(all(Permission.SEND_MESSAGES, Permission.ADD_REACTIONS), 10),
      serverVerification: null,
    });
    expect(perms).toMatchObject({
      canSend: true,
      canReact: true,
      canAttach: false,
      canManage: false,
      canPin: false,
      slowmode: 10,
    });
  });

  it('in a thread, writing comes from SEND_MESSAGES_IN_THREADS', () => {
    const onlyChannel = serverChannelPermissions({
      server,
      channel: channel(all(Permission.VIEW_CHANNEL, Permission.SEND_MESSAGES)),
      thread: { locked: false },
      serverVerification: null,
    });
    expect(onlyChannel.canSend).toBe(false);
    const inThreads = serverChannelPermissions({
      server,
      channel: channel(all(Permission.VIEW_CHANNEL, Permission.SEND_MESSAGES_IN_THREADS)),
      thread: { locked: false },
      serverVerification: null,
    });
    expect(inThreads.canSend).toBe(true);
  });

  it('whoever manages messages doesn’t wait for slowmode', () => {
    const perms = serverChannelPermissions({
      server,
      channel: channel(all(Permission.SEND_MESSAGES, Permission.MANAGE_MESSAGES), 30),
      serverVerification: null,
    });
    expect(perms.slowmode).toBe(0);
  });
});

describe('who can be mentioned', () => {
  const person = (id: string, username: string, displayName: string): GuildMember['user'] =>
    ({ id, username, displayName, avatarUrl: null, accentColor: null }) as GuildMember['user'];
  const member = (user: GuildMember['user'], fields: Partial<GuildMember> = {}): GuildMember => ({
    guildId: '8',
    user,
    roleIds: [],
    nickname: null,
    joinedAt: '2026-01-01T00:00:00Z',
    ...fields,
  });
  const roles = [
    { id: '8', name: '@everyone', color: 0, isEveryone: true, mentionable: false },
    { id: '20', name: 'Mods', color: 0xff0000, isEveryone: false, mentionable: true, position: 2 },
    { id: '21', name: 'Muted', color: 0, isEveryone: false, mentionable: false, position: 1 },
  ] as unknown as GuildRole[];
  const ana = person('1', 'ana', 'Ana');

  it('people by nickname, name or username, then the mentionable roles, then @everyone', () => {
    const found = serverMentionCandidates({
      query: 'm',
      roles,
      members: [member(person('2', 'luis', 'Luis'), { nickname: 'Mike', roleIds: ['20'] })],
      canMentionEveryone: false,
      everyoneDetail: 'Notifies everyone',
    });
    expect(found.map((c) => [c.kind, c.name, c.color ?? null])).toEqual([
      ['user', 'Mike', 0xff0000],
      ['role', 'Mods', 0xff0000],
    ]);
  });

  it('with MENTION_EVERYONE, every role and @everyone', () => {
    const found = serverMentionCandidates({
      query: '',
      roles,
      members: [],
      canMentionEveryone: true,
      everyoneDetail: 'Notifies everyone',
    });
    expect(found.map((c) => c.name)).toEqual(['Mods', 'Muted', 'everyone']);
    expect(found.at(-1)?.detail).toBe('Notifies everyone');
  });

  it('someone found twice counts once, with the newer copy, and at most eight people', () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      member(person(String(100 + i), `a${String(i)}`, `A${String(i)}`)),
    );
    const found = serverMentionCandidates({
      query: 'a',
      roles: [],
      members: [member(ana), ...many, member({ ...ana, displayName: 'Ana B' })],
      canMentionEveryone: false,
      everyoneDetail: '',
    });
    expect(found).toHaveLength(MAX_SUGGESTED_PEOPLE);
    expect(found[0]?.name).toBe('Ana B');
  });

  it('in a DM or a group, the people in it', () => {
    const luis = person('2', 'luis', 'Luis');
    expect(privateMentionCandidates([ana, luis], 'LU').map((c) => c.id)).toEqual(['2']);
  });
});
