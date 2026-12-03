import { describe, expect, it } from 'vitest';

import { MIN_SESSION_MINUTES, sessionCounts, isSameGame, recentGamesSchema } from './games.js';

const MINUTE = 60_000;

describe('when a play session counts (docs/02, user_recent_games)', () => {
  it('counts from the set minutes on, not before', () => {
    const now = 10_000_000;
    expect(sessionCounts(now - MIN_SESSION_MINUTES * MINUTE, now)).toBe(true);
    expect(sessionCounts(now - MIN_SESSION_MINUTES * MINUTE + 1, now)).toBe(false);
    expect(sessionCounts(now - 2 * 60 * MINUTE, now)).toBe(true);
  });

  it('a start time in the future does not count', () => {
    expect(sessionCounts(20_000_000, 10_000_000)).toBe(false);
  });
});

describe('same game', () => {
  it('catalogue ones, by their id even if the name changes', () => {
    expect(isSameGame({ gameId: '1', name: 'A' }, { gameId: '1', name: 'B' })).toBe(true);
    expect(isSameGame({ gameId: '1', name: 'A' }, { gameId: '2', name: 'A' })).toBe(false);
  });

  it('your own ones, by name; never equal to a catalogue one', () => {
    expect(isSameGame({ gameId: null, name: 'A' }, { gameId: null, name: 'A' })).toBe(true);
    expect(isSameGame({ gameId: null, name: 'A' }, { gameId: null, name: 'B' })).toBe(false);
    expect(isSameGame({ gameId: null, name: 'A' }, { gameId: '1', name: 'A' })).toBe(false);
    expect(isSameGame({ gameId: '1', name: 'A' }, { gameId: null, name: 'A' })).toBe(false);
  });
});

describe('what reaches the profile', () => {
  it('what and when, without any duration', () => {
    const list = recentGamesSchema.parse({
      games: [{ gameId: null, name: 'Mío', cover: null, lastPlayedAt: '2026-10-10T10:00:00.000Z' }],
    });
    expect(Object.keys(list.games[0] ?? {}).sort()).toEqual([
      'cover',
      'gameId',
      'lastPlayedAt',
      'name',
    ]);
  });

  it('a cover that is not an image_id does not pass', () => {
    expect(
      recentGamesSchema.safeParse({
        games: [{ gameId: null, name: 'X', cover: 'https://otro', lastPlayedAt: 'x' }],
      }).success,
    ).toBe(false);
  });
});
