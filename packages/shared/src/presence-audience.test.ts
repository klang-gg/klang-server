import { describe, expect, it } from 'vitest';

import {
  DEFAULT_PRESENCE_AUDIENCE,
  PRESENCE_AUDIENCES,
  isPresenceVisibleOnPath,
  isPresenceVisibleTo,
  type PresencePathKind,
  type PresenceViewer,
} from './presence-audience.js';

const nobody: PresenceViewer = { self: false, friends: false, sharesServer: false };

describe('isPresenceVisibleTo (R6, per viewer)', () => {
  it('by default, everyone sees it, as before 0.0.28', () => {
    expect(DEFAULT_PRESENCE_AUDIENCE).toBe('everyone');
    expect(isPresenceVisibleTo('everyone', nobody)).toBe(true);
  });

  it('you always see your own', () => {
    for (const audience of PRESENCE_AUDIENCES) {
      expect(isPresenceVisibleTo(audience, { ...nobody, self: true })).toBe(true);
    }
  });

  it('"only friends": a friend yes, someone who only shares a server no', () => {
    expect(isPresenceVisibleTo('friends', { ...nobody, friends: true })).toBe(true);
    expect(isPresenceVisibleTo('friends', { ...nobody, sharesServer: true })).toBe(false);
    expect(isPresenceVisibleTo('friends', nobody)).toBe(false);
  });

  it('"only my servers": the other way round', () => {
    expect(isPresenceVisibleTo('mutual_servers', { ...nobody, sharesServer: true })).toBe(true);
    expect(isPresenceVisibleTo('mutual_servers', { ...nobody, friends: true })).toBe(false);
    // Only a DM or a group with them isn't a server.
    expect(isPresenceVisibleTo('mutual_servers', nobody)).toBe(false);
  });
});

describe('isPresenceVisibleOnPath (R6, per path)', () => {
  const PATHS: PresencePathKind[] = ['server', 'dm', 'group', 'friend'];

  it('"everyone": every path', () => {
    for (const path of PATHS) expect(isPresenceVisibleOnPath('everyone', path)).toBe(true);
  });

  it('"only friends": only the friends’ channels, never a guild', () => {
    expect(PATHS.filter((path) => isPresenceVisibleOnPath('friends', path))).toEqual(['friend']);
  });

  it('"only my servers": only the servers, never DMs, groups or friends', () => {
    expect(PATHS.filter((path) => isPresenceVisibleOnPath('mutual_servers', path))).toEqual([
      'server',
    ]);
  });

  it('agrees with the per-viewer rule: you see it exactly when one of your paths shows it', () => {
    for (const audience of PRESENCE_AUDIENCES) {
      for (const friends of [false, true]) {
        for (const sharesServer of [false, true]) {
          for (const sharesPrivate of [false, true]) {
            const paths: PresencePathKind[] = [
              ...(friends ? (['friend'] as const) : []),
              ...(sharesServer ? (['server'] as const) : []),
              ...(sharesPrivate ? (['dm', 'group'] as const) : []),
            ];
            // Someone on no path doesn't receive anything: nothing to compare.
            if (paths.length === 0) continue;
            const anyPath = paths.some((path) => isPresenceVisibleOnPath(audience, path));
            expect(anyPath).toBe(
              isPresenceVisibleTo(audience, { self: false, friends, sharesServer }),
            );
          }
        }
      }
    }
  });
});
