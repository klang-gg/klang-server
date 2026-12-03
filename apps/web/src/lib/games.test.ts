import { describe, expect, it } from 'vitest';

import { playTime } from './games.js';

/** A play time, typed so that renaming its fields follows here too. */
const duration = (hours: number, minutes: number): ReturnType<typeof playTime> => ({
  hours,
  minutes,
});

// The text ("For 25 min") is set by `usePlayingSince` with the translations; here, the count.
describe('playTime', () => {
  const since = '2026-10-10T10:00:00.000Z';
  const plus = (minutes: number) => Date.parse(since) + minutes * 60_000;

  it('in minutes, and in hours from the hour on', () => {
    expect(playTime(since, plus(0.5))).toEqual(duration(0, 0));
    expect(playTime(since, plus(25))).toEqual(duration(0, 25));
    expect(playTime(since, plus(60))).toEqual(duration(1, 0));
    expect(playTime(since, plus(65))).toEqual(duration(1, 5));
    expect(playTime(since, plus(60 * 26 + 3))).toEqual(duration(26, 3));
  });

  it('a clock that runs ahead does not give negative times', () => {
    expect(playTime(since, plus(-10))).toEqual(duration(0, 0));
  });
});
