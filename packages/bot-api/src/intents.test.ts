/**
 * The bot gateway's intents filter: mandatory tests (docs/07). A bot without
 * `MESSAGE_CONTENT` must not read the content of a server's messages, except its own, those that
 * mention it and its DMs.
 */
import { ApplicationFlags, GatewayIntentBits } from 'discord-api-types/v10';
import { describe, expect, it } from 'vitest';

import { compatId } from './ids.js';
import {
  ALL_INTENTS,
  ApiIntent,
  DISALLOWED_INTENTS,
  EVENT_INTENTS,
  filterMessageContent,
  guildCreateMembers,
  hasGuildMembers,
  hasMessageContent,
  intentsProblem,
  INVALID_INTENTS,
  isPrivateChannelType,
  PRIVILEGED_INTENTS,
  readsContent,
  receivesEvent,
  type ContentFields,
} from './intents.js';
import { toApiMessage } from './messages.js';
import { ana, BOT_ID, botUser, message, REPLIED_ID } from './testing/fixtures.js';

const I = ApiIntent;
const BOT = compatId(BOT_ID);
const CONTENT_ON = ApplicationFlags.GatewayMessageContentLimited;
const MEMBERS_ON = ApplicationFlags.GatewayGuildMembersLimited;

describe('the intent bits are Discord’s', () => {
  it('as discord-api-types', () => {
    expect(I.GUILDS).toBe(GatewayIntentBits.Guilds);
    expect(I.GUILD_MEMBERS).toBe(GatewayIntentBits.GuildMembers);
    expect(I.GUILD_MODERATION).toBe(GatewayIntentBits.GuildModeration);
    expect(I.GUILD_EXPRESSIONS).toBe(GatewayIntentBits.GuildExpressions);
    expect(I.GUILD_INTEGRATIONS).toBe(GatewayIntentBits.GuildIntegrations);
    expect(I.GUILD_WEBHOOKS).toBe(GatewayIntentBits.GuildWebhooks);
    expect(I.GUILD_INVITES).toBe(GatewayIntentBits.GuildInvites);
    expect(I.GUILD_VOICE_STATES).toBe(GatewayIntentBits.GuildVoiceStates);
    expect(I.GUILD_PRESENCES).toBe(GatewayIntentBits.GuildPresences);
    expect(I.GUILD_MESSAGES).toBe(GatewayIntentBits.GuildMessages);
    expect(I.GUILD_MESSAGE_REACTIONS).toBe(GatewayIntentBits.GuildMessageReactions);
    expect(I.GUILD_MESSAGE_TYPING).toBe(GatewayIntentBits.GuildMessageTyping);
    expect(I.DIRECT_MESSAGES).toBe(GatewayIntentBits.DirectMessages);
    expect(I.DIRECT_MESSAGE_REACTIONS).toBe(GatewayIntentBits.DirectMessageReactions);
    expect(I.DIRECT_MESSAGE_TYPING).toBe(GatewayIntentBits.DirectMessageTyping);
    expect(I.MESSAGE_CONTENT).toBe(GatewayIntentBits.MessageContent);
    expect(I.GUILD_SCHEDULED_EVENTS).toBe(GatewayIntentBits.GuildScheduledEvents);
    expect(I.AUTO_MODERATION_CONFIGURATION).toBe(GatewayIntentBits.AutoModerationConfiguration);
    expect(I.AUTO_MODERATION_EXECUTION).toBe(GatewayIntentBits.AutoModerationExecution);
    expect(I.GUILD_MESSAGE_POLLS).toBe(GatewayIntentBits.GuildMessagePolls);
    expect(I.DIRECT_MESSAGE_POLLS).toBe(GatewayIntentBits.DirectMessagePolls);
    const all = Object.values(GatewayIntentBits)
      .filter((value): value is number => typeof value === 'number')
      .reduce((acc, bit) => acc | bit, 0);
    expect(ALL_INTENTS).toBe(all);
    expect(PRIVILEGED_INTENTS).toBe(I.GUILD_MEMBERS | I.GUILD_PRESENCES | I.MESSAGE_CONTENT);
  });
});

describe('IDENTIFY’s intents (4013, 4014)', () => {
  it('what discord.js’s ping bot asks for is fine with MESSAGE_CONTENT switched on', () => {
    expect(intentsProblem(I.GUILDS | I.GUILD_MESSAGES | I.MESSAGE_CONTENT, CONTENT_ON)).toBeNull();
    expect(intentsProblem(0, 0)).toBeNull();
    expect(intentsProblem(ALL_INTENTS & ~PRIVILEGED_INTENTS, 0)).toBeNull();
  });

  it('an unknown bit, a negative or a fraction: 4013', () => {
    expect(intentsProblem(1 << 17, 0)).toBe(INVALID_INTENTS);
    expect(intentsProblem(1 << 30, 0)).toBe(INVALID_INTENTS);
    expect(intentsProblem(-1, 0)).toBe(INVALID_INTENTS);
    expect(intentsProblem(1.5, 0)).toBe(INVALID_INTENTS);
    expect(intentsProblem(2 ** 60, 0)).toBe(INVALID_INTENTS);
  });

  it('a privileged one not switched on: 4014; presences always 4014 for now', () => {
    expect(intentsProblem(I.MESSAGE_CONTENT, 0)).toBe(DISALLOWED_INTENTS);
    expect(intentsProblem(I.GUILD_MEMBERS, CONTENT_ON)).toBe(DISALLOWED_INTENTS);
    expect(intentsProblem(I.GUILD_MEMBERS, MEMBERS_ON)).toBeNull();
    expect(intentsProblem(I.GUILD_MEMBERS, ApplicationFlags.GatewayGuildMembers)).toBeNull();
    expect(intentsProblem(I.MESSAGE_CONTENT, ApplicationFlags.GatewayMessageContent)).toBeNull();
    const everything = ApplicationFlags.GatewayPresence | MEMBERS_ON | CONTENT_ON;
    expect(intentsProblem(I.GUILD_PRESENCES, everything)).toBe(DISALLOWED_INTENTS);
  });

  it('the application flags, the full ones and the limited ones', () => {
    expect(hasGuildMembers(0)).toBe(false);
    expect(hasGuildMembers(MEMBERS_ON)).toBe(true);
    expect(hasMessageContent(MEMBERS_ON)).toBe(false);
    expect(hasMessageContent(CONTENT_ON)).toBe(true);
  });
});

describe('which events a bot receives', () => {
  it('without the intent, its events don’t arrive; with it, they do', () => {
    expect(receivesEvent(I.GUILDS, 'MESSAGE_CREATE')).toBe(false);
    expect(receivesEvent(I.GUILD_MESSAGES, 'MESSAGE_CREATE')).toBe(true);
    expect(receivesEvent(I.GUILD_MESSAGES, 'MESSAGE_CREATE', { private: true })).toBe(false);
    expect(receivesEvent(I.DIRECT_MESSAGES, 'MESSAGE_CREATE', { private: true })).toBe(true);
    expect(receivesEvent(I.GUILDS, 'CHANNEL_CREATE')).toBe(true);
    expect(receivesEvent(0, 'THREAD_CREATE')).toBe(false);
    expect(receivesEvent(I.GUILD_MESSAGE_REACTIONS, 'MESSAGE_REACTION_ADD')).toBe(true);
    expect(
      receivesEvent(I.GUILD_MESSAGE_REACTIONS, 'MESSAGE_REACTION_ADD', { private: true }),
    ).toBe(false);
    expect(receivesEvent(I.DIRECT_MESSAGE_TYPING, 'TYPING_START', { private: true })).toBe(true);
    expect(receivesEvent(I.GUILD_MESSAGE_POLLS, 'MESSAGE_POLL_VOTE_ADD')).toBe(true);
    expect(receivesEvent(I.DIRECT_MESSAGES, 'CHANNEL_PINS_UPDATE', { private: true })).toBe(true);
  });

  it('READY, RESUMED and USER_UPDATE always', () => {
    for (const event of ['READY', 'RESUMED', 'USER_UPDATE', 'INTERACTION_CREATE']) {
      expect(receivesEvent(0, event)).toBe(true);
    }
  });

  it('members need GUILD_MEMBERS, except the bot’s own update', () => {
    expect(receivesEvent(I.GUILDS, 'GUILD_MEMBER_ADD')).toBe(false);
    expect(receivesEvent(I.GUILD_MEMBERS, 'GUILD_MEMBER_ADD')).toBe(true);
    expect(receivesEvent(0, 'GUILD_MEMBER_UPDATE')).toBe(false);
    expect(receivesEvent(0, 'GUILD_MEMBER_UPDATE', { self: true })).toBe(true);
  });

  it('Klang’s own events and unknown ones never go to bots', () => {
    for (const event of [
      'USER_SETTINGS_UPDATE',
      'MESSAGE_ACK',
      'PRESENCE_UPDATE',
      'CALL_CREATE',
      'toString',
      '',
    ]) {
      expect(receivesEvent(ALL_INTENTS, event)).toBe(false);
    }
  });

  it('every event in the table needs a real intent', () => {
    for (const needed of Object.values(EVENT_INTENTS)) {
      for (const intent of [needed.guild, needed.dm]) {
        if (intent !== null) expect(intent & ~ALL_INTENTS).toBe(0);
      }
    }
  });
});

describe('MESSAGE_CONTENT: the filter (docs/12, 12.5)', () => {
  const inServer = { intents: I.GUILDS | I.GUILD_MESSAGES, botId: BOT, private: false };
  const withContent = { ...inServer, intents: inServer.intents | I.MESSAGE_CONTENT };

  const full = (overrides = {}): ContentFields => ({
    author: { id: compatId(ana.id) },
    content: 'secret',
    embeds: [{ type: 'rich' }],
    attachments: [{ id: '1' }],
    components: [{ type: 1 }],
    poll: { question: { text: 'q' } },
    sticker_items: [{ id: '2' }],
    mentions: [],
    ...overrides,
  });

  it('without it, a server message arrives with its content fields empty', () => {
    const original = full();
    const filtered = filterMessageContent(inServer, original);
    expect(filtered).toEqual({
      author: { id: compatId(ana.id) },
      content: '',
      embeds: [],
      attachments: [],
      components: [],
      sticker_items: [],
      mentions: [],
    });
    expect('poll' in filtered).toBe(false);
    // The original (shared by every bot that reads it) isn't touched.
    expect(original.content).toBe('secret');
  });

  it('with it, the same object goes out', () => {
    const original = full();
    expect(filterMessageContent(withContent, original)).toBe(original);
  });

  it('the three exceptions: a DM, its own message, a mention of it', () => {
    expect(readsContent({ ...inServer, private: true }, full())).toBe(true);
    expect(readsContent(inServer, full({ author: { id: BOT } }))).toBe(true);
    expect(readsContent(inServer, full({ mentions: [{ id: BOT }] }))).toBe(true);
    expect(readsContent(inServer, full({ mentions: [{ id: compatId(ana.id) }] }))).toBe(false);
  });

  it('only the fields the message has are emptied', () => {
    const bare = { author: { id: '1' }, content: 'x', embeds: [], attachments: [], mentions: [] };
    expect(filterMessageContent(inServer, bare)).toEqual({ ...bare, content: '' });
  });

  it('the message it replies to goes through the same rule on its own', () => {
    const replyToBot = full({ referenced_message: full({ author: { id: BOT } }) });
    const filtered = filterMessageContent(inServer, replyToBot);
    expect(filtered.content).toBe('');
    expect(filtered.referenced_message?.content).toBe('secret');

    const mentionWithForeignReply = full({ mentions: [{ id: BOT }], referenced_message: full() });
    const kept = filterMessageContent(inServer, mentionWithForeignReply);
    expect(kept.content).toBe('secret');
    expect(kept.referenced_message?.content).toBe('');
    expect(kept).not.toBe(mentionWithForeignReply);

    const readable = full({ mentions: [{ id: BOT }], referenced_message: null });
    expect(filterMessageContent(inServer, readable)).toBe(readable);
    const both = full({ referenced_message: full() });
    expect(filterMessageContent(withContent, both)).toBe(both);
    expect(
      filterMessageContent(inServer, full({ referenced_message: null })).referenced_message,
    ).toBeNull();
  });

  it('on a real converted message (REST and gateway use the same)', () => {
    const converted = toApiMessage(
      message({ type: 'reply', replyToId: REPLIED_ID, content: 'hello there' }),
      { referencedMessage: message({ id: REPLIED_ID, author: botUser, content: 'ping' }) },
    );
    const filtered = filterMessageContent(inServer, converted);
    expect(filtered.content).toBe('');
    expect(filtered.components).toEqual([]);
    expect(filtered.referenced_message?.content).toBe('ping');
  });

  it('which channel types are DMs', () => {
    expect(isPrivateChannelType(1)).toBe(true);
    expect(isPrivateChannelType(3)).toBe(true);
    expect(isPrivateChannelType(0)).toBe(false);
    expect(isPrivateChannelType(undefined)).toBe(false);
  });
});

describe('GUILD_MEMBERS in GUILD_CREATE', () => {
  it('all members below the threshold with the intent; only itself otherwise', () => {
    expect(guildCreateMembers(I.GUILD_MEMBERS, 10)).toEqual({ members: 'all', large: false });
    expect(guildCreateMembers(I.GUILDS, 10)).toEqual({ members: 'self', large: false });
    expect(guildCreateMembers(I.GUILD_MEMBERS, 51)).toEqual({ members: 'self', large: true });
    expect(guildCreateMembers(I.GUILD_MEMBERS, 200, 250)).toEqual({ members: 'all', large: false });
    expect(guildCreateMembers(I.GUILD_MEMBERS, 50)).toEqual({ members: 'all', large: false });
  });
});
