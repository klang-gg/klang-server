import type { MemberSource } from '@klang/bot-api';
import { toCompatId, type AutomodRule, type Message, type PublicUser } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import {
  isTranslatedList,
  RecentMessages,
  translateAutomodRuleEvent,
  translateGuildEvent,
  type GuildMemory,
} from './translate.js';

/**
 * Klang's events as a bot's dispatches (docs/03, the bot gateway, events): converted once, with
 * the members from the server's memory and never a query.
 */
const GUILD = '7000';
const EVERYONE = '7001';
const TEXT = '7002';
const THREAD = '7003';
const ANA = '7010';
const BOT = '7011';
const compat = (id: string): string => toCompatId(BigInt(id)).toString();

const ana: PublicUser = {
  id: ANA,
  username: 'ana',
  displayName: 'Ana',
  avatarUrl: null,
  bannerUrl: null,
  accentColor: null,
  bio: null,
  isAnonymous: false,
  email: null,
  emailVerified: true,
  status: 'online',
  flags: '0',
  overture: null,
  createdAt: '2026-01-01T00:00:00.000Z',
};
const botUser = { ...ana, id: BOT, username: 'pingbot', displayName: 'Ping', bot: true };

function memory(): GuildMemory {
  const members = new Map<string, MemberSource>([
    [ANA, { user: ana, roleIds: [], nickname: 'Annie', joinedAt: '2026-01-02T00:00:00.000Z' }],
    [BOT, { user: botUser, roleIds: [], nickname: null, joinedAt: '2026-11-01T00:00:00.000Z' }],
  ]);
  return {
    context: { guildId: GUILD, everyoneRoleId: EVERYONE },
    members,
    channelType: (id) => (id === TEXT ? 'text' : undefined),
    rateLimitOf: (id) => (id === TEXT ? 5 : 0),
  };
}

function message(extra: Partial<Message> = {}): Message {
  return {
    id: '7100',
    channelId: TEXT,
    guildId: GUILD,
    author: ana,
    type: 'default',
    content: `hi <@${BOT}>`,
    replyToId: null,
    mentionsEveryone: false,
    mentionUserIds: [BOT],
    mentionRoleIds: [],
    flags: 0,
    attachments: [],
    reactions: [],
    embeds: null,
    editedAt: null,
    deletedAt: null,
    createdAt: '2026-11-15T00:00:00.000Z',
    call: null,
    pinnedAt: null,
    automod: null,
    ...extra,
  };
}

describe('translating events', () => {
  it('MESSAGE_CREATE: the author’s member and the mentions from memory, ids compatible', () => {
    const translated = translateGuildEvent('MESSAGE_CREATE', message(), {
      guildId: GUILD,
      private: false,
      memory: memory(),
      recent: new RecentMessages(),
    });
    if (translated === null || translated === 'rebuild' || isTranslatedList(translated)) {
      throw new Error('no dispatch');
    }
    expect(translated.name).toBe('MESSAGE_CREATE');
    expect(translated.message).toBe(translated.data);
    expect(translated.data).toMatchObject({
      id: compat('7100'),
      guild_id: compat(GUILD),
      channel_type: 0,
      content: `hi <@${compat(BOT)}>`,
      member: { nick: 'Annie' },
      mentions: [{ id: compat(BOT), bot: true, member: { nick: null } }],
    });
  });

  it('a thread’s message (its channel in `visibleIn`) is of a thread', () => {
    const translated = translateGuildEvent('MESSAGE_CREATE', message({ channelId: THREAD }), {
      guildId: GUILD,
      private: false,
      visibleIn: TEXT,
      memory: memory(),
      recent: new RecentMessages(),
    });
    expect(translated).toMatchObject({ data: { channel_type: 11 } });
  });

  it('a reply carries the message it answers if it was seen here, or null', () => {
    const recent = new RecentMessages();
    const origin = { guildId: GUILD, private: false, memory: memory(), recent };
    translateGuildEvent('MESSAGE_CREATE', message({ id: '7200', content: 'first' }), origin);
    const reply = translateGuildEvent(
      'MESSAGE_CREATE',
      message({ id: '7201', type: 'reply', replyToId: '7200' }),
      origin,
    );
    expect(reply).toMatchObject({ data: { referenced_message: { id: compat('7200') } } });
    const orphan = translateGuildEvent(
      'MESSAGE_CREATE',
      message({ id: '7202', type: 'reply', replyToId: '1' }),
      origin,
    );
    expect(orphan).toMatchObject({ data: { referenced_message: null } });
  });

  it('a deleted tombstone disappearing (`purged`) isn’t sent again', () => {
    const origin = {
      guildId: GUILD,
      private: false,
      memory: memory(),
      recent: new RecentMessages(),
    };
    const data = { id: '7100', channelId: TEXT, guildId: GUILD };
    expect(translateGuildEvent('MESSAGE_DELETE', data, origin)).toMatchObject({
      name: 'MESSAGE_DELETE',
    });
    expect(translateGuildEvent('MESSAGE_DELETE', { ...data, purged: true }, origin)).toBeNull();
  });

  it('members keep the memory up to date, and say whom they’re about', () => {
    const mem = memory();
    const origin = { guildId: GUILD, private: false, memory: mem, recent: new RecentMessages() };
    const update = translateGuildEvent(
      'GUILD_MEMBER_UPDATE',
      { guildId: GUILD, user: botUser, roleIds: ['7300'], nickname: 'Bot', joinedAt: 'x' },
      origin,
    );
    expect(update).toMatchObject({ about: BOT, data: { roles: [compat('7300')], nick: 'Bot' } });
    expect(mem.members.get(BOT)?.nickname).toBe('Bot');

    const removed = translateGuildEvent(
      'GUILD_MEMBER_REMOVE',
      { guildId: GUILD, userId: ANA },
      origin,
    );
    expect(removed).toMatchObject({ data: { guild_id: compat(GUILD), user: { id: compat(ANA) } } });
    expect(mem.members.has(ANA)).toBe(false);
  });

  it('a structure change is a rebuild; what bots don’t get, nothing', () => {
    const origin = {
      guildId: GUILD,
      private: false,
      memory: memory(),
      recent: new RecentMessages(),
    };
    expect(translateGuildEvent('GUILD_UPDATE', {}, origin)).toBe('rebuild');
    expect(translateGuildEvent('CHANNEL_CREATE', {}, origin)).toBe('rebuild');
    expect(translateGuildEvent('PRESENCE_UPDATE', {}, origin)).toBeNull();
    expect(translateGuildEvent('TYPING_START', {}, origin)).toBeNull();
    expect(translateGuildEvent('VOICE_STATE_UPDATE', {}, origin)).toBeNull();
  });

  it('WEBHOOKS_UPDATE (0.0.28): the guild and the channel; never in a DM', () => {
    const origin = {
      guildId: GUILD,
      private: false,
      memory: memory(),
      recent: new RecentMessages(),
    };
    expect(
      translateGuildEvent('WEBHOOKS_UPDATE', { guildId: GUILD, channelId: TEXT }, origin),
    ).toEqual({
      name: 'WEBHOOKS_UPDATE',
      private: false,
      data: { guild_id: compat(GUILD), channel_id: compat(TEXT) },
    });
    expect(
      translateGuildEvent(
        'WEBHOOKS_UPDATE',
        { guildId: GUILD, channelId: TEXT },
        { ...origin, private: true, memory: null },
      ),
    ).toBeNull();
  });

  it('GUILD_BAN_ADD and GUILD_BAN_REMOVE: the guild and the user; without the user (an 0.0.24 API), nothing', () => {
    const origin = {
      guildId: GUILD,
      private: false,
      memory: memory(),
      recent: new RecentMessages(),
    };
    for (const event of ['GUILD_BAN_ADD', 'GUILD_BAN_REMOVE']) {
      const translated = translateGuildEvent(
        event,
        { guildId: GUILD, userId: ANA, user: ana },
        origin,
      );
      expect(translated).toEqual({
        name: event,
        private: false,
        data: {
          guild_id: compat(GUILD),
          user: expect.objectContaining({ id: compat(ANA), username: 'ana' }) as unknown,
        },
      });
      expect(translateGuildEvent(event, { guildId: GUILD, userId: ANA }, origin)).toBeNull();
    }
  });

  it('CHANNEL_PINS_UPDATE: the latest pin’s time on a pin, null on an unpin; no guild_id in a DM', () => {
    const origin = {
      guildId: GUILD,
      private: false,
      memory: memory(),
      recent: new RecentMessages(),
    };
    const pinnedAt = '2026-11-26T10:00:00.000Z';
    const pin = { guildId: GUILD, channelId: TEXT, messageId: '7100', pinnedAt };
    expect(translateGuildEvent('CHANNEL_PINS_UPDATE', pin, origin)).toEqual({
      name: 'CHANNEL_PINS_UPDATE',
      private: false,
      data: { guild_id: compat(GUILD), channel_id: compat(TEXT), last_pin_timestamp: pinnedAt },
    });
    expect(
      translateGuildEvent('CHANNEL_PINS_UPDATE', { ...pin, pinnedAt: null }, origin),
    ).toMatchObject({ data: { last_pin_timestamp: null } });
    const dm = translateGuildEvent('CHANNEL_PINS_UPDATE', pin, {
      ...origin,
      private: true,
      memory: null,
    });
    expect(dm).toEqual({
      name: 'CHANNEL_PINS_UPDATE',
      private: true,
      data: { channel_id: compat(TEXT), last_pin_timestamp: pinnedAt },
    });
  });

  it('MESSAGE_POLL_VOTE_UPDATE: one REMOVE and one ADD per answer, removes first; without the change, nothing', () => {
    const origin = {
      guildId: GUILD,
      private: false,
      memory: memory(),
      recent: new RecentMessages(),
    };
    const vote = {
      guildId: GUILD,
      channelId: TEXT,
      messageId: '7100',
      userId: ANA,
      answerIds: [2, 3],
      added: [2, 3],
      removed: [1],
      results: [],
      voters: 1,
      version: 4,
    };
    const translated = translateGuildEvent('MESSAGE_POLL_VOTE_UPDATE', vote, origin);
    if (translated === null || translated === 'rebuild' || !isTranslatedList(translated)) {
      throw new Error('no list');
    }
    const place = {
      user_id: compat(ANA),
      channel_id: compat(TEXT),
      message_id: compat('7100'),
      guild_id: compat(GUILD),
    };
    expect(translated).toEqual([
      { name: 'MESSAGE_POLL_VOTE_REMOVE', private: false, data: { ...place, answer_id: 1 } },
      { name: 'MESSAGE_POLL_VOTE_ADD', private: false, data: { ...place, answer_id: 2 } },
      { name: 'MESSAGE_POLL_VOTE_ADD', private: false, data: { ...place, answer_id: 3 } },
    ]);
    // An 0.0.26 API's event says what's voted now, not what changed.
    const { added: _added, removed: _removed, ...old } = vote;
    expect(translateGuildEvent('MESSAGE_POLL_VOTE_UPDATE', old, origin)).toBeNull();
    // In a DM, without guild_id.
    const dm = translateGuildEvent('MESSAGE_POLL_VOTE_UPDATE', vote, {
      ...origin,
      private: true,
      memory: null,
    });
    expect(dm).toEqual([
      expect.objectContaining({
        private: true,
        data: expect.not.objectContaining({ guild_id: compat(GUILD) }) as unknown,
      }),
      expect.anything(),
      expect.anything(),
    ]);
  });

  it('AutoMod rule events: Discord’s names and the whole rule; Klang-only rules and other events, nothing', () => {
    const rule: AutomodRule = {
      id: '7200',
      guildId: GUILD,
      name: 'Words',
      type: 'keyword',
      enabled: true,
      config: { keywords: ['bad'], allow: [] },
      actions: [{ type: 'block' }],
      exemptRoleIds: [EVERYONE],
      exemptChannelIds: [],
      createdBy: ANA,
      createdAt: '2026-11-26T00:00:00.000Z',
      updatedAt: '2026-11-26T00:00:00.000Z',
    };
    const context = { guildId: GUILD, everyoneRoleId: EVERYONE };
    for (const [klang, discord] of [
      ['AUTOMOD_RULE_CREATE', 'AUTO_MODERATION_RULE_CREATE'],
      ['AUTOMOD_RULE_UPDATE', 'AUTO_MODERATION_RULE_UPDATE'],
      ['AUTOMOD_RULE_DELETE', 'AUTO_MODERATION_RULE_DELETE'],
    ] as const) {
      expect(translateAutomodRuleEvent(klang, rule, context)).toEqual({
        name: discord,
        data: expect.objectContaining({
          id: compat('7200'),
          trigger_type: 1,
          creator_id: compat(ANA),
          exempt_roles: [compat(GUILD)],
        }) as unknown,
      });
    }
    expect(
      translateAutomodRuleEvent('AUTOMOD_RULE_CREATE', { ...rule, type: 'invites' }, context),
    ).toBeNull();
    expect(translateAutomodRuleEvent('MESSAGE_CREATE', rule, context)).toBeNull();
  });

  it('in a DM: no guild_id, no member', () => {
    const translated = translateGuildEvent('MESSAGE_CREATE', message(), {
      guildId: GUILD,
      private: true,
      memory: null,
      recent: new RecentMessages(),
    });
    expect(translated).toMatchObject({ private: true, data: { channel_type: 1 } });
    const data = (translated as { data: Record<string, unknown> }).data;
    expect(data['guild_id']).toBeUndefined();
    expect(data['member']).toBeUndefined();
  });
});
