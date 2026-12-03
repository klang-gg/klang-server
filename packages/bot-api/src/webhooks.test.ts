import { describe, expect, it } from 'vitest';

import { ApiAuditLogEvent } from './audit-log.js';
import {
  toApiAuditLogEntryEvent,
  toApiThreadListSyncEvent,
  toApiThreadMembersUpdateEvent,
} from './events.js';
import { STICKER_FALLBACK_EMOJI, createStickerFormSchema } from './expressions.js';
import { compatId } from './ids.js';
import { receivesEvent } from './intents.js';
import { toApiAttachment } from './messages.js';
import {
  ANA_ID,
  ATTACHMENT_ID,
  BOT_ID,
  CHANNEL_ID,
  CONTEXT,
  GUILD_ID,
  THREAD_ID,
  WEBHOOK_ID,
  ana,
} from './testing/fixtures.js';
import {
  WEBHOOK_AVATAR_DATA_MAX_BYTES,
  createWebhookBodySchema,
  modifyWebhookBodySchema,
  toApiWebhook,
  toApiWebhooksUpdateEvent,
} from './webhooks.js';

/** Klang 0.0.28, U6: webhooks, stickers' forms, alt text and the three new events. */
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const GUILDS = 1 << 0;
const GUILD_MODERATION = 1 << 2;
const GUILD_WEBHOOKS = 1 << 5;

describe('webhook bodies', () => {
  it('create: Klang’s name rules and Discord’s image data', () => {
    const avatar = `data:image/png;base64,${PNG_BASE64}`;
    expect(createWebhookBodySchema.parse({ name: '  Deploys ', avatar })).toEqual({
      name: 'Deploys',
      avatar: PNG_BASE64,
    });
    expect(createWebhookBodySchema.parse({ name: 'CI', avatar: null })).toEqual({
      name: 'CI',
      avatar: null,
    });
    for (const name of ['', 'everyone', 'Klang bot', 'x'.repeat(81)]) {
      expect(createWebhookBodySchema.safeParse({ name }).success, name).toBe(false);
    }
    expect(
      createWebhookBodySchema.safeParse({ name: 'CI', avatar: 'https://example.com/a.png' })
        .success,
    ).toBe(false);
    const tooBig = 'A'.repeat(Math.ceil((WEBHOOK_AVATAR_DATA_MAX_BYTES * 4) / 3) + 8);
    expect(
      createWebhookBodySchema.safeParse({ name: 'CI', avatar: `data:image/png;base64,${tooBig}` })
        .success,
    ).toBe(false);
  });

  it('modify: each field optional, the channel as either id, null removes the avatar', () => {
    expect(modifyWebhookBodySchema.parse({})).toEqual({});
    expect(
      modifyWebhookBodySchema.parse({ channel_id: compatId(CHANNEL_ID), avatar: null }),
    ).toEqual({ channel_id: CHANNEL_ID, avatar: null });
    expect(modifyWebhookBodySchema.safeParse({ channel_id: 'general' }).success).toBe(false);
  });
});

describe('the webhook object', () => {
  it('type 1 with compatible ids, its creator, its avatar’s hash, its token and its URL', () => {
    const webhook = toApiWebhook({
      id: WEBHOOK_ID,
      guildId: GUILD_ID,
      channelId: CHANNEL_ID,
      name: 'Deploys',
      avatarUrl: `https://cdn.klang/webhooks/${WEBHOOK_ID}/2918374650123.png`,
      creator: ana,
      token: 'secret-token',
      url: 'https://api.klang/api/webhooks/1/secret-token',
    });
    expect(webhook).toMatchObject({
      id: compatId(WEBHOOK_ID),
      type: 1,
      guild_id: compatId(GUILD_ID),
      channel_id: compatId(CHANNEL_ID),
      name: 'Deploys',
      avatar: '2918374650123_png_webhook',
      application_id: null,
      token: 'secret-token',
      url: 'https://api.klang/api/webhooks/1/secret-token',
      user: { id: compatId(ANA_ID) },
    });
  });

  it('without a creator, an avatar or a readable token: those fields aren’t there', () => {
    const webhook = toApiWebhook({
      id: WEBHOOK_ID,
      guildId: GUILD_ID,
      channelId: CHANNEL_ID,
      name: 'Orphan',
      avatarUrl: null,
      creator: null,
      token: null,
      url: null,
    });
    expect(webhook.avatar).toBeNull();
    expect(Object.keys(webhook)).not.toEqual(expect.arrayContaining(['user']));
    expect('token' in webhook || 'url' in webhook || 'user' in webhook).toBe(false);
  });

  it('WEBHOOKS_UPDATE: only where, with GUILD_WEBHOOKS', () => {
    expect(toApiWebhooksUpdateEvent({ guildId: GUILD_ID, channelId: CHANNEL_ID })).toEqual({
      guild_id: compatId(GUILD_ID),
      channel_id: compatId(CHANNEL_ID),
    });
    expect(receivesEvent(GUILD_WEBHOOKS, 'WEBHOOKS_UPDATE')).toBe(true);
    expect(receivesEvent(GUILDS, 'WEBHOOKS_UPDATE')).toBe(false);
  });
});

describe('a sticker’s form', () => {
  it('tags that are one emoji give it (discord.js and discord.py send the emoji); anything else, the fallback', () => {
    expect(
      createStickerFormSchema.parse({ name: 'party', description: 'A party', tags: '🎉' }),
    ).toEqual({ name: 'party', description: 'A party', emoji: '🎉' });
    expect(
      createStickerFormSchema.parse({ name: 'grin', description: '', tags: 'GRINNING_FACE' }),
    ).toEqual({ name: 'grin', description: null, emoji: STICKER_FALLBACK_EMOJI });
    expect(createStickerFormSchema.parse({ name: 'nod', tags: '' }).emoji).toBe(
      STICKER_FALLBACK_EMOJI,
    );
    expect(createStickerFormSchema.safeParse({ name: 'x', tags: '🎉' }).success).toBe(false);
    expect(createStickerFormSchema.safeParse({ name: 'party' }).success).toBe(false);
  });
});

describe('alt text', () => {
  it('an attachment’s description only when it has one', () => {
    const base = {
      id: ATTACHMENT_ID,
      filename: 'a.png',
      contentType: 'image/png',
      sizeBytes: 10,
      width: 2,
      height: 2,
      durationMs: null,
      url: 'u',
      placeholder: null,
    };
    expect(toApiAttachment({ ...base, description: 'A red square' }).description).toBe(
      'A red square',
    );
    expect('description' in toApiAttachment(base)).toBe(false);
    expect('description' in toApiAttachment({ ...base, description: null })).toBe(false);
  });
});

describe('the new events', () => {
  it('THREAD_MEMBERS_UPDATE: who joined (with their member when known) or left, the count capped', () => {
    const event = toApiThreadMembersUpdateEvent(
      {
        guildId: GUILD_ID,
        threadId: THREAD_ID,
        memberCount: 72,
        added: [
          { userId: ANA_ID, joinedAt: '2026-11-27T10:00:00.000Z' },
          { userId: BOT_ID, joinedAt: '2026-11-27T10:00:01.000Z' },
        ],
        removedIds: [],
      },
      {
        context: CONTEXT,
        of: (userId) =>
          userId === ANA_ID
            ? {
                user: ana,
                roleIds: [],
                nickname: null,
                joinedAt: '2026-01-01T00:00:00.000Z',
                communicationDisabledUntil: null,
              }
            : undefined,
      },
    );
    expect(event).toMatchObject({
      id: compatId(THREAD_ID),
      guild_id: compatId(GUILD_ID),
      member_count: 50,
      added_members: [
        {
          id: compatId(THREAD_ID),
          user_id: compatId(ANA_ID),
          join_timestamp: '2026-11-27T10:00:00.000Z',
          flags: 0,
          member: { user: { id: compatId(ANA_ID) } },
        },
        { user_id: compatId(BOT_ID) },
      ],
    });
    expect(event.added_members?.[1]).not.toHaveProperty('member');
    expect(event).not.toHaveProperty('removed_member_ids');

    const left = toApiThreadMembersUpdateEvent({
      guildId: GUILD_ID,
      threadId: THREAD_ID,
      memberCount: 0,
      added: [],
      removedIds: [ANA_ID],
    });
    expect(left).toEqual({
      id: compatId(THREAD_ID),
      guild_id: compatId(GUILD_ID),
      member_count: 0,
      removed_member_ids: [compatId(ANA_ID)],
    });
    expect(receivesEvent(GUILDS, 'THREAD_MEMBERS_UPDATE')).toBe(true);
  });

  it('THREAD_LIST_SYNC: the channels it’s complete for, the threads and the bot’s members', () => {
    const sync = toApiThreadListSyncEvent({
      guildId: GUILD_ID,
      channelIds: [CHANNEL_ID],
      threads: [{ id: compatId(THREAD_ID) }],
      members: [],
    });
    expect(sync).toEqual({
      guild_id: compatId(GUILD_ID),
      channel_ids: [compatId(CHANNEL_ID)],
      threads: [{ id: compatId(THREAD_ID) }],
      members: [],
    });
    expect(receivesEvent(GUILDS, 'THREAD_LIST_SYNC')).toBe(true);
    expect(receivesEvent(0, 'THREAD_LIST_SYNC')).toBe(false);
  });

  it('GUILD_AUDIT_LOG_ENTRY_CREATE: the entry with its guild, only with GUILD_MODERATION', () => {
    const event = toApiAuditLogEntryEvent(GUILD_ID, {
      id: compatId(ATTACHMENT_ID),
      user_id: compatId(ANA_ID),
      target_id: compatId(WEBHOOK_ID),
      action_type: ApiAuditLogEvent.WEBHOOK_CREATE,
      reason: 'CI',
    });
    expect(event).toMatchObject({ guild_id: compatId(GUILD_ID), action_type: 50, reason: 'CI' });
    expect(receivesEvent(GUILD_MODERATION, 'GUILD_AUDIT_LOG_ENTRY_CREATE')).toBe(true);
    expect(receivesEvent(GUILDS, 'GUILD_AUDIT_LOG_ENTRY_CREATE')).toBe(false);
  });
});
