import { GatewayEvent } from '@klang/protocol';
import { PRESENCE_AUDIENCES, isPresenceVisibleOnPath } from '@klang/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Announcing a presence (announce.ts; docs/03, who sees your status; docs/01, "El reparto"),
 * with Postgres and Valkey replaced by fakes that count what's asked of them:
 *
 * - Announcing costs what it cost before 0.0.28: **two** queries (the guilds, with their type in
 *   the same row, and the friends), whatever the number of servers, DMs, groups and friends, and
 *   none about who sees what (the setting comes from the session). Nothing per recipient.
 * - Each path gets what its kind may see; the friends' frame is serialized once for all.
 * - Offline (or invisible) is offline everywhere, with no game and no custom status.
 */

/** Every `select` the code starts, with the table each one reads first. */
const queries: string[] = [];
let guildRows: { id: bigint; kind: 'server' | 'dm' | 'group' }[] = [];
let friendRows: { targetId: bigint }[] = [];
const published: [string, string][] = [];
let storedActivity: string | null = null;
let valkeyReads = 0;

/** A Drizzle chain that records the table and resolves with the rows of that table. */
function chain(): unknown {
  let table = '';
  const builder: Record<string, unknown> = {};
  for (const method of ['innerJoin', 'leftJoin', 'where', 'orderBy']) {
    builder[method] = () => builder;
  }
  builder['from'] = (source: unknown) => {
    table = (source as Record<symbol, string>)[Symbol.for('drizzle:Name')] ?? '';
    queries.push(table);
    return builder;
  };
  builder['limit'] = () =>
    Promise.resolve(
      table === 'guild_members' ? guildRows : table === 'relationships' ? friendRows : [],
    );
  return builder;
}

vi.mock('./db.js', () => ({ db: { select: () => chain() } }));
vi.mock('./valkey.js', () => ({
  valkey: {
    hget: () => {
      valkeyReads++;
      return Promise.resolve(storedActivity);
    },
    // The game and the custom status, in one read (U2).
    hmget: () => {
      valkeyReads++;
      return Promise.resolve([storedActivity, null]);
    },
    pipeline: () => {
      const batch = {
        publish: (channel: string, payload: string) => {
          published.push([channel, payload]);
          return batch;
        },
        exec: () => Promise.resolve([]),
      };
      return batch;
    },
  },
}));

const { announcePresence, presenceFrames } = await import('./announce.js');

interface Data {
  userId: string;
  status: string;
  guildIds: string[];
  activity: { name: string } | null;
  customStatus: unknown;
}

const dataOf = (payload: string): Data => {
  const parsed = JSON.parse(payload) as { event: string; data: Data };
  expect(parsed.event).toBe(GatewayEvent.PRESENCE_UPDATE);
  return parsed.data;
};

const USER = 7n;
const SERVERS = Array.from({ length: 40 }, (_, i) => ({
  id: 1000n + BigInt(i),
  kind: 'server' as const,
}));
const DMS = Array.from({ length: 30 }, (_, i) => ({ id: 2000n + BigInt(i), kind: 'dm' as const }));
const GROUPS = Array.from({ length: 5 }, (_, i) => ({
  id: 3000n + BigInt(i),
  kind: 'group' as const,
}));
const FRIENDS = Array.from({ length: 25 }, (_, i) => ({ targetId: 5000n + BigInt(i) }));
const hades = { name: 'Hades', gameId: null, startedAt: '2026-11-27T10:00:00.000Z' };

beforeEach(() => {
  queries.length = 0;
  published.length = 0;
  guildRows = [...SERVERS, ...DMS, ...GROUPS];
  friendRows = FRIENDS;
  storedActivity = JSON.stringify(hades);
  valkeyReads = 0;
});

describe('announcing a presence', () => {
  it('asks Postgres twice, whatever the number of guilds and friends, and nothing about the setting', async () => {
    for (const audience of PRESENCE_AUDIENCES) {
      queries.length = 0;
      await announcePresence(USER, 'online', audience, true);
      expect(queries.sort()).toEqual(['guild_members', 'relationships']);
    }
    // Fewer guilds and friends: the same two.
    guildRows = SERVERS.slice(0, 1);
    friendRows = [];
    queries.length = 0;
    await announcePresence(USER, 'idle', 'friends');
    expect(queries.sort()).toEqual(['guild_members', 'relationships']);
  });

  it('each path carries what its kind may see, for every setting', async () => {
    for (const audience of PRESENCE_AUDIENCES) {
      published.length = 0;
      await announcePresence(USER, 'dnd', audience);
      // One per guild and one per friend; not to their own channel (they didn't change it by hand).
      expect(published).toHaveLength(SERVERS.length + DMS.length + GROUPS.length + FRIENDS.length);
      for (const [channel, payload] of published) {
        const data = dataOf(payload);
        const kind = channel.startsWith('guild:')
          ? (guildRows.find((guild) => `guild:${guild.id.toString()}` === channel)?.kind ?? 'none')
          : 'friend';
        expect(kind).not.toBe('none');
        if (kind === 'none') continue;
        const visible = isPresenceVisibleOnPath(audience, kind);
        expect(data.status).toBe(visible ? 'dnd' : 'offline');
        expect(data.activity).toEqual(visible ? hades : null);
        expect(data.customStatus).toBeNull();
        // The path: only that guild, or none for a friend.
        expect(data.guildIds).toEqual(kind === 'friend' ? [] : [channel.slice('guild:'.length)]);
      }
    }
  });

  it('serializes the friends’ frame once for all of them', () => {
    const frames = presenceFrames({
      userId: USER,
      status: 'online',
      audience: 'everyone',
      guilds: [],
      friends: FRIENDS.map((friend) => friend.targetId),
      shown: { activity: null, customStatus: null },
      toOwnTabs: false,
    });
    expect(new Set(frames.map(([, payload]) => payload)).size).toBe(1);
  });

  it('offline or invisible: offline on every path, with nothing; your own tabs see invisible', () => {
    for (const status of ['offline', 'invisible'] as const) {
      const frames = presenceFrames({
        userId: USER,
        status,
        audience: 'everyone',
        guilds: [...SERVERS.slice(0, 2), ...DMS.slice(0, 1)],
        friends: [FRIENDS[0]?.targetId ?? 0n],
        shown: { activity: hades, customStatus: { text: 'x', emoji: null, expiresAt: null } },
        toOwnTabs: true,
      });
      const [own, ...paths] = frames;
      expect(own?.[0]).toBe(`user:${USER.toString()}`);
      expect(dataOf(own?.[1] ?? '').status).toBe(status);
      expect(dataOf(own?.[1] ?? '').guildIds).toHaveLength(3);
      // Your custom status is still yours while invisible (U2); the game isn't shown.
      expect(dataOf(own?.[1] ?? '')).toMatchObject({
        activity: null,
        customStatus: { text: 'x', emoji: null, expiresAt: null },
      });
      for (const [, payload] of paths) {
        expect(dataOf(payload)).toMatchObject({
          status: 'offline',
          activity: null,
          customStatus: null,
        });
      }
    }
  });

  it('your own tabs get your chosen status and game whatever the setting', () => {
    const frames = presenceFrames({
      userId: USER,
      status: 'idle',
      audience: 'friends',
      guilds: SERVERS.slice(0, 3),
      friends: [],
      shown: { activity: hades, customStatus: null },
      toOwnTabs: true,
    });
    const own = frames.find(([channel]) => channel === `user:${USER.toString()}`);
    expect(dataOf(own?.[1] ?? '')).toMatchObject({ status: 'idle', activity: hades });
  });

  it('with the presence offline, the game is not even read', async () => {
    await announcePresence(USER, 'invisible', 'everyone');
    expect(valkeyReads).toBe(0);
    expect(published.every(([, payload]) => dataOf(payload).status === 'offline')).toBe(true);
    await announcePresence(USER, 'online', 'everyone');
    expect(valkeyReads).toBe(1);
  });
});
