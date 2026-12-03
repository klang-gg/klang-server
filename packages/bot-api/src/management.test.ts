import { DiscordPermission, Permission, toCompatId } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_ROLE_NAME,
  INVITE_DEFAULT_MAX_AGE_SECONDS,
  INVITE_MAX_AGE_SECONDS,
  apiChannelTypeOf,
  archivedThreadsQuerySchema,
  channelPositionsBodySchema,
  createChannelBodySchema,
  createInviteBodySchema,
  createRoleBodySchema,
  getInviteQuerySchema,
  modifyChannelBodySchema,
  modifyRoleBodySchema,
  putOverwriteBodySchema,
  rolePositionChanges,
  rolePositionsBodySchema,
  startThreadBodySchema,
  startThreadFromMessageBodySchema,
  threadMembersQuerySchema,
  toApiThreadMember,
} from './management.js';
import { toDiscordBits } from './permissions.js';
import { parseApiInput } from './schemas.js';

const compat = (id: string): string => toCompatId(BigInt(id)).toString();

describe('creating a channel', () => {
  it('text by default, with Klang’s settings and the ids internal', () => {
    const parsed = parseApiInput(createChannelBodySchema, {
      name: 'news',
      topic: 'Read me',
      rate_limit_per_user: 10,
      nsfw: true,
      parent_id: compat('4242'),
      position: 3,
      bitrate: 64_000,
      rtc_region: null,
    });
    expect(parsed).toEqual({
      ok: true,
      data: {
        type: 'text',
        name: 'news',
        topic: 'Read me',
        parentId: '4242',
        settings: { rateLimitPerUser: 10, nsfw: true },
        position: 3,
        overwrites: [],
      },
    });
  });

  it('voice keeps its user limit and drops the topic; a category, neither', () => {
    const voice = parseApiInput(createChannelBodySchema, {
      name: 'Lounge',
      type: 2,
      user_limit: 5,
      topic: 'ignored',
    });
    expect(voice.ok && voice.data).toMatchObject({
      type: 'voice',
      topic: null,
      settings: { userLimit: 5 },
    });
    const category = parseApiInput(createChannelBodySchema, {
      name: 'Zone',
      type: 4,
      user_limit: 5,
    });
    expect(category.ok && category.data).toMatchObject({ type: 'category', settings: {} });
  });

  it('types Klang doesn’t have, a region or forum tags are a 50035 on their field', () => {
    for (const [body, field] of [
      [{ name: 'x', type: 5 }, 'type'],
      [{ name: 'x', type: 15 }, 'type'],
      [{ name: 'x', rtc_region: 'us-west' }, 'rtc_region'],
      [{ name: 'x', available_tags: [] }, 'available_tags'],
      [{ name: '' }, 'name'],
      [{ name: 'x', rate_limit_per_user: 21_601 }, 'rate_limit_per_user'],
    ] as const) {
      const parsed = parseApiInput(createChannelBodySchema, body);
      expect(parsed.ok, field).toBe(false);
      if (!parsed.ok) {
        expect(parsed.error.body.code).toBe(50035);
        expect(parsed.error.body.errors).toHaveProperty(field);
      }
    }
  });

  it('overwrites: Discord’s bits split into Klang’s and the compatible ones, both type spellings', () => {
    const parsed = parseApiInput(createChannelBodySchema, {
      name: 'x',
      permission_overwrites: [
        {
          id: compat('7'),
          type: 0,
          allow: (DiscordPermission.SEND_MESSAGES | DiscordPermission.SEND_TTS_MESSAGES).toString(),
        },
        { id: '8', type: 'member', deny: Number(DiscordPermission.VIEW_CHANNEL) },
      ],
    });
    expect(parsed.ok && parsed.data.overwrites).toEqual([
      {
        id: '7',
        type: 'role',
        allow: Permission.SEND_MESSAGES,
        deny: 0n,
        compatAllow: DiscordPermission.SEND_TTS_MESSAGES,
        compatDeny: 0n,
      },
      {
        id: '8',
        type: 'member',
        allow: 0n,
        deny: Permission.VIEW_CHANNEL,
        compatAllow: 0n,
        compatDeny: 0n,
      },
    ]);
  });

  it('written and read back, an overwrite’s bits are the same number', () => {
    const bits =
      DiscordPermission.VIEW_CHANNEL |
      DiscordPermission.STREAM |
      DiscordPermission.USE_EXTERNAL_STICKERS |
      DiscordPermission.EMBED_LINKS;
    const parsed = parseApiInput(putOverwriteBodySchema, { type: 0, allow: bits.toString() });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(toDiscordBits(parsed.data.allow, parsed.data.compatAllow, 'overwrite')).toBe(bits);
    expect(parsed.data.type).toBe('role');
  });

  it('a bad bitfield or overwrite type is a 50035', () => {
    for (const body of [
      { type: 2 },
      { type: 0, allow: 'lots' },
      { type: 0, allow: -1 },
      { type: 0, deny: (1n << 64n).toString() },
    ]) {
      expect(parseApiInput(putOverwriteBodySchema, body).ok, JSON.stringify(body)).toBe(false);
    }
  });
});

describe('changing a channel', () => {
  it('only what was sent, and `null` topic or category to clear them', () => {
    const parsed = parseApiInput(modifyChannelBodySchema, {
      name: 'renamed',
      topic: null,
      parent_id: null,
      locked: true,
    });
    expect(parsed).toEqual({
      ok: true,
      data: { name: 'renamed', topic: null, parentId: null, locked: true },
    });
    expect(parseApiInput(modifyChannelBodySchema, {})).toEqual({ ok: true, data: {} });
  });

  it('the type, to compare: Klang’s and back', () => {
    const parsed = parseApiInput(modifyChannelBodySchema, { type: 2 });
    expect(parsed.ok && parsed.data.type).toBe('voice');
    expect(apiChannelTypeOf('voice')).toBe(2);
    expect(apiChannelTypeOf('category')).toBe(4);
    expect(apiChannelTypeOf('text')).toBe(0);
  });

  it('positions: each with its category if sent, and lock_permissions', () => {
    const parsed = parseApiInput(channelPositionsBodySchema, [
      { id: compat('1'), position: 2, parent_id: null, lock_permissions: true },
      { id: '2', position: null },
    ]);
    expect(parsed.ok && parsed.data).toEqual([
      { id: '1', position: 2, parentId: null, lockPermissions: true },
      { id: '2', position: null, lockPermissions: false },
    ]);
    expect(parseApiInput(channelPositionsBodySchema, []).ok).toBe(false);
    expect(
      parseApiInput(channelPositionsBodySchema, [
        { id: '1', position: 1 },
        { id: compat('1'), position: 2 },
      ]).ok,
    ).toBe(false);
  });
});

describe('roles', () => {
  it('creating: `new role` by default, the bits split, the gradient’s first colour', () => {
    expect(parseApiInput(createRoleBodySchema, undefined)).toEqual({
      ok: true,
      data: { name: DEFAULT_ROLE_NAME },
    });
    const parsed = parseApiInput(createRoleBodySchema, {
      name: 'Helpers',
      permissions: (
        DiscordPermission.KICK_MEMBERS | DiscordPermission.SEND_TTS_MESSAGES
      ).toString(),
      colors: { primary_color: 0xff0000, secondary_color: null },
      hoist: true,
      icon: null,
    });
    expect(parsed.ok && parsed.data).toEqual({
      name: 'Helpers',
      color: 0xff0000,
      permissions: {
        klang: Permission.KICK_MEMBERS,
        compat: DiscordPermission.SEND_TTS_MESSAGES,
      },
      hoist: true,
    });
  });

  it('a gradient, an icon or a colour out of range are a 50035', () => {
    for (const body of [
      { colors: { primary_color: 1, secondary_color: 2 } },
      { icon: 'data:image/png;base64,AAAA' },
      { unicode_emoji: '🔥' },
      { color: 0x1000000 },
    ]) {
      expect(parseApiInput(createRoleBodySchema, body).ok, JSON.stringify(body)).toBe(false);
    }
  });

  it('changing: only what was sent', () => {
    expect(parseApiInput(modifyRoleBodySchema, { mentionable: false })).toEqual({
      ok: true,
      data: { mentionable: false },
    });
    expect(parseApiInput(modifyRoleBodySchema, null)).toEqual({ ok: true, data: {} });
  });

  it('positions: a list of ids, either kind', () => {
    const parsed = parseApiInput(rolePositionsBodySchema, [{ id: compat('5'), position: 2 }]);
    expect(parsed.ok && parsed.data).toEqual([{ id: '5', position: 2 }]);
  });
});

describe('which roles really move', () => {
  // @everyone at 0, then A 1, B 2, (a gap) C 5, D 6: indexes 0..4.
  const roles = [
    { id: '10', position: 0, isEveryone: true },
    { id: '11', position: 1, isEveryone: false },
    { id: '12', position: 2, isEveryone: false },
    { id: '13', position: 5, isEveryone: false },
    { id: '14', position: 6, isEveryone: false },
  ];

  it('the whole list a library sends, unchanged, moves nothing (gaps and @everyone too)', () => {
    const asIndexes = roles.map((role, index) => ({ id: role.id, position: index }));
    expect(rolePositionChanges(roles, asIndexes)).toEqual([]);
    const asPositions = roles.map((role) => ({ id: role.id, position: role.position }));
    expect(rolePositionChanges(roles, asPositions)).toEqual([]);
  });

  it('moving A above B: both swap, by indexes, and the roles above aren’t touched', () => {
    expect(
      rolePositionChanges(roles, [
        { id: '10', position: 0 },
        { id: '12', position: 1 },
        { id: '11', position: 2 },
        { id: '13', position: 3 },
        { id: '14', position: 4 },
      ]),
    ).toEqual([
      { id: '12', position: 1 },
      { id: '11', position: 2 },
    ]);
  });

  it('across a gap, an index takes the position of the role at it now', () => {
    expect(
      rolePositionChanges(roles, [
        { id: '11', position: 3 },
        { id: '12', position: 1 },
        { id: '13', position: 2 },
      ]),
    ).toEqual([
      { id: '11', position: 5 },
      { id: '12', position: 1 },
      { id: '13', position: 2 },
    ]);
  });

  it('@everyone never moves, nothing goes below 1, and unknown ids are left to the service', () => {
    expect(
      rolePositionChanges(roles, [
        { id: '10', position: 3 },
        { id: '14', position: 0 },
        { id: '99', position: 2 },
        { id: '13', position: null },
      ]),
    ).toEqual([
      { id: '14', position: 1 },
      { id: '99', position: 2 },
    ]);
  });
});

describe('invites', () => {
  it('Discord’s default of a day, 0 for never and no cap', () => {
    expect(parseApiInput(createInviteBodySchema, undefined)).toEqual({
      ok: true,
      data: { maxAgeSeconds: INVITE_DEFAULT_MAX_AGE_SECONDS, maxUses: 0 },
    });
    expect(
      parseApiInput(createInviteBodySchema, { max_age: 0, max_uses: 3, unique: true }),
    ).toEqual({ ok: true, data: { maxAgeSeconds: 0, maxUses: 3 } });
  });

  it('temporary, targeted, over a week or over 100 uses: a 50035 on the field', () => {
    for (const [body, field] of [
      [{ temporary: true }, 'temporary'],
      [{ target_type: 1 }, 'target_type'],
      [{ max_age: INVITE_MAX_AGE_SECONDS + 1 }, 'max_age'],
      [{ max_uses: 101 }, 'max_uses'],
    ] as const) {
      const parsed = parseApiInput(createInviteBodySchema, body);
      expect(parsed.ok, field).toBe(false);
      if (!parsed.ok) expect(parsed.error.body.errors).toHaveProperty(field);
    }
    expect(parseApiInput(createInviteBodySchema, { temporary: false }).ok).toBe(true);
  });

  it('with_counts, in the spellings libraries send', () => {
    for (const [value, expected] of [
      ['true', true],
      ['1', true],
      ['True', true],
      ['false', false],
      ['0', false],
    ] as const) {
      const parsed = parseApiInput(getInviteQuerySchema, { with_counts: value });
      expect(parsed.ok && parsed.data.with_counts, value).toBe(expected);
    }
    expect(parseApiInput(getInviteQuerySchema, {}).ok).toBe(true);
  });
});

describe('threads', () => {
  it('starting one: its name, and what Klang has no setting for is accepted', () => {
    expect(
      parseApiInput(startThreadFromMessageBodySchema, {
        name: 'Talk',
        auto_archive_duration: 1440,
        rate_limit_per_user: 0,
      }),
    ).toEqual({ ok: true, data: { name: 'Talk' } });
    expect(
      parseApiInput(startThreadBodySchema, { name: 'Talk', type: 11, invitable: true }),
    ).toEqual({ ok: true, data: { name: 'Talk' } });
  });

  it('private or announcement threads, forum posts and a slowmode of its own: a 50035', () => {
    for (const [body, field] of [
      [{ name: 'x', type: 12 }, 'type'],
      [{ name: 'x', type: 10 }, 'type'],
      [{ name: 'x', message: { content: 'hi' } }, 'message'],
      [{ name: 'x', rate_limit_per_user: 5 }, 'rate_limit_per_user'],
    ] as const) {
      const parsed = parseApiInput(startThreadBodySchema, body);
      expect(parsed.ok, field).toBe(false);
      if (!parsed.ok) expect(parsed.error.body.errors).toHaveProperty(field);
    }
  });

  it('the lists’ queries, and a thread member', () => {
    expect(parseApiInput(archivedThreadsQuerySchema, { before: '2026-11-01T00:00:00Z' })).toEqual({
      ok: true,
      data: { before: '2026-11-01T00:00:00Z', limit: 50 },
    });
    expect(parseApiInput(archivedThreadsQuerySchema, { before: 'yesterday' }).ok).toBe(false);
    expect(parseApiInput(threadMembersQuerySchema, { after: compat('3'), limit: '5' })).toEqual({
      ok: true,
      data: { after: '3', limit: 5 },
    });
    expect(
      toApiThreadMember({ threadId: '1', userId: 2n, joinedAt: new Date('2026-11-01T00:00:00Z') }),
    ).toEqual({
      id: compat('1'),
      user_id: compat('2'),
      join_timestamp: '2026-11-01T00:00:00.000Z',
      flags: 0,
    });
  });
});
