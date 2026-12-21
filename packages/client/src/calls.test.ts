import type { Call } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { canRingAgain, incomingCall, nextRingExpiry, pickTone, type CallsState } from './calls.js';

const NOW = Date.parse('2026-10-10T12:00:00.000Z');
const at = (seconds: number): string => new Date(NOW + seconds * 1000).toISOString();
const ME = '1';
const ANA = '2';
const LUIS = '3';

function call(channelId: string, ringing: Call['ringing']): Call {
  return {
    guildId: `g${channelId}`,
    channelId,
    messageId: '9',
    startedBy: ANA,
    startedAt: at(-5),
    ringing,
  };
}

function inside(channelId: string, ...userIds: string[]): Record<string, { channelId: string }> {
  return Object.fromEntries(userIds.map((userId) => [userId, { channelId }]));
}

function state(changes: Partial<CallsState>): CallsState {
  return {
    calls: {},
    serverVoiceStates: undefined,
    me: ME,
    voiceChannelId: null,
    doNotDisturb: false,
    now: NOW,
    ...changes,
  };
}

/** The expected answer, typed so that renaming its fields reaches these literals too. */
const tone = (expected: ReturnType<typeof pickTone>) => expected;

describe('the call tone', () => {
  const ringingMe = { c1: call('c1', [{ userId: ME, until: at(45) }]) };

  it('incoming: I am being called and I am not inside; valid until it expires', () => {
    expect(pickTone(state({ calls: ringingMe }))).toEqual(
      tone({ tone: 'incoming', until: NOW + 45_000 }),
    );
  });

  it('stops on accepting: I am already in that call', () => {
    expect(
      pickTone(
        state({ calls: ringingMe, voiceChannelId: 'c1', serverVoiceStates: inside('c1', ANA, ME) }),
      ).tone,
    ).toBeNull();
  });

  it('stops on declining: it no longer rings for me', () => {
    expect(pickTone(state({ calls: { c1: call('c1', []) } })).tone).toBeNull();
  });

  it('stops on expiring, after 45 seconds, without anything arriving', () => {
    expect(pickTone(state({ calls: ringingMe, now: NOW + 45_001 })).tone).toBeNull();
  });

  it('with "Do not disturb" it is seen, but does not sound', () => {
    expect(pickTone(state({ calls: ringingMe, doNotDisturb: true })).tone).toBeNull();
  });

  it('outgoing: I am alone in the call and it is still ringing for Ana', () => {
    const calling = { c1: call('c1', [{ userId: ANA, until: at(45) }]) };
    const waiting = state({
      calls: calling,
      voiceChannelId: 'c1',
      serverVoiceStates: inside('c1', ME),
    });
    expect(pickTone(waiting)).toEqual(tone({ tone: 'outgoing', until: NOW + 45_000 }));

    // Ana joins: the wait is over.
    expect(pickTone({ ...waiting, serverVoiceStates: inside('c1', ME, ANA) }).tone).toBeNull();
    // Ana declines, or the 45 seconds pass.
    expect(pickTone({ ...waiting, calls: { c1: call('c1', []) } }).tone).toBeNull();
    expect(pickTone({ ...waiting, now: NOW + 46_000 }).tone).toBeNull();
  });

  it('if I am called while waiting, incoming wins', () => {
    const calls = {
      c1: call('c1', [{ userId: ANA, until: at(45) }]),
      c2: call('c2', [{ userId: ME, until: at(30) }]),
    };
    expect(
      pickTone(state({ calls, voiceChannelId: 'c1', serverVoiceStates: inside('c1', ME) })),
    ).toEqual(tone({ tone: 'incoming', until: NOW + 30_000 }));
  });

  it('without a session, nothing', () => {
    expect(pickTone(state({ calls: ringingMe, me: null })).tone).toBeNull();
  });
});

describe('the ringing expiry', () => {
  it('is the first ringing still alive, and nothing once they have all expired', () => {
    const ringing = call('c1', [
      { userId: ANA, until: at(40) },
      { userId: LUIS, until: at(20) },
    ]);
    expect(nextRingExpiry(ringing, NOW)).toBe(NOW + 20_000);
    expect(nextRingExpiry(ringing, NOW + 20_000)).toBe(NOW + 40_000);
    expect(nextRingExpiry(ringing, NOW + 40_000)).toBeNull();
    expect(nextRingExpiry(undefined, NOW)).toBeNull();
  });
});

describe('the incoming call', () => {
  const base = { me: ME, voiceChannelId: null, now: NOW };

  it('is the call ringing for me, until my ringing expires', () => {
    const c1 = call('c1', [
      { userId: ME, until: at(45) },
      { userId: LUIS, until: at(10) },
    ]);
    expect(incomingCall({ ...base, calls: { c1 } })).toEqual({ call: c1, until: NOW + 45_000 });
    expect(incomingCall({ ...base, calls: { c1 }, now: NOW + 45_000 })).toBeNull();
  });

  it('not one I am already in, nor one ringing only for others', () => {
    const mine = call('c1', [{ userId: ME, until: at(45) }]);
    const others = call('c2', [{ userId: LUIS, until: at(45) }]);
    expect(incomingCall({ ...base, calls: { c1: mine }, voiceChannelId: 'c1' })).toBeNull();
    expect(incomingCall({ ...base, calls: { c2: others } })).toBeNull();
  });

  it('skips one whose ringing for me expired, for another still ringing', () => {
    const expired = call('c1', [{ userId: ME, until: at(-1) }]);
    const alive = call('c2', [{ userId: ME, until: at(30) }]);
    expect(incomingCall({ ...base, calls: { c1: expired, c2: alive } })?.call).toBe(alive);
  });

  it('without a session, none', () => {
    const c1 = call('c1', [{ userId: ME, until: at(45) }]);
    expect(incomingCall({ ...base, me: null, calls: { c1 } })).toBeNull();
  });
});

describe('calling again', () => {
  const people = [ME, ANA, LUIS];

  it('is offered when someone is missing and it no longer rings for anyone', () => {
    expect(canRingAgain({ people, me: ME, inCall: new Set([ME]), ringing: [] })).toBe(true);
    expect(canRingAgain({ people, me: ME, inCall: new Set([ME, ANA]), ringing: [] })).toBe(true);
  });

  it('not while it still rings for someone who is not in', () => {
    expect(canRingAgain({ people, me: ME, inCall: new Set([ME]), ringing: [LUIS] })).toBe(false);
  });

  it('not when everyone is in', () => {
    expect(canRingAgain({ people, me: ME, inCall: new Set([ME, ANA, LUIS]), ringing: [] })).toBe(
      false,
    );
  });
});
