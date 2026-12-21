import { describe, expect, it } from 'vitest';

import { soundForPeer, soundForScreenShare, soundForPushToTalk } from './voice-sounds.js';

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

// The call tone's rules (`pickTone`) are tested in @klang/client (calls.test.ts).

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
