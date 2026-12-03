import { describe, expect, it } from 'vitest';

import {
  MUTE_DURATIONS,
  MUTE_FOREVER,
  muteUntil,
  untilToMillis,
  isMutedNow,
  muteRequestSchema,
  activeMute,
  mentionClaimsYou,
  type ServerMention,
} from './mutes.js';

/** Muting (docs/02 and docs/03, muting): durations, forever, expiry and mentions. */
const NOW = Date.parse('2026-10-18T16:30:00.000Z');

describe('muteRequestSchema', () => {
  it('accepts the four menu durations and "until I turn it back on"', () => {
    for (const durationSeconds of [...MUTE_DURATIONS, null]) {
      expect(muteRequestSchema.parse({ durationSeconds })).toEqual({ durationSeconds });
    }
  });

  it('rejects any other, a missing duration and anything extra', () => {
    for (const body of [
      { durationSeconds: 60 },
      { durationSeconds: 900.5 },
      { durationSeconds: '900' },
      { durationSeconds: -900 },
      {},
      { durationSeconds: 900, otro: true },
    ]) {
      expect(muteRequestSchema.safeParse(body).success).toBe(false);
    }
  });
});

describe('until when', () => {
  it('a duration counts from now; without one, the forever date', () => {
    expect(muteUntil(900, NOW).toISOString()).toBe('2026-10-18T16:45:00.000Z');
    expect(muteUntil(86_400, NOW).toISOString()).toBe('2026-10-19T16:30:00.000Z');
    expect(muteUntil(null, NOW)).toEqual(MUTE_FOREVER);
  });

  it('outwards: nothing if there is none or it expired; the time; or null forever', () => {
    expect(activeMute(null, NOW)).toBeNull();
    expect(activeMute(new Date(NOW - 1), NOW)).toBeNull();
    expect(activeMute(new Date(NOW), NOW)).toBeNull();
    expect(activeMute(new Date(NOW + 60_000), NOW)).toEqual({
      until: '2026-10-18T16:31:00.000Z',
    });
    expect(activeMute(MUTE_FOREVER, NOW)).toEqual({ until: null });
  });

  it('on the client, forever is Infinity and it expires on its own when its time passes', () => {
    const until = untilToMillis('2026-10-18T16:45:00.000Z');
    expect(isMutedNow(until, NOW)).toBe(true);
    expect(isMutedNow(until, until)).toBe(false);
    expect(isMutedNow(until, until + 1)).toBe(false);
    expect(isMutedNow(untilToMillis(null), Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(isMutedNow(undefined, NOW)).toBe(false);
    // A broken date mutes nothing.
    expect(isMutedNow(untilToMillis('mañana'), NOW)).toBe(false);
  });
});

describe('mentionClaimsYou', () => {
  const NONE: ServerMention = { direct: false, byRole: false, general: false };

  it('without a mute, any mention', () => {
    expect(mentionClaimsYou({ ...NONE, direct: true }, false)).toBe(true);
    expect(mentionClaimsYou({ ...NONE, byRole: true }, false)).toBe(true);
    expect(mentionClaimsYou({ ...NONE, general: true }, false)).toBe(true);
    expect(mentionClaimsYou(NONE, false)).toBe(false);
  });

  it('while muted, your name and your roles; @everyone, no', () => {
    expect(mentionClaimsYou({ ...NONE, direct: true }, true)).toBe(true);
    expect(mentionClaimsYou({ ...NONE, byRole: true }, true)).toBe(true);
    expect(mentionClaimsYou({ ...NONE, general: true }, true)).toBe(false);
    expect(mentionClaimsYou({ direct: true, byRole: false, general: true }, true)).toBe(true);
  });
});
