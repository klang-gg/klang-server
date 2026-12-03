import { DiscordPermission, Permission } from '@klang/shared';
import type {
  APIExtendedInvite,
  APIInvite,
  APIGuild,
  APIRole,
  APIThreadChannel,
  GatewayGuildCreateDispatchData,
} from 'discord-api-types/v10';
import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  guildIdContext,
  roleBitsFromApi,
  toApiChannel,
  toApiEmoji,
  toApiGuild,
  toApiGuildCreate,
  toApiInvite,
  toApiInvitePreview,
  toApiPrivateChannel,
  toApiRole,
  toApiSticker,
  toApiStickerItem,
  toApiThread,
  toApiUnavailableGuild,
} from './guilds.js';
import { compatId } from './ids.js';
import { guildCreateMembers } from './intents.js';
import {
  ana,
  bob,
  BOT_ID,
  BOT_ROLE_ID,
  botUser,
  CATEGORY_ID,
  CHANNEL_ID,
  CONTEXT,
  EMOJI_ID,
  EVERYONE_ID,
  guild,
  GUILD_ID,
  member,
  MESSAGE_ID,
  MOD_ROLE_ID,
  modRole,
  NOW,
  botRole,
  everyoneRole,
  THREAD_LAST_ID,
  STICKER_ID,
  textChannel,
  thread,
  THREAD_ID,
  VOICE_ID,
} from './testing/fixtures.js';
import { deletedApiUser, toApiMember, toApiUser } from './users.js';

const D = DiscordPermission;
const K = Permission;

describe('roles', () => {
  it('the context comes from @everyone; without one, the guild itself', () => {
    expect(guildIdContext(guild)).toEqual(CONTEXT);
    expect(guildIdContext({ id: GUILD_ID, roles: [] })).toEqual({
      guildId: GUILD_ID,
      everyoneRoleId: GUILD_ID,
    });
  });

  it('@everyone goes out with the guild’s id and its permissions translated', () => {
    const role = toApiRole(CONTEXT, everyoneRole);
    expectTypeOf(role).toEqualTypeOf<APIRole>();
    expect(role).toStrictEqual({
      id: compatId(GUILD_ID),
      name: '@everyone',
      color: 0,
      colors: { primary_color: 0, secondary_color: null, tertiary_color: null },
      hoist: false,
      icon: null,
      unicode_emoji: null,
      position: 0,
      permissions: String(
        D.VIEW_CHANNEL |
          D.SEND_MESSAGES |
          D.READ_MESSAGE_HISTORY |
          D.EMBED_LINKS |
          D.USE_APPLICATION_COMMANDS |
          D.SEND_POLLS |
          D.USE_EXTERNAL_EMOJIS,
      ),
      managed: false,
      mentionable: false,
      flags: 0,
    });
  });

  it('a bot’s managed role: managed, its bot, and the compat bits it was installed with', () => {
    const role = toApiRole(CONTEXT, botRole);
    expect(role.id).toBe(compatId(BOT_ROLE_ID));
    expect(role.managed).toBe(true);
    expect(role.tags).toEqual({ bot_id: compatId(BOT_ID) });
    expect(role.permissions).toBe(String(D.SEND_MESSAGES | D.SEND_TTS_MESSAGES));
  });

  it('a normal role has no tags; compat as a bigint works too', () => {
    const role = toApiRole(CONTEXT, { ...modRole, compatPermissions: 0n });
    expect('tags' in role).toBe(false);
    expect(role.permissions).toBe(String(D.MANAGE_MESSAGES | D.KICK_MEMBERS));
  });

  it('what a bot writes on a role goes to the two columns', () => {
    expect(roleBitsFromApi(D.SEND_MESSAGES | D.USE_SOUNDBOARD)).toEqual({
      permissions: K.SEND_MESSAGES,
      compatPermissions: D.USE_SOUNDBOARD,
    });
  });
});

describe('emojis and stickers', () => {
  it('an emoji, always available and with colons', () => {
    expect(toApiEmoji({ id: EMOJI_ID, name: 'klangy', animated: true })).toStrictEqual({
      id: compatId(EMOJI_ID),
      name: 'klangy',
      animated: true,
      roles: [],
      require_colons: true,
      managed: false,
      available: true,
    });
  });

  it('a sticker and a sticker item', () => {
    expect(
      toApiSticker(GUILD_ID, { id: STICKER_ID, name: 'wave', emoji: '👋', animated: false }),
    ).toStrictEqual({
      id: compatId(STICKER_ID),
      name: 'wave',
      description: null,
      tags: '👋',
      type: 2,
      format_type: 1,
      available: true,
      guild_id: compatId(GUILD_ID),
    });
    expect(toApiStickerItem({ id: STICKER_ID, name: 'wave', animated: true })).toStrictEqual({
      id: compatId(STICKER_ID),
      name: 'wave',
      format_type: 4,
    });
  });
});

describe('channels', () => {
  it('a text channel with its category’s overwrites flattened into its own', () => {
    const channel = toApiChannel(CONTEXT, textChannel);
    expect(channel).toStrictEqual({
      id: compatId(CHANNEL_ID),
      guild_id: compatId(GUILD_ID),
      name: 'general',
      position: 0,
      permission_overwrites: [
        {
          id: compatId(GUILD_ID),
          type: 0,
          allow: '0',
          deny: String(D.SEND_MESSAGES | D.EMBED_LINKS | D.USE_APPLICATION_COMMANDS | D.SEND_POLLS),
        },
        {
          id: compatId(MOD_ROLE_ID),
          type: 0,
          allow: String(D.MANAGE_MESSAGES | D.BYPASS_SLOWMODE),
          deny: '0',
        },
      ],
      nsfw: false,
      flags: 0,
      parent_id: compatId(CATEGORY_ID),
      last_message_id: compatId(MESSAGE_ID),
      rate_limit_per_user: 5,
      type: 0,
      topic: 'Hello',
      default_auto_archive_duration: 10080,
    });
  });

  it('a voice channel: bitrate, user limit, no region; defaults when unknown', () => {
    const voice = toApiChannel(CONTEXT, {
      ...textChannel,
      id: VOICE_ID,
      type: 'voice',
      userLimit: 10,
      bitrate: 96_000,
      nsfw: true,
      categoryOverwrites: undefined,
      overwrites: [],
      rateLimitPerUser: undefined,
      lastMessageId: null,
      parentId: null,
    });
    expect(voice).toMatchObject({
      type: 2,
      bitrate: 96_000,
      user_limit: 10,
      rtc_region: null,
      nsfw: true,
      rate_limit_per_user: 0,
      parent_id: null,
      last_message_id: null,
      permission_overwrites: [],
    });
    const plain = toApiChannel(CONTEXT, { ...textChannel, type: 'voice', userLimit: null });
    expect(plain).toMatchObject({ bitrate: 64_000, user_limit: 0 });
  });

  it('a category has no parent and keeps its own overwrites', () => {
    const category = toApiChannel(CONTEXT, {
      ...textChannel,
      id: CATEGORY_ID,
      type: 'category',
      parentId: null,
      categoryOverwrites: null,
    });
    expect(category).toStrictEqual({
      id: compatId(CATEGORY_ID),
      guild_id: compatId(GUILD_ID),
      name: 'general',
      position: 0,
      permission_overwrites: [
        {
          id: compatId(MOD_ROLE_ID),
          type: 0,
          allow: String(D.MANAGE_MESSAGES | D.BYPASS_SLOWMODE),
          deny: '0',
        },
      ],
      nsfw: false,
      flags: 0,
      type: 4,
      parent_id: null,
    });
  });
});

describe('threads', () => {
  it('an active thread: public, a week to archive, its owner and counts', () => {
    const value = toApiThread(thread, { now: NOW, rateLimitPerUser: 5, memberCount: 80 });
    expectTypeOf(value).toEqualTypeOf<APIThreadChannel>();
    expect(value).toStrictEqual({
      id: compatId(THREAD_ID),
      type: 11,
      guild_id: compatId(GUILD_ID),
      parent_id: compatId(CHANNEL_ID),
      name: 'A thread',
      last_message_id: compatId(THREAD_LAST_ID),
      rate_limit_per_user: 5,
      message_count: 4,
      total_message_sent: 4,
      flags: 0,
      owner_id: compatId(ana.id),
      member_count: 50,
      thread_metadata: {
        archived: false,
        auto_archive_duration: 10080,
        archive_timestamp: '2026-11-13T12:00:00.000Z',
        locked: false,
        create_timestamp: '2026-11-13T12:00:00.000Z',
      },
    });
  });

  it('an inactive one is archived a week after its last activity; no owner, a zero count', () => {
    const old = toApiThread(
      { ...thread, ownerId: null, locked: true, lastMessageId: null },
      { now: NOW + 30 * 86_400_000 },
    );
    expect(old.thread_metadata).toEqual({
      archived: true,
      auto_archive_duration: 10080,
      archive_timestamp: '2026-11-20T12:00:00.000Z',
      locked: true,
      create_timestamp: '2026-11-13T12:00:00.000Z',
    });
    // Both always there: discord.py reads them as required and crashed without them; JDA drops
    // a thread without `member_count`. Unknown, they're the deleted user and 0.
    expect(old.owner_id).toBe(deletedApiUser().id);
    expect(old.member_count).toBe(0);
    expect(toApiThread(thread, { memberCount: 120 }).member_count).toBe(50);
    expect(old.rate_limit_per_user).toBe(0);
    // With the clock of now, by default.
    expect(toApiThread({ ...thread, lastMessageId: null }).thread_metadata?.archived).toBe(true);
  });
});

describe('DMs and groups', () => {
  it('a DM: its channel’s id, no guild, the other as recipient', () => {
    expect(
      toApiPrivateChannel({
        channelId: CHANNEL_ID,
        type: 'dm',
        name: null,
        iconUrl: null,
        ownerId: null,
        recipients: [ana],
        lastMessageId: null,
      }),
    ).toStrictEqual({
      id: compatId(CHANNEL_ID),
      recipients: [{ ...toApiUser(ana) }],
      last_message_id: null,
      flags: 0,
      type: 1,
      name: null,
    });
  });

  it('a group, with and without an owner', () => {
    const group = toApiPrivateChannel({
      channelId: CHANNEL_ID,
      type: 'group',
      name: 'Friends',
      iconUrl: 'https://x/iconos/1/5.png', // spanish-ok: R2 prefix of the objects already stored
      ownerId: ana.id,
      recipients: [bob],
    });
    expect(group).toMatchObject({
      type: 3,
      name: 'Friends',
      icon: '5_png',
      owner_id: compatId(ana.id),
    });
    const orphan = toApiPrivateChannel({
      channelId: CHANNEL_ID,
      type: 'group',
      name: null,
      iconUrl: null,
      ownerId: null,
      recipients: [],
    });
    expect('owner_id' in orphan).toBe(false);
  });
});

describe('guilds', () => {
  it('the guild with what Klang doesn’t have neutral, and every required field', () => {
    const value = toApiGuild(guild, NOW);
    expectTypeOf(value).toEqualTypeOf<APIGuild>();
    expect(value).toMatchObject({
      id: compatId(GUILD_ID),
      name: 'Klang fans',
      owner_id: compatId(ana.id),
      afk_channel_id: null,
      verification_level: 1,
      default_message_notifications: 1,
      explicit_content_filter: 0,
      mfa_level: 0,
      system_channel_id: compatId(CHANNEL_ID),
      system_channel_flags: 0,
      premium_tier: 1,
      approximate_member_count: 3,
      incidents_data: null,
      features: ['PIN_PERMISSION_MIGRATION_COMPLETE', 'ANIMATED_ICON', 'BANNER'],
    });
    expect(value.icon?.startsWith('a_')).toBe(true);
    expect(value.roles.map((role) => role.id)).toEqual([
      compatId(GUILD_ID),
      compatId(MOD_ROLE_ID),
      compatId(BOT_ROLE_ID),
    ]);
    expect(value.emojis).toHaveLength(1);
    expect(value.stickers).toHaveLength(1);
    // Every key a strict library reads is there, even when null.
    for (const key of [
      'splash',
      'discovery_splash',
      'banner',
      'description',
      'widget_channel_id',
      'application_id',
      'rules_channel_id',
      'vanity_url_code',
      'public_updates_channel_id',
      'safety_alerts_channel_id',
      'hub_type',
      'preferred_locale',
      'nsfw_level',
      'premium_progress_bar_enabled',
    ]) {
      expect(value).toHaveProperty(key);
    }
  });

  it('no owner, no system channel, welcomes off, joins paused, tiers clamped', () => {
    const value = toApiGuild(
      {
        ...guild,
        ownerId: null,
        systemChannelId: null,
        welcomeMessages: false,
        tier: 9,
        joinsPause: { until: '2026-11-14T13:00:00.000Z', automatic: true },
        iconUrl: null,
        bannerUrl: null,
      },
      NOW,
    );
    expect(value.owner_id).toBe(compatId(0n));
    expect(value.system_channel_id).toBeNull();
    expect(value.system_channel_flags).toBe(1);
    expect(value.premium_tier).toBe(3);
    expect(value.incidents_data).toEqual({
      invites_disabled_until: '2026-11-14T13:00:00.000Z',
      dms_disabled_until: null,
    });
    expect(value.features).toContain('INVITES_DISABLED');
    expect(toApiGuild({ ...guild, tier: -1 }).premium_tier).toBe(0);
    // A pause that ended says nothing.
    expect(
      toApiGuild(
        { ...guild, joinsPause: { until: '2026-11-14T11:00:00.000Z', automatic: true } },
        NOW,
      ).incidents_data,
    ).toBeNull();
  });

  it('unavailable (READY) and removed (GUILD_DELETE)', () => {
    expect(toApiUnavailableGuild(GUILD_ID)).toEqual({ id: compatId(GUILD_ID), unavailable: true });
    expect(toApiUnavailableGuild(GUILD_ID, false)).toEqual({
      id: compatId(GUILD_ID),
      unavailable: false,
    });
  });

  it('GUILD_CREATE: the guild, its lists, and the empty ones present', () => {
    const policy = guildCreateMembers(0, guild.memberCount);
    const payload = toApiGuildCreate(
      guild,
      {
        joinedAt: '2026-11-01T10:00:00.000Z',
        channels: [toApiChannel(CONTEXT, textChannel)],
        threads: [toApiThread(thread, { now: NOW })],
        members: [toApiMember(CONTEXT, member(botUser, [BOT_ROLE_ID]))],
        large: policy.large,
      },
      NOW,
    );
    expectTypeOf(payload).toEqualTypeOf<GatewayGuildCreateDispatchData>();
    expect(payload).toMatchObject({
      id: compatId(GUILD_ID),
      joined_at: '2026-11-01T10:00:00.000Z',
      large: false,
      unavailable: false,
      member_count: 3,
      voice_states: [],
      presences: [],
      stage_instances: [],
      guild_scheduled_events: [],
      soundboard_sounds: [],
    });
    expect(payload.channels).toHaveLength(1);
    expect(payload.threads).toHaveLength(1);
    expect(payload.members[0]?.user.id).toBe(compatId(BOT_ID));
    expect(EVERYONE_ID).not.toBe(GUILD_ID);
    // By default it uses the clock of now.
    expect(
      toApiGuildCreate(guild, { joinedAt: '', channels: [], threads: [], members: [], large: true })
        .large,
    ).toBe(true);
  });
});

describe('invites', () => {
  const invite = {
    code: 'abc23def',
    guildId: GUILD_ID,
    channelId: CHANNEL_ID,
    inviterId: ana.id,
    maxUses: 10,
    uses: 2,
    expiresAt: '2026-11-15T12:00:00.000Z',
    createdAt: '2026-11-14T12:00:00.000Z',
  };

  it('the basics, with max_age from its creation and expiry', () => {
    const value = toApiInvite(invite, {
      guild,
      channel: { id: CHANNEL_ID, name: 'general', type: 'text' },
      inviter: ana,
    });
    expectTypeOf(value).toEqualTypeOf<APIExtendedInvite>();
    expect(value).toMatchObject({
      code: 'abc23def',
      type: 0,
      channel: { id: compatId(CHANNEL_ID), name: 'general', type: 0 },
      expires_at: '2026-11-15T12:00:00.000Z',
      uses: 2,
      max_uses: 10,
      max_age: 86_400,
      temporary: false,
      created_at: '2026-11-14T12:00:00.000Z',
    });
    expect(value.guild?.id).toBe(compatId(GUILD_ID));
    expect(value.inviter?.id).toBe(compatId(ana.id));
  });

  it('one that never expires, to a voice channel, without an inviter', () => {
    const value = toApiInvite(
      { ...invite, expiresAt: null },
      { guild, channel: { id: VOICE_ID, name: 'Voice', type: 'voice' }, inviter: null },
    );
    expect(value.max_age).toBe(0);
    expect(value.channel?.type).toBe(2);
    expect('inviter' in value).toBe(false);
  });

  it('as anyone with the code reads it: no metadata, counts on request, a custom link without a channel', () => {
    const value = toApiInvitePreview(
      { code: 'our-server', expiresAt: null },
      { guild, channel: null, inviter: null, counts: { members: 12, online: 3 } },
    );
    expectTypeOf(value).toEqualTypeOf<APIInvite>();
    expect(value).toMatchObject({
      code: 'our-server',
      channel: null,
      expires_at: null,
      approximate_member_count: 12,
      approximate_presence_count: 3,
    });
    expect('uses' in value).toBe(false);
    expect('inviter' in value).toBe(false);
    const plain = toApiInvitePreview(
      { code: 'abc23def', expiresAt: '2026-11-15T12:00:00.000Z' },
      { guild, channel: { id: CHANNEL_ID, name: 'general', type: 'text' }, inviter: ana },
    );
    expect('approximate_member_count' in plain).toBe(false);
    expect(plain.inviter?.id).toBe(compatId(ana.id));
  });
});
