import { MessageFlag, messageTypeSchema, UserFlag } from '@klang/shared';
import {
  ApplicationFlags,
  ChannelType,
  GuildFeature,
  GuildMemberFlags,
  GuildVerificationLevel,
  MessageFlags,
  MessageReferenceType,
  MessageType,
  StickerFormatType,
  UserFlags,
} from 'discord-api-types/v10';
import { describe, expect, it } from 'vitest';

import {
  ApiApplicationFlag,
  ApiChannelType,
  ApiGuildFeature,
  ApiGuildMemberFlag,
  ApiMessageFlag,
  ApiMessageReferenceType,
  ApiMessageType,
  ApiStickerFormat,
  ApiUserFlag,
  fromApiChannelType,
  fromApiMessageFlags,
  joinsPausedNow,
  toApiChannelType,
  toApiGuildFeatures,
  toApiMemberFlags,
  toApiMessageFlags,
  toApiMessageType,
  toApiStickerFormat,
  toApiUserFlags,
  toApiVerificationLevel,
} from './types.js';

describe('the numbers are Discord’s (checked against discord-api-types)', () => {
  it('channel types', () => {
    expect(ApiChannelType).toEqual({
      GUILD_TEXT: ChannelType.GuildText,
      DM: ChannelType.DM,
      GUILD_VOICE: ChannelType.GuildVoice,
      GROUP_DM: ChannelType.GroupDM,
      GUILD_CATEGORY: ChannelType.GuildCategory,
      GUILD_ANNOUNCEMENT: ChannelType.GuildAnnouncement,
      ANNOUNCEMENT_THREAD: ChannelType.AnnouncementThread,
      PUBLIC_THREAD: ChannelType.PublicThread,
      PRIVATE_THREAD: ChannelType.PrivateThread,
      GUILD_STAGE_VOICE: ChannelType.GuildStageVoice,
      GUILD_DIRECTORY: ChannelType.GuildDirectory,
      GUILD_FORUM: ChannelType.GuildForum,
      GUILD_MEDIA: ChannelType.GuildMedia,
    });
  });

  it('message types (thread created 18, reply 19, AutoMod 24 and poll result 46 verified)', () => {
    expect(ApiMessageType).toEqual({
      DEFAULT: MessageType.Default,
      RECIPIENT_ADD: MessageType.RecipientAdd,
      RECIPIENT_REMOVE: MessageType.RecipientRemove,
      CALL: MessageType.Call,
      CHANNEL_NAME_CHANGE: MessageType.ChannelNameChange,
      CHANNEL_ICON_CHANGE: MessageType.ChannelIconChange,
      CHANNEL_PINNED_MESSAGE: MessageType.ChannelPinnedMessage,
      USER_JOIN: MessageType.UserJoin,
      THREAD_CREATED: MessageType.ThreadCreated,
      REPLY: MessageType.Reply,
      CHAT_INPUT_COMMAND: MessageType.ChatInputCommand,
      THREAD_STARTER_MESSAGE: MessageType.ThreadStarterMessage,
      CONTEXT_MENU_COMMAND: MessageType.ContextMenuCommand,
      AUTO_MODERATION_ACTION: MessageType.AutoModerationAction,
      POLL_RESULT: MessageType.PollResult,
    });
  });

  it('message flags, and Klang’s shared ones have the same number', () => {
    expect(ApiMessageFlag).toEqual({
      CROSSPOSTED: MessageFlags.Crossposted,
      IS_CROSSPOST: MessageFlags.IsCrosspost,
      SUPPRESS_EMBEDS: MessageFlags.SuppressEmbeds,
      SOURCE_MESSAGE_DELETED: MessageFlags.SourceMessageDeleted,
      URGENT: MessageFlags.Urgent,
      HAS_THREAD: MessageFlags.HasThread,
      EPHEMERAL: MessageFlags.Ephemeral,
      LOADING: MessageFlags.Loading,
      FAILED_TO_MENTION_SOME_ROLES_IN_THREAD: MessageFlags.FailedToMentionSomeRolesInThread,
      SUPPRESS_NOTIFICATIONS: MessageFlags.SuppressNotifications,
      IS_VOICE_MESSAGE: MessageFlags.IsVoiceMessage,
      HAS_SNAPSHOT: MessageFlags.HasSnapshot,
      IS_COMPONENTS_V2: MessageFlags.IsComponentsV2,
    });
    expect(MessageFlag.SUPPRESS_EMBEDS).toBe(MessageFlags.SuppressEmbeds);
    expect(MessageFlag.HAS_THREAD).toBe(MessageFlags.HasThread);
    expect(MessageFlag.EPHEMERAL).toBe(MessageFlags.Ephemeral);
  });

  it('user, member and application flags', () => {
    expect(ApiUserFlag).toEqual({
      STAFF: UserFlags.Staff,
      PARTNER: UserFlags.Partner,
      PREMIUM_EARLY_SUPPORTER: UserFlags.PremiumEarlySupporter,
      VERIFIED_BOT: UserFlags.VerifiedBot,
      VERIFIED_DEVELOPER: UserFlags.VerifiedDeveloper,
      BOT_HTTP_INTERACTIONS: UserFlags.BotHTTPInteractions,
    });
    expect(ApiGuildMemberFlag).toEqual({
      DID_REJOIN: GuildMemberFlags.DidRejoin,
      COMPLETED_ONBOARDING: GuildMemberFlags.CompletedOnboarding,
      BYPASSES_VERIFICATION: GuildMemberFlags.BypassesVerification,
      STARTED_ONBOARDING: GuildMemberFlags.StartedOnboarding,
    });
    expect(ApiApplicationFlag).toEqual({
      GATEWAY_PRESENCE: ApplicationFlags.GatewayPresence,
      GATEWAY_PRESENCE_LIMITED: ApplicationFlags.GatewayPresenceLimited,
      GATEWAY_GUILD_MEMBERS: ApplicationFlags.GatewayGuildMembers,
      GATEWAY_GUILD_MEMBERS_LIMITED: ApplicationFlags.GatewayGuildMembersLimited,
      GATEWAY_MESSAGE_CONTENT: ApplicationFlags.GatewayMessageContent,
      GATEWAY_MESSAGE_CONTENT_LIMITED: ApplicationFlags.GatewayMessageContentLimited,
    });
  });

  it('stickers, references, features and verification levels', () => {
    expect(ApiStickerFormat).toEqual({
      PNG: StickerFormatType.PNG,
      APNG: StickerFormatType.APNG,
      LOTTIE: StickerFormatType.Lottie,
      GIF: StickerFormatType.GIF,
    });
    expect(ApiMessageReferenceType).toEqual({
      DEFAULT: MessageReferenceType.Default,
      FORWARD: MessageReferenceType.Forward,
    });
    const known = new Set<string>(Object.values(GuildFeature));
    for (const feature of Object.values(ApiGuildFeature)) expect(known.has(feature)).toBe(true);
    expect([
      toApiVerificationLevel('none'),
      toApiVerificationLevel('registered'),
      toApiVerificationLevel('email'),
      toApiVerificationLevel('account_age'),
      toApiVerificationLevel('member_age'),
    ]).toEqual([
      GuildVerificationLevel.None,
      GuildVerificationLevel.Low,
      GuildVerificationLevel.Low,
      GuildVerificationLevel.Medium,
      GuildVerificationLevel.High,
    ]);
  });
});

describe('Klang’s types and flags as Discord’s', () => {
  it('channel types, both ways; what Klang lacks is null', () => {
    expect(toApiChannelType('text')).toBe(0);
    expect(toApiChannelType('voice')).toBe(2);
    expect(toApiChannelType('category')).toBe(4);
    expect(toApiChannelType('thread')).toBe(11);
    expect(toApiChannelType('dm')).toBe(1);
    expect(toApiChannelType('group')).toBe(3);
    for (const type of ['text', 'voice', 'category', 'thread', 'dm', 'group'] as const) {
      expect(fromApiChannelType(toApiChannelType(type))).toBe(type);
    }
    for (const missing of [5, 10, 12, 13, 14, 15, 16, 99]) {
      expect(fromApiChannelType(missing)).toBeNull();
    }
  });

  it('every Klang message type has a number; panels and tickets are DEFAULT', () => {
    const expected: Record<string, number> = {
      default: 0,
      reply: 19,
      member_join: 7,
      call_started: 3,
      pin: 6,
      automod_alert: 24,
      role_panel: 0,
      ticket_panel: 0,
      ticket_event: 0,
      thread_created: 18,
      poll_result: 46,
      chat_input_command: 20,
      context_menu_command: 23,
    };
    for (const type of messageTypeSchema.options)
      expect(toApiMessageType(type)).toBe(expected[type]);
    expect(Object.keys(expected).sort()).toEqual([...messageTypeSchema.options].sort());
  });

  it('message flags: Klang’s own never go out; SUPPRESS_EMBEDS and IS_COMPONENTS_V2 come in', () => {
    const all =
      MessageFlag.SUPPRESS_EMBEDS |
      MessageFlag.HAS_THREAD |
      MessageFlag.EPHEMERAL |
      MessageFlag.IS_COMPONENTS_V2 |
      MessageFlag.REMOVED |
      MessageFlag.HAS_POLL;
    expect(MessageFlag.IS_COMPONENTS_V2).toBe(MessageFlags.IsComponentsV2);
    expect(toApiMessageFlags(all)).toBe(
      MessageFlags.SuppressEmbeds |
        MessageFlags.HasThread |
        MessageFlags.Ephemeral |
        MessageFlags.IsComponentsV2,
    );
    expect(
      fromApiMessageFlags(
        MessageFlags.SuppressEmbeds |
          MessageFlags.SuppressNotifications |
          MessageFlags.IsComponentsV2,
      ),
    ).toBe(MessageFlag.SUPPRESS_EMBEDS | MessageFlag.IS_COMPONENTS_V2);
    expect(fromApiMessageFlags(MessageFlags.Ephemeral)).toBe(0);
    expect(fromApiMessageFlags(MessageFlags.HasThread)).toBe(0);
  });

  it('user flags only where they fit', () => {
    expect(toApiUserFlags('0')).toBe(0);
    expect(toApiUserFlags(UserFlag.STAFF | UserFlag.EARLY_SUPPORTER)).toBe(
      UserFlags.Staff | UserFlags.PremiumEarlySupporter,
    );
    expect(toApiUserFlags(String(UserFlag.VERIFIED | UserFlag.SUBSCRIBER))).toBe(0);
    expect(toApiUserFlags('0', { verifiedBot: true })).toBe(UserFlags.VerifiedBot);
  });

  it('a bot the staff verified is a verified bot, from its own badge (0.0.28, D.10)', () => {
    expect(toApiUserFlags(String(UserFlag.VERIFIED_BOT))).toBe(UserFlags.VerifiedBot);
    expect(toApiUserFlags(UserFlag.VERIFIED_BOT | UserFlag.STAFF)).toBe(
      UserFlags.VerifiedBot | UserFlags.Staff,
    );
  });

  it('a bot member bypasses verification; a person doesn’t', () => {
    expect(toApiMemberFlags({ bot: true })).toBe(GuildMemberFlags.BypassesVerification);
    expect(toApiMemberFlags({ bot: false })).toBe(0);
  });

  it('a sticker that moves is a GIF; one that doesn’t, a PNG', () => {
    expect(toApiStickerFormat(true)).toBe(StickerFormatType.GIF);
    expect(toApiStickerFormat(false)).toBe(StickerFormatType.PNG);
  });
});

describe('guild features', () => {
  const now = Date.parse('2026-11-14T12:00:00Z');
  const plain = { iconUrl: null, bannerUrl: null, raidAlerts: true, joinsPause: null };

  it('a plain server only says that pinning is its own permission', () => {
    expect(toApiGuildFeatures(plain, now)).toEqual(['PIN_PERMISSION_MIGRATION_COMPLETE']);
  });

  it('animated icon and banner, joins paused and raid alerts off', () => {
    expect(
      toApiGuildFeatures(
        {
          iconUrl: 'https://x/iconos/1/a_2.gif', // spanish-ok: R2 prefix of the objects already stored
          bannerUrl: 'https://x/banners-de-servidor/1/a_3.gif', // spanish-ok: R2 prefix of the objects already stored
          raidAlerts: false,
          joinsPause: { until: null, automatic: true },
        },
        now,
      ),
    ).toEqual([
      'PIN_PERMISSION_MIGRATION_COMPLETE',
      'ANIMATED_ICON',
      'BANNER',
      'ANIMATED_BANNER',
      'INVITES_DISABLED',
      'RAID_ALERTS_DISABLED',
    ]);
    expect(toApiGuildFeatures({ ...plain, bannerUrl: 'https://x/banners/1/3.png' })).toContain(
      'BANNER',
    );
  });

  it('a pause that already ended isn’t one', () => {
    expect(joinsPausedNow(null, now)).toBe(false);
    expect(joinsPausedNow({ until: '2026-11-14T11:00:00Z', automatic: false }, now)).toBe(false);
    expect(joinsPausedNow({ until: '2026-11-14T13:00:00Z', automatic: false }, now)).toBe(true);
    expect(joinsPausedNow({ until: null, automatic: false }, now)).toBe(true);
  });
});
