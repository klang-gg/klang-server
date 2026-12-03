import { describe, expect, it } from 'vitest';

import { eventScopeOf, parsePublishedEvent, scopeOf } from './envelope.js';

describe('parsePublishedEvent', () => {
  it('reads what the API publishes, and null if it is not JSON', () => {
    expect(parsePublishedEvent('{"event":"MESSAGE_CREATE","data":{"id":"1"}}')).toEqual({
      event: 'MESSAGE_CREATE',
      data: { id: '1' },
    });
    expect(parsePublishedEvent('{not json')).toBeNull();
  });
});

describe('scopeOf', () => {
  it('takes the guild and the channel only when both are snowflakes', () => {
    expect(scopeOf({ guildId: '10', channelId: '20' })).toEqual({ guildId: 10n, channelId: 20n });
    expect(scopeOf({ guildId: '10', channelId: null })).toBeNull();
    expect(scopeOf({ guildId: '10', channelId: '2x' })).toBeNull();
    expect(scopeOf({ guildId: 10, channelId: '20' })).toBeNull();
    expect(scopeOf(null)).toBeNull();
    expect(scopeOf('10')).toBeNull();
  });
});

describe('eventScopeOf', () => {
  const message = { event: 'MESSAGE_CREATE', data: { guildId: '10', channelId: '20' } } as const;

  it("what goes through a person's channel is never filtered by channel", () => {
    expect(eventScopeOf('user:5', message)).toBeNull();
  });

  it("on a guild's, the payload's channel", () => {
    expect(eventScopeOf('guild:10', message)).toEqual({ guildId: 10n, channelId: 20n });
  });

  it('`visibleIn` goes first: a thread is filtered by its channel', () => {
    const inThread = {
      event: 'MESSAGE_CREATE',
      data: { guildId: '10', channelId: '30' },
      visibleIn: '20',
    } as const;
    expect(eventScopeOf('guild:10', inThread)).toEqual({ guildId: 10n, channelId: 20n });
  });

  it('`visibleIn` for an event that carries no channel (a voice leave)', () => {
    const leave = {
      event: 'VOICE_STATE_UPDATE',
      data: { guildId: '10', channelId: null },
      visibleIn: '20',
    } as const;
    expect(eventScopeOf('guild:10', leave)).toEqual({ guildId: 10n, channelId: 20n });
  });

  it('what is about no channel (presence, members) is not filtered', () => {
    expect(eventScopeOf('guild:10', { event: 'PRESENCE_UPDATE', data: { userId: '5' } })).toBe(
      null,
    );
  });
});
