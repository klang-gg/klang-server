import { useGatewayStore } from '@klang/client/gateway-store';
import type { Activity, PublicUser, Relationship, VoiceState } from '@klang/shared';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  friendsInCall,
  activeNowKeys,
  activeNowEntry,
  screenToWatch,
  type ActiveNowEntry,
  type ActiveNowSource,
} from './active-now.js';

const ME = '1';

function user(id: string, status: PublicUser['status'] = 'online'): PublicUser {
  return { id, username: `p${id}`, displayName: `P${id}`, status } as unknown as PublicUser;
}

function friendship(id: string, type: Relationship['type'] = 'friend'): Relationship {
  return { user: user(id), type, createdAt: new Date(0).toISOString() };
}

function voice(
  userId: string,
  guildId: string,
  channelId: string,
  since = '2026-10-12T10:00:00.000Z',
  extra: Partial<VoiceState> = {},
): VoiceState {
  return {
    guildId,
    channelId,
    userId,
    sessionId: `s${userId}`,
    selfMute: false,
    selfDeaf: false,
    selfVideo: false,
    selfStream: false,
    mute: false,
    deaf: false,
    user: user(userId),
    channelSince: since,
    ...extra,
  };
}

function game(name: string, startedAt: string): Activity {
  return { name, gameId: null, startedAt, cover: null };
}

function source(partial: Partial<ActiveNowSource>): ActiveNowSource {
  return { relationships: [], presences: {}, activities: {}, voiceStates: {}, ...partial };
}

function group(states: VoiceState[]): ActiveNowSource['voiceStates'] {
  const byGuild: Record<string, Record<string, VoiceState>> = {};
  for (const state of states) {
    byGuild[state.guildId] = { ...byGuild[state.guildId], [state.userId]: state };
  }
  return byGuild;
}

/** An entry, typed so that renaming its fields follows here too. */
const entry = (expected: ActiveNowEntry) => expected;

describe('what shows in "Active now"', () => {
  it('without friends in view, nothing', () => {
    expect(activeNowKeys(source({}))).toEqual([]);
    expect(
      activeNowKeys(
        source({
          relationships: [friendship('2')],
          presences: { '2': 'offline' },
          activities: { '2': game('Hades', '2026-10-12T10:00:00.000Z') },
        }),
      ),
    ).toEqual([]);
  });

  it('only friends: neither requests, nor blocked people, nor people from a server', () => {
    const keys = activeNowKeys(
      source({
        relationships: [friendship('2', 'pending_incoming'), friendship('3', 'blocked')],
        activities: {
          '2': game('Hades', '2026-10-12T10:00:00.000Z'),
          '3': game('Hades', '2026-10-12T10:00:00.000Z'),
          '4': game('Hades', '2026-10-12T10:00:00.000Z'),
        },
        voiceStates: group([voice('4', '100', '101')]),
      }),
    );
    expect(keys).toEqual([]);
  });

  it('the calls on top, the one with most friends first; then the games, the oldest on top', () => {
    const keys = activeNowKeys(
      source({
        relationships: ['2', '3', '4', '5', '6'].map((id) => friendship(id)),
        activities: {
          '5': game('Celeste', '2026-10-12T11:00:00.000Z'),
          '6': game('Hades', '2026-10-12T09:00:00.000Z'),
        },
        voiceStates: group([
          voice('2', '100', '101', '2026-10-12T08:00:00.000Z'),
          voice('3', '200', '201', '2026-10-12T09:00:00.000Z'),
          voice('4', '200', '201', '2026-10-12T09:00:00.000Z'),
          // Someone who isn't a friend doesn't make a call show.
          voice('9', '300', '301'),
        ]),
      }),
    );
    expect(keys).toEqual(['voice:200:201', 'voice:100:101', 'game:6', 'game:5']);
  });

  it('whoever plays and is in a call shows in the call, not twice', () => {
    const keys = activeNowKeys(
      source({
        relationships: [friendship('2')],
        activities: { '2': game('Hades', '2026-10-12T10:00:00.000Z') },
        voiceStates: group([voice('2', '100', '101')]),
      }),
    );
    expect(keys).toEqual(['voice:100:101']);
  });

  it('an invisible friend does not make their call show, even if seen in the channel', () => {
    const keys = activeNowKeys(
      source({
        relationships: [friendship('2')],
        presences: { '2': 'offline' },
        voiceStates: group([voice('2', '100', '101')]),
      }),
    );
    expect(keys).toEqual([]);
  });

  it('the keys are read back', () => {
    expect(activeNowEntry('voice:100:101')).toEqual(
      entry({ kind: 'voice', guildId: '100', channelId: '101' }),
    );
    expect(activeNowEntry('game:2')).toEqual(entry({ kind: 'game', userId: '2' }));
    expect(activeNowEntry('otra:cosa')).toBeNull();
  });
});

describe('inside a call', () => {
  const friends = new Set(['2', '3']);

  it('names the friends, not the rest', () => {
    const inside = [voice('9', '100', '101'), voice('3', '100', '101'), voice('2', '100', '101')];
    expect(friendsInCall(inside, friends).map((state) => state.userId)).toEqual(['2', '3']);
  });

  it('"Watch screen" opens a friend’s before someone else’s, and never mine', () => {
    const other = voice('9', '100', '101', undefined, { selfStream: true });
    const friend = voice('3', '100', '101', undefined, { selfStream: true });
    const mine = voice(ME, '100', '101', undefined, { selfStream: true });
    expect(screenToWatch([other, friend], friends, ME)?.userId).toBe('3');
    expect(screenToWatch([other], friends, ME)?.userId).toBe('9');
    expect(screenToWatch([mine], friends, ME)).toBeNull();
    expect(screenToWatch([voice('2', '100', '101')], friends, ME)).toBeNull();
  });
});

/**
 * With the real gateway reducer: what arrives through the gateway moves the list, and what
 * isn't its business (a message) doesn't even change its keys.
 */
describe('with what arrives through the gateway', () => {
  const keys = () => activeNowKeys(useGatewayStore.getState());

  beforeEach(() => {
    useGatewayStore.setState({
      user: user(ME),
      relationships: [friendship('2')],
      presences: {},
      activities: {},
      voiceStates: {},
      lastMessages: {},
    });
  });

  it('a friend’s game through their channel (without guilds) comes in and goes', () => {
    const { onPresence } = useGatewayStore.getState();
    onPresence('2', 'online', game('Hades', '2026-10-12T10:00:00.000Z'));
    expect(keys()).toEqual(['game:2']);
    onPresence('2', 'online', null);
    expect(keys()).toEqual([]);
  });

  it('joining, switching channel and leaving voice', () => {
    const { onVoiceState } = useGatewayStore.getState();
    onVoiceState(voice('2', '100', '101'));
    expect(keys()).toEqual(['voice:100:101']);
    onVoiceState({ guildId: '100', channelId: null, userId: '2', sessionId: 's2' });
    onVoiceState(voice('2', '100', '102'));
    expect(keys()).toEqual(['voice:100:102']);
    onVoiceState({ guildId: '100', channelId: null, userId: '2', sessionId: 's2' });
    expect(keys()).toEqual([]);
  });

  it('going invisible takes it out, and so does a removed friendship', () => {
    const { onPresence, onRelationshipRemove } = useGatewayStore.getState();
    onPresence('2', 'online', game('Hades', '2026-10-12T10:00:00.000Z'));
    onPresence('2', 'offline', null);
    expect(keys()).toEqual([]);
    onPresence('2', 'online', game('Hades', '2026-10-12T10:00:00.000Z'));
    onRelationshipRemove('2');
    expect(keys()).toEqual([]);
  });

  it('a new message touches nothing the column reads', () => {
    useGatewayStore.getState().onPresence('2', 'online', game('Hades', '2026-10-12T10:00:00.000Z'));
    useGatewayStore.getState().onVoiceState(voice('2', '100', '101'));
    const before = useGatewayStore.getState();
    useGatewayStore.getState().onMessage('canal', '999', false);
    const after = useGatewayStore.getState();
    expect(after.relationships).toBe(before.relationships);
    expect(after.presences).toBe(before.presences);
    expect(after.activities).toBe(before.activities);
    expect(after.voiceStates).toBe(before.voiceStates);
  });
});
