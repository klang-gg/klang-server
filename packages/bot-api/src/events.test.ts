import { describe, expect, it } from 'vitest';

import {
  toApiGuildMemberEvent,
  toApiGuildMemberRemoveEvent,
  toApiGuildRoleDeleteEvent,
  toApiGuildRoleEvent,
  toApiMessageDeleteBulkEvent,
  toApiMessageDeleteEvent,
  toApiReactionAddEvent,
  toApiReactionRemoveAllEvent,
  toApiReactionRemoveEmojiEvent,
  toApiReactionRemoveEvent,
  toApiThreadDeleteEvent,
  toApiTypingStartEvent,
} from './events.js';
import { toApiRole } from './guilds.js';
import { compatId } from './ids.js';
import {
  ana,
  bob,
  CHANNEL_ID,
  CONTEXT,
  EMOJI_ID,
  EVERYONE_ID,
  GUILD_ID,
  member,
  MESSAGE_ID,
  MOD_ROLE_ID,
  modRole,
  REPLIED_ID,
  THREAD_ID,
} from './testing/fixtures.js';
import { toApiMember, toApiUser } from './users.js';

const server = { guildId: GUILD_ID, channelId: CHANNEL_ID };
const dm = { ...server, private: true };

describe('deletes', () => {
  it('one message and several, in a server and in a DM', () => {
    expect(toApiMessageDeleteEvent(server, MESSAGE_ID)).toEqual({
      id: compatId(MESSAGE_ID),
      channel_id: compatId(CHANNEL_ID),
      guild_id: compatId(GUILD_ID),
    });
    expect(toApiMessageDeleteEvent(dm, MESSAGE_ID)).toEqual({
      id: compatId(MESSAGE_ID),
      channel_id: compatId(CHANNEL_ID),
    });
    expect(toApiMessageDeleteBulkEvent(server, [MESSAGE_ID, REPLIED_ID])).toEqual({
      ids: [compatId(MESSAGE_ID), compatId(REPLIED_ID)],
      channel_id: compatId(CHANNEL_ID),
      guild_id: compatId(GUILD_ID),
    });
  });
});

describe('reactions', () => {
  const reaction = { messageId: MESSAGE_ID, userId: ana.id, emoji: `klangy:${EMOJI_ID}` };

  it('remove: who, where and the emoji, never a burst', () => {
    expect(toApiReactionRemoveEvent(server, reaction)).toEqual({
      user_id: compatId(ana.id),
      message_id: compatId(MESSAGE_ID),
      channel_id: compatId(CHANNEL_ID),
      guild_id: compatId(GUILD_ID),
      emoji: { id: compatId(EMOJI_ID), name: 'klangy', animated: false },
      burst: false,
      type: 0,
    });
  });

  it('add: with the member in a server and the author when known', () => {
    const event = toApiReactionAddEvent(server, {
      ...reaction,
      member: member(ana),
      context: CONTEXT,
      messageAuthorId: bob.id,
    });
    expect(event.member).toEqual(toApiMember(CONTEXT, member(ana)));
    expect(event.message_author_id).toBe(compatId(bob.id));
    expect(event.burst_colors).toEqual([]);
  });

  it('add in a DM, or without the cache: no member, no author', () => {
    const inDm = toApiReactionAddEvent(dm, { ...reaction, member: member(ana), context: CONTEXT });
    expect('member' in inDm).toBe(false);
    expect('guild_id' in inDm).toBe(false);
    const bare = toApiReactionAddEvent(server, { ...reaction, messageAuthorId: null });
    expect('member' in bare).toBe(false);
    expect('message_author_id' in bare).toBe(false);
    expect('member' in toApiReactionAddEvent(server, { ...reaction, member: member(ana) })).toBe(
      false,
    );
  });

  it('remove one emoji and remove all', () => {
    expect(toApiReactionRemoveEmojiEvent(server, MESSAGE_ID, '👍')).toEqual({
      message_id: compatId(MESSAGE_ID),
      channel_id: compatId(CHANNEL_ID),
      guild_id: compatId(GUILD_ID),
      emoji: { id: null, name: '👍' },
    });
    expect(toApiReactionRemoveAllEvent(dm, MESSAGE_ID)).toEqual({
      message_id: compatId(MESSAGE_ID),
      channel_id: compatId(CHANNEL_ID),
    });
  });
});

describe('typing', () => {
  it('with the member in a server, without it in a DM', () => {
    const event = toApiTypingStartEvent(server, {
      userId: ana.id,
      timestamp: 1_763_121_600,
      member: member(ana),
      context: CONTEXT,
    });
    expect(event).toEqual({
      user_id: compatId(ana.id),
      timestamp: 1_763_121_600,
      channel_id: compatId(CHANNEL_ID),
      guild_id: compatId(GUILD_ID),
      member: toApiMember(CONTEXT, member(ana)),
    });
    const inDm = toApiTypingStartEvent(dm, {
      userId: ana.id,
      timestamp: 1,
      member: member(ana),
      context: CONTEXT,
    });
    expect('member' in inDm).toBe(false);
    expect('member' in toApiTypingStartEvent(server, { userId: ana.id, timestamp: 1 })).toBe(false);
  });
});

describe('members, roles and threads', () => {
  it('a member added or updated carries its guild; one removed, its user', () => {
    expect(toApiGuildMemberEvent(CONTEXT, member(ana, [MOD_ROLE_ID]))).toEqual({
      ...toApiMember(CONTEXT, member(ana, [MOD_ROLE_ID])),
      guild_id: compatId(GUILD_ID),
    });
    expect(toApiGuildMemberRemoveEvent(GUILD_ID, bob)).toEqual({
      guild_id: compatId(GUILD_ID),
      user: toApiUser(bob),
    });
  });

  it('a role created or updated, and deleted (@everyone as the guild)', () => {
    const role = toApiRole(CONTEXT, modRole);
    expect(toApiGuildRoleEvent(GUILD_ID, role)).toEqual({ guild_id: compatId(GUILD_ID), role });
    expect(toApiGuildRoleDeleteEvent(CONTEXT, MOD_ROLE_ID)).toEqual({
      guild_id: compatId(GUILD_ID),
      role_id: compatId(MOD_ROLE_ID),
    });
    expect(toApiGuildRoleDeleteEvent(CONTEXT, EVERYONE_ID).role_id).toBe(compatId(GUILD_ID));
  });

  it('a thread deleted: its id, its channel, its type', () => {
    expect(
      toApiThreadDeleteEvent({ id: THREAD_ID, guildId: GUILD_ID, parentId: CHANNEL_ID }),
    ).toEqual({
      id: compatId(THREAD_ID),
      guild_id: compatId(GUILD_ID),
      parent_id: compatId(CHANNEL_ID),
      type: 11,
    });
  });
});
