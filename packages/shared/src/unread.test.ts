import { describe, expect, it } from 'vitest';

import {
  countsAsUnreadMention,
  unreadMentionCount,
  unreadPointerFor,
  type UnreadCandidate,
  type UnreadViewer,
} from './unread.js';

/** "Mark unread" (docs/02, `read_states`): the pointer and the recomputed counter. */
const ME = '100';
const OTHER = '200';

function message(overrides: Partial<UnreadCandidate> = {}): UnreadCandidate {
  return {
    type: 'default',
    authorId: OTHER,
    deleted: false,
    mentionUserIds: [],
    mentionRoleIds: [],
    mentionsEveryone: false,
    ...overrides,
  };
}

const inPrivate: UnreadViewer = { userId: ME, conversation: 'private', roleIds: [], muted: false };
const inServer: UnreadViewer = { userId: ME, conversation: 'server', roleIds: ['7'], muted: false };

describe('unreadPointerFor', () => {
  it('is the id right before the message, so that message is the first unread', () => {
    expect(unreadPointerFor('236234273091792896')).toBe('236234273091792895');
    expect(BigInt(unreadPointerFor('5')) < 5n).toBe(true);
  });
});

describe('countsAsUnreadMention in a DM or a group', () => {
  it('counts every message from someone else, as when it arrives', () => {
    expect(countsAsUnreadMention(message(), inPrivate)).toBe(true);
    expect(countsAsUnreadMention(message({ type: 'reply' }), inPrivate)).toBe(true);
    // From a deleted account: it isn't yours.
    expect(countsAsUnreadMention(message({ authorId: null }), inPrivate)).toBe(true);
  });

  it("doesn't count yours, deleted ones or system notices", () => {
    expect(countsAsUnreadMention(message({ authorId: ME }), inPrivate)).toBe(false);
    expect(countsAsUnreadMention(message({ deleted: true }), inPrivate)).toBe(false);
    expect(countsAsUnreadMention(message({ type: 'call_started' }), inPrivate)).toBe(false);
    expect(countsAsUnreadMention(message({ type: 'pin' }), inPrivate)).toBe(false);
  });
});

describe('countsAsUnreadMention in a server', () => {
  it('only counts what mentions you: by name, by a role of yours or everyone', () => {
    expect(countsAsUnreadMention(message(), inServer)).toBe(false);
    expect(countsAsUnreadMention(message({ mentionUserIds: [ME] }), inServer)).toBe(true);
    expect(countsAsUnreadMention(message({ mentionRoleIds: ['7'] }), inServer)).toBe(true);
    expect(countsAsUnreadMention(message({ mentionRoleIds: ['8'] }), inServer)).toBe(false);
    expect(countsAsUnreadMention(message({ mentionsEveryone: true }), inServer)).toBe(true);
  });

  it('with the server or the channel muted, @everyone stops counting and your name not', () => {
    const muted = { ...inServer, muted: true };
    expect(countsAsUnreadMention(message({ mentionsEveryone: true }), muted)).toBe(false);
    expect(countsAsUnreadMention(message({ mentionUserIds: [ME] }), muted)).toBe(true);
    expect(countsAsUnreadMention(message({ mentionRoleIds: ['7'] }), muted)).toBe(true);
  });

  it("doesn't count a mention you wrote, or one in a deleted message", () => {
    expect(countsAsUnreadMention(message({ authorId: ME, mentionsEveryone: true }), inServer)).toBe(
      false,
    );
    expect(countsAsUnreadMention(message({ deleted: true, mentionUserIds: [ME] }), inServer)).toBe(
      false,
    );
  });
});

describe('unreadMentionCount', () => {
  it('adds up the ones that count', () => {
    const messages = [
      message(),
      message({ authorId: ME }),
      message({ mentionUserIds: [ME] }),
      message({ type: 'call_started' }),
    ];
    expect(unreadMentionCount(messages, inPrivate)).toBe(2);
    expect(unreadMentionCount(messages, inServer)).toBe(1);
    expect(unreadMentionCount([], inServer)).toBe(0);
  });
});
