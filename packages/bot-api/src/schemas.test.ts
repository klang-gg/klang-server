import { MessageFlag } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { compatId, parseJsonBody } from './ids.js';
import {
  apiIdSchema,
  createDmBodySchema,
  createMessageBodySchema,
  editMessageBodySchema,
  getGuildQuerySchema,
  idParamSchema,
  isEmptyMessage,
  listGuildsQuerySchema,
  listMessagesQuerySchema,
  parseApiInput,
  parseReactionParam,
} from './schemas.js';
import {
  ana,
  bob,
  CHANNEL_ID,
  EMOJI_ID,
  GUILD_ID,
  MESSAGE_ID,
  MOD_ROLE_ID,
  STICKER_ID,
} from './testing/fixtures.js';

describe('ids that come in', () => {
  it('compatible or internal, string or number → internal', () => {
    expect(apiIdSchema.parse(compatId(ana.id))).toBe(ana.id);
    expect(apiIdSchema.parse(ana.id)).toBe(ana.id);
    expect(apiIdSchema.parse(42)).toBe('42');
    expect(idParamSchema.parse({ id: compatId(CHANNEL_ID) })).toEqual({ id: CHANNEL_ID });
    for (const bad of ['x', '', -1, 1.5, '1'.repeat(21), null]) {
      expect(apiIdSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe('POST /channels/{id}/messages', () => {
  it('the ping bot’s body', () => {
    expect(createMessageBodySchema.parse({ content: 'pong' })).toEqual({
      content: 'pong',
      embeds: [],
      allowedMentions: null,
      flags: 0,
      components: [],
      nonce: null,
      enforceNonce: false,
      reply: null,
      stickerId: null,
      poll: null,
    });
  });

  it('everything, translated to Klang: ids, mentions in the text and embeds, nonce, flags', () => {
    const body = parseJsonBody(
      JSON.stringify({
        content: `hi <@!${compatId(ana.id)}>`,
        nonce: 1234567,
        enforce_nonce: true,
        tts: true,
        embeds: [
          {
            title: `<#${compatId(CHANNEL_ID)}>`,
            description: `<@${compatId(bob.id)}>`,
            footer: { text: `<@&${compatId(MOD_ROLE_ID)}>` },
            fields: [{ name: `<@${compatId(ana.id)}>`, value: `<@${compatId(bob.id)}>` }],
          },
          { type: 'video', title: 'dropped' },
        ],
        allowed_mentions: { parse: ['roles'], users: [compatId(ana.id)], replied_user: false },
        message_reference: {
          message_id: compatId(MESSAGE_ID),
          channel_id: compatId(CHANNEL_ID),
          guild_id: compatId(GUILD_ID),
          fail_if_not_exists: false,
        },
        flags: 4 | 4096,
        sticker_ids: [compatId(STICKER_ID)],
        components: [],
        attachments: [],
      }),
    );
    expect(createMessageBodySchema.parse(body)).toEqual({
      content: `hi <@${ana.id}>`,
      embeds: [
        {
          title: `<#${CHANNEL_ID}>`,
          description: `<@${bob.id}>`,
          footer: { text: `<@&${MOD_ROLE_ID}>` },
          fields: [{ name: `<@${ana.id}>`, value: `<@${bob.id}>`, inline: false }],
        },
      ],
      allowedMentions: { parse: ['roles'], users: [ana.id], replied_user: false },
      flags: MessageFlag.SUPPRESS_EMBEDS,
      components: [],
      nonce: '1234567',
      enforceNonce: true,
      reply: {
        messageId: MESSAGE_ID,
        channelId: CHANNEL_ID,
        guildId: GUILD_ID,
        failIfNotExists: false,
      },
      stickerId: STICKER_ID,
      poll: null,
    });
  });

  it('a 19-digit id sent as a JSON number (discord.py) survives with parseJsonBody', () => {
    const raw = `{"content":"x","message_reference":{"message_id":${compatId(MESSAGE_ID)}}}`;
    const parsed = createMessageBodySchema.parse(parseJsonBody(raw));
    expect(parsed.reply).toEqual({
      messageId: MESSAGE_ID,
      channelId: null,
      guildId: null,
      failIfNotExists: true,
    });
  });

  it('a reply with only its message, and nulls everywhere', () => {
    const parsed = createMessageBodySchema.parse({
      content: null,
      nonce: null,
      embeds: null,
      allowed_mentions: null,
      message_reference: null,
      flags: null,
      sticker_ids: null,
    });
    expect(parsed.content).toBe('');
    expect(parsed.reply).toBeNull();
  });

  it('the limits and what Klang doesn’t do: 400', () => {
    const bad = [
      { content: 'x'.repeat(4001) },
      { nonce: 'x'.repeat(26) },
      { nonce: 1.5 },
      { sticker_ids: [STICKER_ID, STICKER_ID] },
      { message_reference: { type: 1, message_id: MESSAGE_ID } },
      { message_reference: { channel_id: CHANNEL_ID } },
      { allowed_mentions: { parse: ['users'], users: [ana.id] } },
      { allowed_mentions: { parse: ['roles'], roles: [MOD_ROLE_ID] } },
      { allowed_mentions: { parse: ['channels'] } },
      { flags: -1 },
      { embeds: Array.from({ length: 11 }, () => ({ title: 'x' })) },
    ];
    for (const body of bad) expect(createMessageBodySchema.safeParse(body).success).toBe(false);
    expect(createMessageBodySchema.safeParse({ content: 'x'.repeat(4000) }).success).toBe(true);
    expect(
      createMessageBodySchema.safeParse({ message_reference: { type: 0, message_id: MESSAGE_ID } })
        .success,
    ).toBe(true);
  });

  it('an empty message is the route’s 50006', () => {
    const empty = createMessageBodySchema.parse({ content: '  ' });
    expect(isEmptyMessage(empty)).toBe(true);
    expect(isEmptyMessage(createMessageBodySchema.parse({ content: 'x' }))).toBe(false);
    expect(isEmptyMessage(createMessageBodySchema.parse({ embeds: [{ title: 'x' }] }))).toBe(false);
    expect(isEmptyMessage(createMessageBodySchema.parse({ sticker_ids: [STICKER_ID] }))).toBe(
      false,
    );
  });
});

describe('PATCH a message', () => {
  it('only what’s sent changes', () => {
    expect(editMessageBodySchema.parse({})).toEqual({
      content: null,
      embeds: null,
      allowedMentions: null,
      flags: null,
      components: null,
    });
    expect(
      editMessageBodySchema.parse({
        content: `<@${compatId(ana.id)}>`,
        embeds: [],
        flags: 4,
        allowed_mentions: { parse: [] },
      }),
    ).toEqual({
      content: `<@${ana.id}>`,
      embeds: [],
      allowedMentions: { parse: [] },
      flags: 4,
      components: null,
    });
  });

  it('null clears: empty text, no embeds; null flags change nothing', () => {
    expect(editMessageBodySchema.parse({ content: null, embeds: null, flags: null })).toEqual({
      content: '',
      embeds: [],
      allowedMentions: null,
      flags: null,
      components: null,
    });
  });
});

describe('queries', () => {
  it('messages: one cursor, up to 100, 50 by default', () => {
    expect(listMessagesQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(listMessagesQuerySchema.parse({ before: compatId(MESSAGE_ID), limit: '100' })).toEqual({
      before: MESSAGE_ID,
      limit: 100,
    });
    expect(listMessagesQuerySchema.safeParse({ limit: '101' }).success).toBe(false);
    expect(
      listMessagesQuerySchema.safeParse({ before: MESSAGE_ID, after: MESSAGE_ID }).success,
    ).toBe(false);
  });

  it('guilds: up to 200; with_counts', () => {
    expect(listGuildsQuerySchema.parse({})).toEqual({ limit: 200, with_counts: false });
    expect(listGuildsQuerySchema.parse({ after: compatId(GUILD_ID), with_counts: 'true' })).toEqual(
      {
        after: GUILD_ID,
        limit: 200,
        with_counts: true,
      },
    );
    expect(getGuildQuerySchema.parse({ with_counts: 'true' })).toEqual({ with_counts: true });
    expect(getGuildQuerySchema.parse({})).toEqual({ with_counts: false });
  });

  it('opening a DM', () => {
    expect(createDmBodySchema.parse({ recipient_id: compatId(ana.id) })).toEqual({
      recipient_id: ana.id,
    });
  });
});

describe('the reaction route’s emoji', () => {
  it('Unicode, name:id and a:name:id', () => {
    expect(parseReactionParam('👍')).toEqual({ kind: 'unicode', emoji: '👍' });
    expect(parseReactionParam(`klangy:${compatId(EMOJI_ID)}`)).toEqual({
      kind: 'custom',
      id: EMOJI_ID,
      name: 'klangy',
    });
    expect(parseReactionParam(`a:klangy:${EMOJI_ID}`)).toEqual({
      kind: 'custom',
      id: EMOJI_ID,
      name: 'klangy',
    });
  });

  it('anything else is null', () => {
    for (const bad of ['', 'hello', 'k:1', `klangy:${'9'.repeat(20)}`, '👍👍']) {
      expect(parseReactionParam(bad)).toBeNull();
    }
  });
});

describe('parseApiInput', () => {
  it('the data in Klang’s terms, or a 50035 with Discord’s errors', () => {
    expect(parseApiInput(createDmBodySchema, { recipient_id: ana.id })).toEqual({
      ok: true,
      data: { recipient_id: ana.id },
    });
    const failed = parseApiInput(createMessageBodySchema, {
      content: 'x'.repeat(4001),
      flags: 'x',
    });
    expect(failed.ok).toBe(false);
    if (failed.ok) return;
    expect(failed.error.status).toBe(400);
    expect(failed.error.body.code).toBe(50035);
    expect(failed.error.body.errors).toEqual({
      content: { _errors: [{ code: 'BASE_TYPE_MAX_LENGTH', message: 'Up to 4000 characters.' }] },
      flags: { _errors: [{ code: 'INVALID', message: expect.any(String) as string }] },
    });
    const missing = parseApiInput(createDmBodySchema, {});
    expect(missing.ok ? null : missing.error.body.errors).toEqual({
      recipient_id: {
        _errors: [{ code: 'BASE_TYPE_REQUIRED', message: expect.any(String) as string }],
      },
    });
  });
});
