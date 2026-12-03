import {
  PRESENCE_AUDIENCES,
  isPresenceVisibleOnPath,
  isPresenceVisibleTo,
  type PresencePathKind,
} from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { presenceUpdatePayloadSchema } from './events.js';
import {
  FRIEND_PRESENCE_PATH,
  SEED_PRESENCE_PATH,
  guildPresencePath,
  mostVisiblePresence,
  presencePathKey,
  withLivePresence,
  withPathPresence,
  withoutPresencePath,
  type PathPresence,
  type PresencePaths,
} from './presence-paths.js';

const game = { name: 'Hades', gameId: null, startedAt: '2026-11-27T10:00:00.000Z' };
const status = { text: 'On holiday', emoji: { name: '🏖️' }, expiresAt: null };
const online: PathPresence = { status: 'online', activity: game, customStatus: status };
const idle: PathPresence = { status: 'idle', activity: null, customStatus: null };
const offline: PathPresence = { status: 'offline', activity: null, customStatus: null };

describe('presencePathKey', () => {
  it('reads the path from guildIds: one guild is its channel, none is the friend channel', () => {
    expect(presencePathKey(['42'])).toBe(guildPresencePath('42'));
    expect(presencePathKey([])).toBe(FRIEND_PRESENCE_PATH);
  });
});

describe('PRESENCE_UPDATE stays backward compatible', () => {
  it('reads a 0.0.27 event (no customStatus) and a 0.0.28 one', () => {
    const old = { userId: '1', status: 'online', guildIds: ['2'], activity: null };
    expect(presenceUpdatePayloadSchema.parse(old).customStatus).toBeUndefined();
    expect(
      presenceUpdatePayloadSchema.parse({ ...old, customStatus: status }).customStatus,
    ).toEqual(status);
    expect(
      presenceUpdatePayloadSchema.parse({ ...old, customStatus: null }).customStatus,
    ).toBeNull();
  });
});

describe('mostVisiblePresence', () => {
  it('knows nothing without paths', () => {
    expect(mostVisiblePresence({})).toBeNull();
  });

  it('with "only friends", a friend who shares a server sees the friend path', () => {
    let paths: PresencePaths = {};
    paths = withLivePresence(paths, guildPresencePath('7'), offline);
    paths = withLivePresence(paths, FRIEND_PRESENCE_PATH, online);
    expect(mostVisiblePresence(paths)).toEqual(online);
    // The order of arrival doesn't matter.
    let reversed: PresencePaths = {};
    reversed = withLivePresence(reversed, FRIEND_PRESENCE_PATH, online);
    reversed = withLivePresence(reversed, guildPresencePath('7'), offline);
    expect(mostVisiblePresence(reversed)).toEqual(online);
  });

  it('when they all say offline, they are offline', () => {
    let paths: PresencePaths = {};
    paths = withLivePresence(paths, guildPresencePath('7'), online);
    paths = withLivePresence(paths, guildPresencePath('7'), offline);
    paths = withLivePresence(paths, FRIEND_PRESENCE_PATH, offline);
    expect(mostVisiblePresence(paths)).toEqual(offline);
  });

  it('between two visible paths, the newest change wins', () => {
    let paths: PresencePaths = {};
    paths = withLivePresence(paths, guildPresencePath('7'), online);
    paths = withLivePresence(paths, FRIEND_PRESENCE_PATH, online);
    // A change reaches the server's path first and the friend's a moment later.
    paths = withLivePresence(paths, guildPresencePath('7'), idle);
    expect(mostVisiblePresence(paths)).toEqual(idle);
    paths = withLivePresence(paths, FRIEND_PRESENCE_PATH, idle);
    expect(mostVisiblePresence(paths)).toEqual(idle);
  });
});

describe('the READY seed', () => {
  it('a members page does not drop it: a friend stays visible next to the server’s offline', () => {
    let paths: PresencePaths = withPathPresence({}, SEED_PRESENCE_PATH, online);
    paths = withPathPresence(paths, guildPresencePath('7'), offline);
    expect(SEED_PRESENCE_PATH in paths).toBe(true);
    expect(mostVisiblePresence(paths)).toEqual(online);
  });

  it('a live PRESENCE_UPDATE drops it: the paths say it from then on', () => {
    let paths: PresencePaths = withPathPresence({}, SEED_PRESENCE_PATH, online);
    paths = withLivePresence(paths, guildPresencePath('7'), offline);
    expect(SEED_PRESENCE_PATH in paths).toBe(false);
    expect(mostVisiblePresence(paths)).toEqual(offline);
  });
});

describe('withoutPresencePath', () => {
  it('drops a guild you left or a friendship that ended, and nothing else', () => {
    let paths: PresencePaths = {};
    paths = withLivePresence(paths, guildPresencePath('7'), offline);
    paths = withLivePresence(paths, FRIEND_PRESENCE_PATH, online);
    const unfriended = withoutPresencePath(paths, FRIEND_PRESENCE_PATH);
    expect(mostVisiblePresence(unfriended)).toEqual(offline);
    expect(withoutPresencePath(unfriended, 'guild:99')).toBe(unfriended);
  });
});

/**
 * The gateway's per-path decision and the client's merge, end to end: for every setting and
 * every kind of viewer, what the client shows from the paths it's on is what the per-person
 * rule says (the `READY`'s).
 */
describe('per path and per person agree', () => {
  const viewers = [
    { name: 'friend in a server', friends: true, server: true, dm: false },
    { name: 'friend with a DM', friends: true, server: false, dm: true },
    { name: 'friend only', friends: true, server: false, dm: false },
    { name: 'server only', friends: false, server: true, dm: false },
    { name: 'DM only', friends: false, server: false, dm: true },
    { name: 'server and DM', friends: false, server: true, dm: true },
  ];

  for (const audience of PRESENCE_AUDIENCES) {
    for (const viewer of viewers) {
      it(`${audience}, ${viewer.name}`, () => {
        const on: [string, PresencePathKind][] = [];
        if (viewer.server) on.push([guildPresencePath('1'), 'server']);
        if (viewer.dm) on.push([guildPresencePath('2'), 'dm']);
        if (viewer.friends) on.push([FRIEND_PRESENCE_PATH, 'friend']);
        let paths: PresencePaths = {};
        for (const [key, kind] of on) {
          paths = withLivePresence(
            paths,
            key,
            isPresenceVisibleOnPath(audience, kind) ? online : offline,
          );
        }
        const expected = isPresenceVisibleTo(audience, {
          self: false,
          friends: viewer.friends,
          sharesServer: viewer.server,
        });
        expect(mostVisiblePresence(paths)?.status === 'online').toBe(expected);
      });
    }
  }
});
