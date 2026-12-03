import { describe, expect, it } from 'vitest';

import {
  GatewayEvent,
  channelTicketUpdatePayloadSchema,
  guildRaidAlertPayloadSchema,
  messageAckBulkPayloadSchema,
  messageAckPayloadSchema,
  messageReactionRemoveAllPayloadSchema,
  messageReactionRemoveEmojiPayloadSchema,
  cameraQualityWarningPayloadSchema,
  cameraRevokedPayloadSchema,
  screenShareQualityWarningPayloadSchema,
  screenShareRevokedPayloadSchema,
  isSessionRevoked,
  sessionsRevokedPayloadSchema,
  sessionsUpdatePayloadSchema,
  readyPayloadSchema,
  userNotificationLevelUpdatePayloadSchema,
  applicationCommandsUpdatePayloadSchema,
  ephemeralMessageDeletePayloadSchema,
  ephemeralMessagePayloadSchema,
  interactionAutocompleteResultPayloadSchema,
  interactionDeferredPayloadSchema,
  interactionFailurePayloadSchema,
  interactionModalPayloadSchema,
  interactionSuccessPayloadSchema,
  messageCreatePayloadSchema,
} from './events.js';

describe('SESSIONS_UPDATE', () => {
  it('carries nothing: the list is fetched again', () => {
    expect(GatewayEvent.SESSIONS_UPDATE).toBe('SESSIONS_UPDATE');
    expect(sessionsUpdatePayloadSchema.safeParse({}).success).toBe(true);
    expect(sessionsUpdatePayloadSchema.safeParse({ sessionIds: ['1'] }).success).toBe(false);
  });
});

describe('SESSIONS_REVOKED', () => {
  it('accepts the three shapes and nothing else', () => {
    expect(sessionsRevokedPayloadSchema.safeParse({ keepSessionId: '1' }).success).toBe(true);
    expect(sessionsRevokedPayloadSchema.safeParse({ keepSessionId: null }).success).toBe(true);
    expect(sessionsRevokedPayloadSchema.safeParse({ sessionIds: ['1', '2'] }).success).toBe(true);
    expect(sessionsRevokedPayloadSchema.safeParse({}).success).toBe(false);
    expect(sessionsRevokedPayloadSchema.safeParse({ sessionIds: [] }).success).toBe(false);
  });

  it('all but one: closes the others and those of an unknown session', () => {
    const payload = { keepSessionId: '1' };
    expect(isSessionRevoked(payload, '1')).toBe(false);
    expect(isSessionRevoked(payload, '2')).toBe(true);
    expect(isSessionRevoked(payload, null)).toBe(true);
  });

  it('all: none is kept', () => {
    const payload = { keepSessionId: null };
    expect(isSessionRevoked(payload, '1')).toBe(true);
    expect(isSessionRevoked(payload, null)).toBe(true);
  });

  it('only some: those in the list, never an unknown one', () => {
    const payload = { sessionIds: ['2', '3'] };
    expect(isSessionRevoked(payload, '1')).toBe(false);
    expect(isSessionRevoked(payload, '3')).toBe(true);
    expect(isSessionRevoked(payload, null)).toBe(false);
  });
});

describe('CHANNEL_TICKET_UPDATE', () => {
  it('carries the channel (to filter it by VIEW_CHANNEL) and the whole ticket', () => {
    const payload = {
      guildId: '1',
      channelId: '2',
      ticket: { number: 42, status: 'open', claimedBy: '3', openedBy: '4' },
    };
    expect(channelTicketUpdatePayloadSchema.safeParse(payload).success).toBe(true);
    expect(
      channelTicketUpdatePayloadSchema.safeParse({ ...payload, ticket: { number: 42 } }).success,
    ).toBe(false);
    const { channelId: _channel, ...withoutChannel } = payload;
    expect(channelTicketUpdatePayloadSchema.safeParse(withoutChannel).success).toBe(false);
  });
});

describe('removing reactions (MESSAGE_REACTION_REMOVE_EMOJI and _ALL)', () => {
  const base = { messageId: '1', channelId: '2', guildId: '3' };

  it('carry the channel and the server (to filter them by VIEW_CHANNEL) and the message', () => {
    expect(
      messageReactionRemoveEmojiPayloadSchema.safeParse({ ...base, emoji: '👍' }).success,
    ).toBe(true);
    expect(messageReactionRemoveAllPayloadSchema.safeParse(base).success).toBe(true);
    const { channelId: _channel, ...withoutChannel } = base;
    expect(
      messageReactionRemoveEmojiPayloadSchema.safeParse({ ...withoutChannel, emoji: '👍' }).success,
    ).toBe(false);
    expect(messageReactionRemoveAllPayloadSchema.safeParse(withoutChannel).success).toBe(false);
  });

  it('the one-emoji one, with its emoji', () => {
    expect(messageReactionRemoveEmojiPayloadSchema.safeParse(base).success).toBe(false);
  });

  it('are named as in Discord', () => {
    expect(GatewayEvent.MESSAGE_REACTION_REMOVE_EMOJI).toBe('MESSAGE_REACTION_REMOVE_EMOJI');
    expect(GatewayEvent.MESSAGE_REACTION_REMOVE_ALL).toBe('MESSAGE_REACTION_REMOVE_ALL');
  });
});

describe('MESSAGE_ACK', () => {
  it('carries only the channel and the message', () => {
    expect(messageAckPayloadSchema.safeParse({ channelId: '1', messageId: '2' }).success).toBe(
      true,
    );
    expect(messageAckPayloadSchema.safeParse({ channelId: '1' }).success).toBe(false);
    expect(messageAckPayloadSchema.safeParse({ channelId: '1', messageId: 'x' }).success).toBe(
      false,
    );
  });

  it('"Mark unread" is the same event, with `manual` and the recomputed counter', () => {
    expect(
      messageAckPayloadSchema.safeParse({
        channelId: '1',
        messageId: '2',
        manual: true,
        mentionCount: 3,
      }).success,
    ).toBe(true);
    expect(
      messageAckPayloadSchema.safeParse({ channelId: '1', messageId: '2', manual: false }).success,
    ).toBe(false);
    expect(
      messageAckPayloadSchema.safeParse({ channelId: '1', messageId: '2', mentionCount: -1 })
        .success,
    ).toBe(false);
  });

  it('is named as in Discord', () => {
    expect(GatewayEvent.MESSAGE_ACK).toBe('MESSAGE_ACK');
  });
});

describe('MESSAGE_ACK_BULK', () => {
  it('carries the list of read channels, each one like a MESSAGE_ACK', () => {
    expect(
      messageAckBulkPayloadSchema.safeParse({
        readStates: [
          { channelId: '1', messageId: '2' },
          { channelId: '3', messageId: '4' },
        ],
      }).success,
    ).toBe(true);
    expect(
      messageAckBulkPayloadSchema.safeParse({ readStates: [{ channelId: '1' }] }).success,
    ).toBe(false);
    expect(messageAckBulkPayloadSchema.safeParse({}).success).toBe(false);
  });
});

describe('enforced screen share quality (SCREEN_SHARE_QUALITY_WARNING and _REVOKED)', () => {
  const allowed = { width: 1280, height: 720, fps: 30 };

  it('the warning carries where, what is allowed and the grace period', () => {
    const payload = { guildId: '1', channelId: '2', allowed, graceSeconds: 45 };
    expect(screenShareQualityWarningPayloadSchema.safeParse(payload).success).toBe(true);
    expect(
      screenShareQualityWarningPayloadSchema.safeParse({ ...payload, graceSeconds: 0 }).success,
    ).toBe(false);
    expect(
      screenShareQualityWarningPayloadSchema.safeParse({ ...payload, allowed: { width: 1280 } })
        .success,
    ).toBe(false);
  });

  it('the revocation carries until when', () => {
    const revoked = { guildId: '1', channelId: '2', allowed, until: '2026-10-21T10:00:00.000Z' };
    expect(screenShareRevokedPayloadSchema.safeParse(revoked).success).toBe(true);
    const { until: _until, ...withoutUntil } = revoked;
    expect(screenShareRevokedPayloadSchema.safeParse(withoutUntil).success).toBe(false);
    expect(GatewayEvent.SCREEN_SHARE_REVOKED).toBe('SCREEN_SHARE_REVOKED');
  });
});

describe('enforced camera quality (CAMERA_QUALITY_WARNING and _REVOKED)', () => {
  const allowed = { width: 1280, height: 720, fps: 30 };

  it('the warning and the revocation carry the same as the screen share ones', () => {
    const payload = { guildId: '1', channelId: '2', allowed, graceSeconds: 45 };
    expect(cameraQualityWarningPayloadSchema.safeParse(payload).success).toBe(true);
    expect(
      cameraQualityWarningPayloadSchema.safeParse({ ...payload, graceSeconds: -1 }).success,
    ).toBe(false);
    const revoked = { guildId: '1', channelId: '2', allowed, until: '2026-10-24T10:00:00.000Z' };
    expect(cameraRevokedPayloadSchema.safeParse(revoked).success).toBe(true);
    const { until: _until, ...withoutUntil } = revoked;
    expect(cameraRevokedPayloadSchema.safeParse(withoutUntil).success).toBe(false);
  });

  it('with their own name, different from the screen share one', () => {
    expect(GatewayEvent.CAMERA_QUALITY_WARNING).toBe('CAMERA_QUALITY_WARNING');
    expect(GatewayEvent.CAMERA_REVOKED).toBe('CAMERA_REVOKED');
  });
});

describe('GUILD_RAID_ALERT', () => {
  it('carries the server (no channel: MANAGE_GUILD filters it), the joins, the window and until when', () => {
    const payload = {
      guildId: '1',
      joins: 15,
      windowSeconds: 60,
      until: '2026-10-24T13:00:00.000Z',
    };
    expect(guildRaidAlertPayloadSchema.parse(payload)).toEqual(payload);
    expect(guildRaidAlertPayloadSchema.safeParse({ ...payload, until: undefined }).success).toBe(
      false,
    );
    // No `channelId`: it isn't a channel's, and the gateway doesn't pass it through VIEW_CHANNEL.
    expect('channelId' in guildRaidAlertPayloadSchema.shape).toBe(false);
    expect(GatewayEvent.GUILD_RAID_ALERT).toBe('GUILD_RAID_ALERT');
  });
});

describe('READY.instance (Klang 0.0.30; bots, 0.0.31)', () => {
  const instance = readyPayloadSchema.shape.instance;
  const self = {
    edition: 'self',
    billing: false,
    discovery: false,
    email: false,
    termsUrl: null,
    privacyUrl: null,
    contactEmail: null,
    limits: {},
  };

  it('says whether bots exist here, on or off', () => {
    expect(instance.parse({ ...self, bots: false })?.bots).toBe(false);
    expect(instance.parse({ ...self, bots: true })?.bots).toBe(true);
    expect(instance.safeParse({ ...self, bots: 'no' }).success).toBe(false);
  });

  it('a 0.0.30 gateway does not send it, and one from before sends no instance at all', () => {
    expect(instance.parse(self)?.bots).toBeUndefined();
    expect(instance.parse(undefined)).toBeUndefined();
  });
});

describe('USER_NOTIFICATION_LEVEL_UPDATE (Klang 0.0.24)', () => {
  it('carries the server and the level as it ended up, one of the three', () => {
    for (const level of ['all', 'mentions', 'nothing']) {
      expect(userNotificationLevelUpdatePayloadSchema.parse({ guildId: '1', level })).toEqual({
        guildId: '1',
        level,
      });
    }
    expect(
      userNotificationLevelUpdatePayloadSchema.safeParse({ guildId: '1', level: 'loud' }).success,
    ).toBe(false);
    expect(GatewayEvent.USER_NOTIFICATION_LEVEL_UPDATE).toBe('USER_NOTIFICATION_LEVEL_UPDATE');
  });

  it('the READY carries them optionally: a 0.0.23 gateway does not send them', () => {
    const levels = readyPayloadSchema.shape.notificationLevels;
    expect(levels.parse(undefined)).toBeUndefined();
    expect(levels.parse([{ guildId: '1', level: 'all' }])).toEqual([
      { guildId: '1', level: 'all' },
    ]);
  });
});

describe('commands and interactions (0.0.26)', () => {
  const state = { id: '1', nonce: 'n-1', channelId: '2', applicationId: '3' };

  it('the names are the documented ones', () => {
    expect(
      [
        GatewayEvent.INTERACTION_SUCCESS,
        GatewayEvent.INTERACTION_DEFERRED,
        GatewayEvent.INTERACTION_FAILURE,
        GatewayEvent.INTERACTION_AUTOCOMPLETE_RESULT,
        GatewayEvent.EPHEMERAL_MESSAGE_CREATE,
        GatewayEvent.EPHEMERAL_MESSAGE_UPDATE,
        GatewayEvent.EPHEMERAL_MESSAGE_DELETE,
        GatewayEvent.APPLICATION_COMMANDS_UPDATE,
      ].every((name) => /^[A-Z_]+$/.test(name)),
    ).toBe(true);
  });

  it('the states carry the interaction, the nonce (or null), the channel and the app', () => {
    expect(interactionSuccessPayloadSchema.safeParse(state).success).toBe(true);
    expect(interactionSuccessPayloadSchema.safeParse({ ...state, nonce: null }).success).toBe(true);
    expect(interactionSuccessPayloadSchema.safeParse({ ...state, nonce: undefined }).success).toBe(
      false,
    );
    expect(interactionDeferredPayloadSchema.safeParse({ ...state, ephemeral: true }).success).toBe(
      true,
    );
    expect(interactionDeferredPayloadSchema.safeParse(state).success).toBe(false);
    expect(interactionFailurePayloadSchema.safeParse({ ...state, reason: 'timeout' }).success).toBe(
      true,
    );
    expect(interactionFailurePayloadSchema.safeParse({ ...state, reason: 'other' }).success).toBe(
      false,
    );
  });

  it('autocomplete: up to 25 suggestions', () => {
    const choices = Array.from({ length: 25 }, (_, i) => ({ name: `c${String(i)}`, value: i }));
    const base = { id: '1', nonce: null, channelId: '2' };
    expect(interactionAutocompleteResultPayloadSchema.safeParse({ ...base, choices }).success).toBe(
      true,
    );
    expect(
      interactionAutocompleteResultPayloadSchema.safeParse({
        ...base,
        choices: [...choices, { name: 'x', value: 'x' }],
      }).success,
    ).toBe(false);
  });

  it('an ephemeral message is a Message; deleting one and the commands update carry ids only', () => {
    expect(ephemeralMessageDeletePayloadSchema.safeParse({ id: '1', channelId: '2' }).success).toBe(
      true,
    );
    expect(applicationCommandsUpdatePayloadSchema.safeParse({ guildId: '1' }).success).toBe(true);
    expect(applicationCommandsUpdatePayloadSchema.safeParse({}).success).toBe(false);
    expect(
      ephemeralMessagePayloadSchema.safeParse({
        id: '10',
        channelId: '2',
        guildId: '5',
        author: null,
        type: 'chat_input_command',
        content: 'Rolled a 4',
        replyToId: null,
        mentionsEveryone: false,
        mentionUserIds: [],
        mentionRoleIds: [],
        flags: 64,
        attachments: [],
        reactions: [],
        embeds: [],
        editedAt: null,
        deletedAt: null,
        createdAt: '2026-11-25T10:00:00.000Z',
        call: null,
        pinnedAt: null,
        automod: null,
        applicationId: '3',
        interactionMetadata: { id: '1', type: 2, userId: '4', name: 'dado' },
        nonce: 'n-1',
      }).success,
    ).toBe(true);
  });
});

describe('components and modals (0.0.27)', () => {
  const message = {
    id: '10',
    channelId: '2',
    guildId: '5',
    author: null,
    type: 'default',
    content: '',
    replyToId: null,
    mentionsEveryone: false,
    mentionUserIds: [],
    mentionRoleIds: [],
    flags: 1 << 15,
    attachments: [],
    reactions: [],
    embeds: [],
    editedAt: null,
    deletedAt: null,
    createdAt: '2026-11-26T10:00:00.000Z',
    call: null,
    pinnedAt: null,
    automod: null,
  };

  it('a message carries its components only when it has some', () => {
    expect(messageCreatePayloadSchema.safeParse(message).success).toBe(true);
    const withComponents = {
      ...message,
      components: [
        { type: 10, id: 1, content: 'Pick a role' },
        {
          type: 9,
          id: 2,
          components: [{ type: 10, id: 3, content: 'Beside' }],
          accessory: {
            type: 11,
            id: 4,
            media: {
              url: 'https://images.example.com/a.png',
              proxyUrl: 'https://img.klangcdn.com/x',
            },
          },
        },
        { type: 13, id: 5, file: { attachmentId: '20' } },
        {
          type: 1,
          id: 6,
          components: [{ type: 2, id: 7, style: 1, label: 'Red', customId: 'red' }],
        },
      ],
    };
    expect(messageCreatePayloadSchema.safeParse(withComponents).success).toBe(true);
    expect(
      messageCreatePayloadSchema.safeParse({ ...message, components: [{ type: 99 }] }).success,
    ).toBe(false);
  });

  it('INTERACTION_MODAL: the interaction, the nonce, the channel, the app and the modal', () => {
    expect(GatewayEvent.INTERACTION_MODAL).toBe('INTERACTION_MODAL');
    const modal = {
      id: '1',
      nonce: 'n-1',
      channelId: '2',
      applicationId: '3',
      customId: 'signup',
      title: 'Sign up',
      components: [
        { type: 10, id: 1, content: 'Hi' },
        {
          type: 18,
          id: 2,
          label: 'Name',
          component: { type: 4, id: 3, customId: 'name', style: 1 },
        },
      ],
    };
    expect(interactionModalPayloadSchema.safeParse(modal).success).toBe(true);
    expect(interactionModalPayloadSchema.safeParse({ ...modal, nonce: null }).success).toBe(true);
    expect(
      interactionModalPayloadSchema.safeParse({ ...modal, components: undefined }).success,
    ).toBe(false);
  });
});
