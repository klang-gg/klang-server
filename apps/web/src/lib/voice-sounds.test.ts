import type { Call, VoiceState } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import {
  soundForPeer,
  soundForScreenShare,
  soundForPushToTalk,
  pickTone,
  type CallsState,
} from './voice-sounds.js';

type ScreenChange = Parameters<typeof soundForScreenShare>[0];

describe('someone joins or leaves my channel', () => {
  it('joining and leaving sound; staying does not', () => {
    expect(soundForPeer({ wasThere: false, isThere: true, deafened: false })).toBe('join');
    expect(soundForPeer({ wasThere: true, isThere: false, deafened: false })).toBe('leave');
    expect(soundForPeer({ wasThere: true, isThere: true, deafened: false })).toBeNull();
  });

  it('deafened, nobody is heard arriving', () => {
    expect(soundForPeer({ wasThere: false, isThere: true, deafened: true })).toBeNull();
  });
});

describe('screen sharing', () => {
  const base = {
    connected: true,
    stillInRoom: true,
    deafened: false,
  } satisfies Partial<ScreenChange>;

  it('mine: it sounds when starting and when stopping', () => {
    expect(soundForScreenShare({ ...base, starts: true, mine: true })).toBe('share');
    expect(soundForScreenShare({ ...base, starts: false, mine: true })).toBe('stopSharing');
  });

  it("another person's in the room: the same", () => {
    expect(soundForScreenShare({ ...base, starts: true, mine: false })).toBe('share');
    expect(soundForScreenShare({ ...base, starts: false, mine: false })).toBe('stopSharing');
  });

  it('whoever leaves while sharing: it sounds that they leave, not that they stop sharing', () => {
    expect(
      soundForScreenShare({ ...base, starts: false, mine: false, stillInRoom: false }),
    ).toBeNull();
  });

  it('what was already shared when joining does not sound: it arrives while I connect', () => {
    expect(
      soundForScreenShare({ ...base, connected: false, starts: true, mine: false }),
    ).toBeNull();
  });

  it("deafened, the others' is not heard, but mine is", () => {
    const deafened = { ...base, deafened: true } satisfies Partial<ScreenChange>;
    expect(soundForScreenShare({ ...deafened, starts: true, mine: false })).toBeNull();
    expect(soundForScreenShare({ ...deafened, starts: true, mine: true })).toBe('share');
  });
});

const NOW = Date.parse('2026-10-10T12:00:00.000Z');
const at = (seconds: number): string => new Date(NOW + seconds * 1000).toISOString();
const ME = '1';
const ANA = '2';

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

function inside(channelId: string, ...userIds: string[]): Record<string, VoiceState> {
  return Object.fromEntries(
    userIds.map((userId) => [userId, { channelId, userId } as unknown as VoiceState]),
  );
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

describe('push to talk', () => {
  it('on press it only sounds if you start being heard', () => {
    expect(soundForPushToTalk({ pressed: true, audible: true, soundedOnPress: false })).toBe(
      'talk',
    );
    expect(soundForPushToTalk({ pressed: true, audible: false, soundedOnPress: false })).toBeNull();
  });

  it('on release it only sounds if it sounded on press', () => {
    expect(soundForPushToTalk({ pressed: false, audible: false, soundedOnPress: true })).toBe(
      'stopTalking',
    );
    expect(soundForPushToTalk({ pressed: false, audible: true, soundedOnPress: false })).toBeNull();
  });
});
