import { MessageFlag } from '@klang/shared';
import type { APIEmbed, APIMessage } from 'discord-api-types/v10';
import { describe, expect, expectTypeOf, it } from 'vitest';

import { compatId } from './ids.js';
import {
  isVisibleToBots,
  toApiAttachment,
  toApiEmbeds,
  toApiMessage,
  toApiMessageEvent,
  toApiPartialEmoji,
  toApiPoll,
  toApiPollResultEmbed,
  toApiPreviewEmbed,
  toApiReaction,
  toApiRichEmbed,
  type ApiMessageEvent,
} from './messages.js';
import {
  ana,
  ATTACHMENT_ID,
  bob,
  BOT_ID,
  botUser,
  CHANNEL_ID,
  CONTEXT,
  EMOJI_ID,
  GUILD_ID,
  member,
  message,
  MESSAGE_ID,
  MOD_ROLE_ID,
  REPLIED_ID,
  STICKER_ID,
  THREAD_ID,
  WEBHOOK_ID,
} from './testing/fixtures.js';
import { toApiMemberWithoutUser, toApiUser } from './users.js';

describe('a plain message', () => {
  it('the REST shape, with every required field and nothing undefined', () => {
    const value = toApiMessage(message());
    expectTypeOf(value).toEqualTypeOf<APIMessage>();
    expect(value).toStrictEqual({
      id: compatId(MESSAGE_ID),
      channel_id: compatId(CHANNEL_ID),
      type: 0,
      author: toApiUser(ana),
      content: 'hello',
      timestamp: '2026-11-14T11:59:00.000Z',
      edited_timestamp: null,
      tts: false,
      mention_everyone: false,
      mentions: [],
      mention_roles: [],
      attachments: [],
      embeds: [],
      pinned: false,
      flags: 0,
      components: [],
    });
    expect(JSON.parse(JSON.stringify(value))).toStrictEqual(value);
  });

  it('a bot’s own message, verified, with its nonce', () => {
    const value = toApiMessage(message({ author: botUser, nonce: '42' }), {
      authorVerifiedBot: true,
    });
    expect(value.author.bot).toBe(true);
    expect(value.author.public_flags).toBe(1 << 16);
    expect(value.nonce).toBe('42');
    expect('nonce' in toApiMessage(message({ nonce: null }))).toBe(false);
  });

  it('mentions: text ids compatible, resolved users listed, unresolved left out', () => {
    const value = toApiMessage(
      message({
        content: `hi <@${ana.id}> <@${bob.id}> <@&${MOD_ROLE_ID}> <#${CHANNEL_ID}>`,
        mentionUserIds: [ana.id, bob.id],
        mentionRoleIds: [MOD_ROLE_ID],
        mentionsEveryone: true,
      }),
      { mentions: [ana] },
    );
    expect(value.content).toBe(
      `hi <@${compatId(ana.id)}> <@${compatId(bob.id)}> <@&${compatId(MOD_ROLE_ID)}> <#${compatId(CHANNEL_ID)}>`,
    );
    expect(value.mentions).toEqual([toApiUser(ana)]);
    expect(value.mention_roles).toEqual([compatId(MOD_ROLE_ID)]);
    expect(value.mention_everyone).toBe(true);
  });

  it('pinned, edited, flags without Klang’s own', () => {
    const value = toApiMessage(
      message({
        pinnedAt: '2026-11-14T12:00:00.000Z',
        editedAt: '2026-11-14T12:01:00.000Z',
        flags: MessageFlag.SUPPRESS_EMBEDS | MessageFlag.HAS_POLL,
      }),
    );
    expect(value.pinned).toBe(true);
    expect(value.edited_timestamp).toBe('2026-11-14T12:01:00.000Z');
    expect(value.flags).toBe(4);
  });

  it('tombstones and removed messages never go to bots', () => {
    expect(isVisibleToBots(message())).toBe(true);
    expect(isVisibleToBots(message({ deletedAt: '2026-11-14T12:00:00.000Z' }))).toBe(false);
    expect(isVisibleToBots(message({ flags: MessageFlag.REMOVED }))).toBe(false);
  });
});

describe('authors', () => {
  it('a webhook message: the webhook as a bot author and webhook_id', () => {
    const value = toApiMessage(
      message({ author: null, webhook: { id: WEBHOOK_ID, name: 'GitHub', avatarUrl: null } }),
    );
    expect(value.author).toMatchObject({ id: compatId(WEBHOOK_ID), username: 'GitHub', bot: true });
    expect(value.webhook_id).toBe(compatId(WEBHOOK_ID));
  });

  it('a deleted author: the fixed deleted user', () => {
    expect(toApiMessage(message({ author: null })).author.username).toBe('deleted_user');
  });
});

describe('replies and notices', () => {
  const replied = message({ id: REPLIED_ID, author: bob, content: `to <@${ana.id}>` });

  it('a reply: its reference, and the message it answers converted', () => {
    const value = toApiMessage(message({ type: 'reply', replyToId: REPLIED_ID }), {
      referencedMessage: replied,
    });
    expect(value.type).toBe(19);
    expect(value.message_reference).toEqual({
      type: 0,
      message_id: compatId(REPLIED_ID),
      channel_id: compatId(CHANNEL_ID),
      guild_id: compatId(GUILD_ID),
    });
    expect(value.referenced_message?.id).toBe(compatId(REPLIED_ID));
    expect(value.referenced_message?.content).toBe(`to <@${compatId(ana.id)}>`);
  });

  it('one level only: a reply to a reply doesn’t carry the second one', () => {
    const value = toApiMessage(message({ type: 'reply', replyToId: REPLIED_ID }), {
      referencedMessage: { ...replied, type: 'reply', replyToId: MESSAGE_ID },
    });
    expect(value.referenced_message?.type).toBe(19);
    expect(value.referenced_message?.message_reference?.message_id).toBe(compatId(MESSAGE_ID));
    expect(value.referenced_message && 'referenced_message' in value.referenced_message).toBe(
      false,
    );
  });

  it('a reply to a deleted, unknown or unreadable message: referenced_message null', () => {
    const reply = message({ type: 'reply', replyToId: REPLIED_ID });
    expect(toApiMessage(reply).referenced_message).toBeNull();
    expect(toApiMessage(reply, { referencedMessage: null }).referenced_message).toBeNull();
    expect(
      toApiMessage(reply, {
        referencedMessage: { ...replied, deletedAt: '2026-11-14T12:00:00.000Z' },
      }).referenced_message,
    ).toBeNull();
  });

  it('a pin notice points to the pinned message; a thread notice to the thread', () => {
    expect(
      toApiMessage(message({ type: 'pin', content: '', replyToId: REPLIED_ID })).message_reference,
    ).toEqual({
      type: 0,
      message_id: compatId(REPLIED_ID),
      channel_id: compatId(CHANNEL_ID),
      guild_id: compatId(GUILD_ID),
    });
    const notice = toApiMessage(
      message({ type: 'thread_created', content: 'A thread', replyToId: THREAD_ID }),
    );
    expect(notice.type).toBe(18);
    expect(notice.message_reference).toEqual({
      type: 0,
      channel_id: compatId(THREAD_ID),
      guild_id: compatId(GUILD_ID),
    });
    expect('referenced_message' in notice).toBe(false);
  });

  it('in a DM there’s no guild anywhere', () => {
    const value = toApiMessage(message({ type: 'reply', replyToId: REPLIED_ID }), {
      private: true,
      referencedMessage: replied,
    });
    expect(value.message_reference).toEqual({
      type: 0,
      message_id: compatId(REPLIED_ID),
      channel_id: compatId(CHANNEL_ID),
    });
  });

  it('a call notice carries its participants and its end', () => {
    const value = toApiMessage(
      message({
        type: 'call_started',
        content: '',
        call: { endedAt: '2026-11-14T12:30:00.000Z', participantIds: [ana.id, bob.id] },
      }),
    );
    expect(value.type).toBe(3);
    expect(value.call).toEqual({
      participants: [compatId(ana.id), compatId(bob.id)],
      ended_timestamp: '2026-11-14T12:30:00.000Z',
    });
  });

  it('a poll result: type 46, its reference and its embed', () => {
    const value = toApiMessage(
      message({
        type: 'poll_result',
        content: '',
        replyToId: REPLIED_ID,
        pollEnd: {
          pollMessageId: REPLIED_ID,
          question: 'Tea or coffee?',
          winners: [{ id: 2, text: 'Coffee', emoji: `klangy:${EMOJI_ID}` }],
          winnerVotes: 3,
          voters: 5,
        },
      }),
    );
    expect(value.type).toBe(46);
    expect(value.embeds).toEqual([
      {
        type: 'poll_result',
        fields: [
          { name: 'poll_question_text', value: 'Tea or coffee?' },
          { name: 'victor_answer_votes', value: '3' },
          { name: 'total_votes', value: '5' },
          { name: 'victor_answer_id', value: '2' },
          { name: 'victor_answer_text', value: 'Coffee' },
          { name: 'victor_answer_emoji_id', value: compatId(EMOJI_ID) },
          { name: 'victor_answer_emoji_animated', value: 'false' },
          { name: 'victor_answer_emoji_name', value: 'klangy' },
        ],
      },
    ]);
  });

  it('a poll result on a tie, without votes, or with a Unicode emoji', () => {
    const base = { pollMessageId: REPLIED_ID, question: 'Q', winnerVotes: 1, voters: 2 };
    const answer = (id: number, emoji: string | null) => ({ id, text: `A${String(id)}`, emoji });
    expect(
      toApiPollResultEmbed({ ...base, winners: [answer(1, null), answer(2, null)] }).fields,
    ).toHaveLength(3);
    expect(toApiPollResultEmbed({ ...base, winners: [] }).fields).toHaveLength(3);
    expect(toApiPollResultEmbed({ ...base, winners: [answer(1, null)] }).fields).toHaveLength(5);
    expect(toApiPollResultEmbed({ ...base, winners: [answer(1, '🍵')] }).fields?.at(-1)).toEqual({
      name: 'victor_answer_emoji_name',
      value: '🍵',
    });
  });

  it('a poll result without its summary (an old API) has no embed', () => {
    expect(toApiMessage(message({ type: 'poll_result', replyToId: REPLIED_ID })).embeds).toEqual(
      [],
    );
  });

  it('an AutoMod alert: type 24 and its embed', () => {
    const alert = {
      ruleId: '1',
      ruleName: 'No spam',
      ruleType: 'keyword' as const,
      channelId: CHANNEL_ID,
      blocked: true,
      match: 'spam',
    };
    const value = toApiMessage(message({ type: 'automod_alert', content: '', automod: alert }));
    expect(value.type).toBe(24);
    expect(value.embeds).toEqual([
      {
        type: 'auto_moderation_message',
        fields: [
          { name: 'rule_name', value: 'No spam' },
          { name: 'channel_id', value: compatId(CHANNEL_ID) },
          { name: 'keyword_matched_content', value: 'spam' },
        ],
      },
    ]);
    const silent = toApiMessage(
      message({ type: 'automod_alert', automod: { ...alert, match: null } }),
    );
    expect(silent.embeds[0]?.fields).toHaveLength(2);
    expect(toApiMessage(message({ type: 'automod_alert', automod: null })).embeds).toEqual([]);
  });

  it('panels and tickets go out as DEFAULT with their text', () => {
    expect(toApiMessage(message({ type: 'role_panel', content: 'Pick a role' })).type).toBe(0);
  });
});

describe('attachments, stickers, reactions, polls and threads', () => {
  it('an attachment, with its size and its duration when it has them', () => {
    expect(
      toApiAttachment({
        id: ATTACHMENT_ID,
        filename: 'a.mp3',
        contentType: 'audio/mpeg',
        sizeBytes: 1000,
        width: null,
        height: null,
        durationMs: 1500,
        url: 'https://media.klang/a.mp3',
        placeholder: null,
      }),
    ).toStrictEqual({
      id: compatId(ATTACHMENT_ID),
      filename: 'a.mp3',
      content_type: 'audio/mpeg',
      size: 1000,
      url: 'https://media.klang/a.mp3',
      proxy_url: 'https://media.klang/a.mp3',
      duration_secs: 1.5,
    });
    const image = toApiAttachment({
      id: ATTACHMENT_ID,
      filename: 'a.png',
      contentType: 'image/png',
      sizeBytes: 10,
      width: 20,
      height: 30,
      durationMs: null,
      url: 'u',
      placeholder: 'x',
    });
    expect([image.width, image.height, 'duration_secs' in image]).toEqual([20, 30, false]);
  });

  it('a sticker; a deleted one isn’t listed', () => {
    const value = toApiMessage(
      message({ sticker: { id: STICKER_ID, name: 'wave', description: null, animated: false } }),
    );
    expect(value.sticker_items).toEqual([
      { id: compatId(STICKER_ID), name: 'wave', format_type: 1 },
    ]);
    expect('sticker_items' in toApiMessage(message({ sticker: null }))).toBe(false);
  });

  it('reactions: custom with their compatible id, Unicode with id null, all normal', () => {
    expect(toApiPartialEmoji(`a:klangy:${EMOJI_ID}`)).toEqual({
      id: compatId(EMOJI_ID),
      name: 'klangy',
      animated: true,
    });
    expect(toApiPartialEmoji('👍')).toEqual({ id: null, name: '👍' });
    expect(toApiPartialEmoji('not an emoji')).toEqual({ id: null, name: 'not an emoji' });
    expect(toApiReaction({ emoji: '👍', count: 3, me: true })).toStrictEqual({
      emoji: { id: null, name: '👍' },
      count: 3,
      count_details: { burst: 0, normal: 3 },
      me: true,
      me_burst: false,
      burst_colors: [],
    });
    const value = toApiMessage(
      message({ reactions: [{ emoji: `klangy:${EMOJI_ID}`, count: 1, me: false }] }),
    );
    expect(value.reactions?.[0]?.emoji.id).toBe(compatId(EMOJI_ID));
  });

  it('a poll as far as Discord’s shape goes', () => {
    const poll = {
      question: 'Tea or coffee?',
      answers: [
        { id: 1, text: 'Tea', emoji: '🍵' },
        { id: 2, text: 'Coffee', emoji: null },
      ],
      allowMultiselect: false,
      expiresAt: '2026-11-15T12:00:00.000Z',
      endedAt: null,
      results: [
        { answerId: 1, count: 2 },
        { answerId: 2, count: 1 },
      ],
      voters: 3,
      me: [2],
      version: 3,
    };
    expect(toApiPoll(poll)).toStrictEqual({
      question: { text: 'Tea or coffee?' },
      answers: [
        { answer_id: 1, poll_media: { text: 'Tea', emoji: { id: null, name: '🍵' } } },
        { answer_id: 2, poll_media: { text: 'Coffee' } },
      ],
      expiry: '2026-11-15T12:00:00.000Z',
      allow_multiselect: false,
      layout_type: 1,
      results: {
        is_finalized: false,
        answer_counts: [
          { id: 1, count: 2, me_voted: false },
          { id: 2, count: 1, me_voted: true },
        ],
      },
    });
    expect(toApiPoll({ ...poll, endedAt: '2026-11-15T00:00:00.000Z' }).results?.is_finalized).toBe(
      true,
    );
    expect(toApiMessage(message({ poll })).poll?.question.text).toBe('Tea or coffee?');
  });

  it('a message with a thread carries it as a public thread', () => {
    const value = toApiMessage(
      message({
        flags: MessageFlag.HAS_THREAD,
        thread: {
          id: MESSAGE_ID,
          name: 'Talk',
          messageCount: 2,
          lastMessageId: MESSAGE_ID,
          locked: false,
        },
      }),
    );
    expect(value.flags).toBe(32);
    expect(value.thread).toMatchObject({
      id: compatId(MESSAGE_ID),
      type: 11,
      parent_id: compatId(CHANNEL_ID),
      name: 'Talk',
      message_count: 2,
    });
  });
});

describe('embeds', () => {
  it('an author’s embed, whole, with its ids translated', () => {
    const value = toApiRichEmbed({
      title: `Hi <@${ana.id}>`,
      description: `see <#${CHANNEL_ID}>`,
      url: 'https://klang.gg',
      color: 0xff0000,
      timestamp: '2026-11-14T12:00:00.000Z',
      author: { name: 'Ana', url: 'https://a', iconUrl: 'https://a/i.png' },
      footer: { text: `by <@${ana.id}>`, iconUrl: 'https://f/i.png' },
      image: { url: 'https://i/1.png' },
      thumbnail: { url: 'https://t/1.png' },
      fields: [{ name: 'Who', value: `<@&${MOD_ROLE_ID}>`, inline: true }],
    });
    expectTypeOf(value).toEqualTypeOf<APIEmbed>();
    expect(value).toStrictEqual({
      type: 'rich',
      title: `Hi <@${compatId(ana.id)}>`,
      description: `see <#${compatId(CHANNEL_ID)}>`,
      url: 'https://klang.gg',
      color: 0xff0000,
      timestamp: '2026-11-14T12:00:00.000Z',
      author: { name: 'Ana', url: 'https://a', icon_url: 'https://a/i.png' },
      footer: { text: `by <@${compatId(ana.id)}>`, icon_url: 'https://f/i.png' },
      image: { url: 'https://i/1.png' },
      thumbnail: { url: 'https://t/1.png' },
      fields: [{ name: 'Who', value: `<@&${compatId(MOD_ROLE_ID)}>`, inline: true }],
    });
    expect(toApiRichEmbed({ author: { name: 'x' }, footer: { text: 'y' } })).toStrictEqual({
      type: 'rich',
      author: { name: 'x' },
      footer: { text: 'y' },
    });
  });

  const preview = {
    url: 'https://example.com/post',
    type: 'link' as const,
    siteName: 'Example',
    title: 'A post',
    description: 'Something',
    color: 0x112233,
    author: { name: 'Writer', url: 'https://example.com/w' },
    image: { url: 'https://example.com/i.png', width: 1200, height: 630, large: true },
    video: null,
  };

  it('a page preview: link, provider, author, large image', () => {
    expect(toApiPreviewEmbed(preview)).toStrictEqual({
      type: 'link',
      url: 'https://example.com/post',
      title: 'A post',
      description: 'Something',
      color: 0x112233,
      provider: { name: 'Example' },
      author: { name: 'Writer', url: 'https://example.com/w' },
      image: { url: 'https://example.com/i.png', width: 1200, height: 630 },
    });
  });

  it('a small preview has a thumbnail; nulls go out as nothing', () => {
    expect(
      toApiPreviewEmbed({
        ...preview,
        siteName: null,
        title: null,
        description: null,
        color: null,
        author: { name: 'W', url: null },
        image: { url: 'https://example.com/i.png', width: null, height: null, large: false },
      }),
    ).toStrictEqual({
      type: 'link',
      url: 'https://example.com/post',
      author: { name: 'W' },
      thumbnail: { url: 'https://example.com/i.png' },
    });
  });

  it('an image is its own thumbnail; a video has its player and provider', () => {
    expect(
      toApiPreviewEmbed({
        ...preview,
        type: 'image',
        siteName: null,
        title: null,
        description: null,
        color: null,
        author: null,
        image: { url: 'https://example.com/i.png', width: 10, height: 20, large: true },
      }),
    ).toStrictEqual({
      type: 'image',
      url: 'https://example.com/post',
      thumbnail: { url: 'https://example.com/i.png', width: 10, height: 20 },
    });
    const youtube = toApiPreviewEmbed({
      ...preview,
      type: 'video',
      author: null,
      image: null,
      video: { provider: 'youtube', id: 'abc', start: null },
    });
    expect(youtube.provider).toEqual({ name: 'YouTube', url: 'https://www.youtube.com' });
    expect(youtube.video).toEqual({ url: 'https://www.youtube.com/embed/abc' });
    const vimeo = toApiPreviewEmbed({
      ...preview,
      type: 'video',
      video: { provider: 'vimeo', id: '7', start: 3 },
    });
    expect(vimeo.video).toEqual({ url: 'https://player.vimeo.com/video/7' });
  });

  it('Klang’s proxy addresses go out as proxy_url and proxy_icon_url (0.0.25)', () => {
    expect(
      toApiRichEmbed({
        author: { name: 'a', iconUrl: 'https://a/i.png', proxyIconUrl: 'https://img/1' },
        footer: { text: 'f', iconUrl: 'https://f/i.png', proxyIconUrl: 'https://img/2' },
        image: { url: 'https://i/1.png', proxyUrl: 'https://img/3' },
        thumbnail: { url: 'https://t/1.png', proxyUrl: 'https://img/4' },
      }),
    ).toStrictEqual({
      type: 'rich',
      author: { name: 'a', icon_url: 'https://a/i.png', proxy_icon_url: 'https://img/1' },
      footer: { text: 'f', icon_url: 'https://f/i.png', proxy_icon_url: 'https://img/2' },
      image: { url: 'https://i/1.png', proxy_url: 'https://img/3' },
      thumbnail: { url: 'https://t/1.png', proxy_url: 'https://img/4' },
    });
    const image = { ...preview.image, proxyUrl: 'https://img/5' };
    expect(toApiPreviewEmbed({ ...preview, image }).image).toStrictEqual({
      url: 'https://example.com/i.png',
      proxy_url: 'https://img/5',
      width: 1200,
      height: 630,
    });
    // A video's picture is its thumbnail, with its proxy address too.
    const video = toApiPreviewEmbed({
      ...preview,
      type: 'video',
      image,
      video: { provider: 'youtube', id: 'abc', start: null },
    });
    expect(video.thumbnail?.proxy_url).toBe('https://img/5');
  });

  it('the author’s first, then the previews; SUPPRESS_EMBEDS only hides the previews', () => {
    const both = message({ richEmbeds: [{ title: 'Mine' }], embeds: [preview] });
    expect(toApiEmbeds(both).map((embed) => embed.type)).toEqual(['rich', 'link']);
    expect(
      toApiEmbeds({ ...both, flags: MessageFlag.SUPPRESS_EMBEDS }).map((embed) => embed.type),
    ).toEqual(['rich']);
    // Previews not computed yet (`null`), and no author’s embeds.
    expect(toApiEmbeds(message({ embeds: null }))).toEqual([]);
  });
});

describe('the gateway event', () => {
  it('adds guild_id, the author’s member, the mentions’ members and channel_type', () => {
    const members = new Map([
      [ana.id, member(ana, [MOD_ROLE_ID])],
      [BOT_ID, member(botUser)],
    ]);
    const event = toApiMessageEvent(
      message({ mentionUserIds: [BOT_ID, bob.id], content: `<@${BOT_ID}> <@${bob.id}>` }),
      { channelType: 'text', context: CONTEXT, members, mentions: [botUser, bob] },
    );
    expectTypeOf(event).toEqualTypeOf<ApiMessageEvent>();
    expect(event.guild_id).toBe(compatId(GUILD_ID));
    expect(event.channel_type).toBe(0);
    expect(event.member).toEqual(toApiMemberWithoutUser(CONTEXT, member(ana, [MOD_ROLE_ID])));
    expect(event.mentions).toEqual([
      { ...toApiUser(botUser), member: toApiMemberWithoutUser(CONTEXT, member(botUser)) },
      toApiUser(bob),
    ]);
  });

  it('in a DM: no guild_id, no members, channel_type 1', () => {
    const event = toApiMessageEvent(message({ mentionUserIds: [BOT_ID] }), {
      channelType: 'dm',
      private: true,
      context: CONTEXT,
      members: new Map([[ana.id, member(ana)]]),
      mentions: [botUser],
    });
    expect('guild_id' in event).toBe(false);
    expect('member' in event).toBe(false);
    expect(event.channel_type).toBe(1);
    expect(event.mentions).toEqual([toApiUser(botUser)]);
  });

  it('without a cache, or for a webhook, no member; unresolved mentions left out', () => {
    const event = toApiMessageEvent(
      message({
        author: null,
        webhook: { id: WEBHOOK_ID, name: 'w', avatarUrl: null },
        mentionUserIds: [bob.id],
      }),
      { channelType: 'thread' },
    );
    expect('member' in event).toBe(false);
    expect(event.mentions).toEqual([]);
    expect(event.channel_type).toBe(11);
    expect(
      toApiMessageEvent(message(), { channelType: 'text', context: CONTEXT }).member,
    ).toBeUndefined();
  });
});
