import { describe, expect, it } from 'vitest';

import { compatId } from './ids.js';
import { apiPollCreateSchema, pollVotersQuerySchema, toApiPollVoteEvents } from './polls.js';
import { createMessageBodySchema, isEmptyMessage } from './schemas.js';
import { CHANNEL_ID, EMOJI_ID, GUILD_ID } from './testing/fixtures.js';

const answer = (text: string, emoji?: Record<string, unknown>) => ({
  poll_media: emoji === undefined ? { text } : { text, emoji },
});

describe('a bot’s poll', () => {
  it('Discord’s request → Klang’s, with its emojis (Unicode by name, a server one by id)', () => {
    const poll = apiPollCreateSchema.parse({
      question: { text: 'Lunch?' },
      answers: [
        answer('Pizza', { name: '🍕' }),
        answer('Sushi', { id: compatId(EMOJI_ID), name: 'sushi' }),
        answer('Soup', { id: compatId(EMOJI_ID), animated: true }),
      ],
      duration: 8,
      allow_multiselect: true,
      layout_type: 1,
    });
    expect(poll).toEqual({
      question: 'Lunch?',
      answers: [
        { text: 'Pizza', emoji: '🍕' },
        { text: 'Sushi', emoji: `sushi:${EMOJI_ID}` },
        // Without a name the API puts the real one.
        { text: 'Soup', emoji: `a:emoji:${EMOJI_ID}` },
      ],
      allowMultiselect: true,
      duration: 8,
    });
  });

  it('24 hours and a single choice by default, as Discord', () => {
    expect(
      apiPollCreateSchema.parse({ question: { text: 'Q' }, answers: [answer('a'), answer('b')] }),
    ).toMatchObject({ duration: 24, allowMultiselect: false });
  });

  it('what Klang doesn’t have is a problem on Discord’s path: other durations, one answer, layouts', () => {
    const problems = (body: unknown) => {
      const result = apiPollCreateSchema.safeParse(body);
      return result.success ? [] : result.error.issues.map((issue) => issue.path.join('.'));
    };
    const base = { question: { text: 'Q' }, answers: [answer('a'), answer('b')] };
    expect(problems({ ...base, duration: 48 })).toEqual(['duration']);
    expect(problems({ ...base, answers: [answer('a')] })).toEqual(['answers']);
    expect(problems({ ...base, layout_type: 2 })).toEqual(['layout_type']);
    expect(problems({ ...base, question: { text: 'x'.repeat(301) } })).toEqual(['question.text']);
    expect(problems({ ...base, answers: [answer('a'), answer('b'.repeat(56))] })).toEqual([
      'answers.1.poll_media.text',
    ]);
    expect(problems({ ...base, answers: [answer('a'), answer('b', { name: 'not one' })] })).toEqual(
      ['answers.1.poll_media.emoji'],
    );
  });

  it('a message with only a poll isn’t empty; with IS_COMPONENTS_V2 a poll is refused', () => {
    const body = createMessageBodySchema.parse({
      poll: { question: { text: 'Q' }, answers: [answer('a'), answer('b')] },
    });
    expect(body.poll).toMatchObject({ question: 'Q' });
    expect(isEmptyMessage(body)).toBe(false);
    expect(isEmptyMessage({ ...body, poll: null })).toBe(true);
    expect(
      createMessageBodySchema.safeParse({
        flags: 1 << 15,
        components: [{ type: 10, content: 'hi' }],
        poll: { question: { text: 'Q' }, answers: [answer('a'), answer('b')] },
      }).success,
    ).toBe(false);
  });
});

describe('who voted', () => {
  it('25 by default, up to 100, after a user (either id)', () => {
    expect(pollVotersQuerySchema.parse({})).toEqual({ limit: 25 });
    expect(pollVotersQuerySchema.parse({ after: compatId('5000'), limit: '100' })).toEqual({
      after: '5000',
      limit: 100,
    });
    expect(pollVotersQuerySchema.safeParse({ limit: '101' }).success).toBe(false);
    expect(pollVotersQuerySchema.safeParse({ after: 'me' }).success).toBe(false);
  });
});

describe('the vote events', () => {
  const vote = {
    guildId: GUILD_ID,
    channelId: CHANNEL_ID,
    messageId: '9000',
    userId: '9001',
    added: [3],
    removed: [1, 2],
  };

  it('removes first, then adds, one per answer; the guild only in a server', () => {
    const events = toApiPollVoteEvents(vote, { private: false });
    expect(events.map((event) => [event.name, event.data.answer_id])).toEqual([
      ['MESSAGE_POLL_VOTE_REMOVE', 1],
      ['MESSAGE_POLL_VOTE_REMOVE', 2],
      ['MESSAGE_POLL_VOTE_ADD', 3],
    ]);
    expect(events[0]?.data).toEqual({
      user_id: compatId('9001'),
      channel_id: compatId(CHANNEL_ID),
      message_id: compatId('9000'),
      guild_id: compatId(GUILD_ID),
      answer_id: 1,
    });
    expect(toApiPollVoteEvents(vote, { private: true })[0]?.data).not.toHaveProperty('guild_id');
  });

  it('without what changed (an 0.0.26 API), nothing', () => {
    expect(
      toApiPollVoteEvents({ ...vote, added: undefined, removed: undefined }, { private: false }),
    ).toEqual([]);
  });
});
