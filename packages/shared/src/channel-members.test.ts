import { describe, expect, it } from 'vitest';

import { toViewOverwrites, whoSeesChannel } from './channel-members.js';
import {
  ALL_PERMISSIONS,
  DEFAULT_EVERYONE_PERMISSIONS,
  Permission,
  computePermissions,
  has,
  type Overwrite,
} from './permissions.js';
import { type GuildRole, type Server, type ServerChannel } from './server.js';

/**
 * A channel's member list shows whoever sees it. A bug here opens nothing (messages are
 * filtered on the server), but it shows too much or too little: every case of the
 * algorithm is tested, and that with only the `VIEW_CHANNEL` bit of the overwrites the
 * result is the same as with the whole overwrites.
 */

const VIEW = Permission.VIEW_CHANNEL;

function makeRole(id: string, permissions: bigint, extra: Partial<GuildRole> = {}): GuildRole {
  return {
    id,
    guildId: 'g',
    name: id,
    color: 0,
    permissions: permissions.toString(),
    position: 1,
    hoist: false,
    mentionable: false,
    isEveryone: false,
    ...extra,
  };
}

const EVERYONE = makeRole('g', DEFAULT_EVERYONE_PERMISSIONS, { isEveryone: true, position: 0 });
const STAFF = makeRole('staff', 0n, { position: 2 });
const ADMIN = makeRole('admin', Permission.ADMINISTRATOR, { position: 3 });
const VIP = makeRole('vip', 0n);

function makeChannel(
  id: string,
  extra: Partial<ServerChannel> = {},
  overwrites?: Record<string, Overwrite>,
): ServerChannel {
  const view = overwrites ? toViewOverwrites(new Map(Object.entries(overwrites))) : undefined;
  return {
    id,
    guildId: 'g',
    type: 'text',
    name: id,
    topic: null,
    position: 0,
    parentId: null,
    lastMessageId: null,
    userLimit: null,
    permissions: VIEW.toString(),
    ...(view ? { viewOverwrites: view } : {}),
    ...extra,
  };
}

function makeServer(
  channels: ServerChannel[],
  roles: GuildRole[] = [EVERYONE, STAFF, ADMIN, VIP],
): Pick<Server, 'ownerId' | 'roles' | 'channels'> {
  return { ownerId: 'dueña', roles, channels };
}

/** Closed to @everyone; open to the `staff` role. */
const PRIVATE = { g: { allow: 0n, deny: VIEW }, staff: { allow: VIEW, deny: 0n } };

describe('who sees a channel', () => {
  it('public channel: everyone, without asking anyone', () => {
    const sees = whoSeesChannel(makeServer([makeChannel('general')]), 'general');

    expect(sees('ana', [])).toBe(true);
    expect(sees('bea', ['vip'])).toBe(true);
  });

  it('private channel: whoever has the allowed role, and nobody else', () => {
    const sees = whoSeesChannel(makeServer([makeChannel('staff', {}, PRIVATE)]), 'staff');

    expect(sees('ana', ['staff'])).toBe(true);
    expect(sees('ana', ['staff', 'vip'])).toBe(true);
    expect(sees('bea', [])).toBe(false);
    expect(sees('bea', ['vip'])).toBe(false);
  });

  it('a person overwrite opens and closes only for them', () => {
    const sees = whoSeesChannel(
      makeServer([makeChannel('staff', {}, { ...PRIVATE, bea: { allow: VIEW, deny: 0n } })]),
      'staff',
    );
    expect(sees('bea', [])).toBe(true);
    expect(sees('dani', [])).toBe(false);

    const general = whoSeesChannel(
      makeServer([makeChannel('general', {}, { carla: { allow: 0n, deny: VIEW } })]),
      'general',
    );
    // Not even with the role: the person's is the last word of their layer.
    expect(general('carla', ['staff'])).toBe(false);
    expect(general('dani', [])).toBe(true);
  });

  it('a channel inside a private category inherits it, and its own wins', () => {
    const category = makeChannel('equipo', { type: 'category' }, PRIVATE);
    const plain = makeChannel('planes', { parentId: 'equipo' });
    const open = makeChannel('anuncios', { parentId: 'equipo' }, { g: { allow: VIEW, deny: 0n } });
    const server = makeServer([category, plain, open]);

    const plans = whoSeesChannel(server, 'planes');
    expect(plans('ana', ['staff'])).toBe(true);
    expect(plans('bea', [])).toBe(false);

    // The channel's @everyone goes after the category's role, and wins.
    const news = whoSeesChannel(server, 'anuncios');
    expect(news('bea', [])).toBe(true);
  });

  it('admins and the owner always pass, without looking at overwrites', () => {
    const sees = whoSeesChannel(
      makeServer([makeChannel('staff', {}, { ...PRIVATE, eva: { allow: 0n, deny: VIEW } })]),
      'staff',
    );

    expect(sees('eva', ['admin'])).toBe(true);
    expect(sees('dueña', [])).toBe(true);
  });

  it('an @everyone without VIEW_CHANNEL leaves out whoever has no role that grants it', () => {
    const sees = whoSeesChannel(
      makeServer(
        [makeChannel('general')],
        [makeRole('g', 0n, { isEveryone: true, position: 0 }), makeRole('miembro', VIEW), ADMIN],
      ),
      'general',
    );

    expect(sees('ana', ['miembro'])).toBe(true);
    expect(sees('bea', [])).toBe(false);
  });

  it('a channel that is not in the view yet does not filter', () => {
    const sees = whoSeesChannel(makeServer([makeChannel('general')]), 'otro');
    expect(sees('ana', [])).toBe(true);
  });

  it('only the VIEW_CHANNEL bit gives the same as the whole overwrites', () => {
    // Random combinations (seeded): roles with and without VIEW_CHANNEL and ADMINISTRATOR,
    // overwrites on the category and on the channel with all kinds of bits.
    let seed = 7;
    const random = (): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    const bits = (): bigint => {
      let result = 0n;
      for (const bit of [VIEW, Permission.SEND_MESSAGES, Permission.CONNECT]) {
        if (random() < 0.3) result |= bit;
      }
      return result;
    };
    const targets = ['g', 'r1', 'r2', 'r3', 'ana', 'bea'];
    const layer = (): Map<string, Overwrite> =>
      new Map(
        targets.flatMap((target) =>
          random() < 0.5 ? [[target, { allow: bits(), deny: bits() }] as const] : [],
        ),
      );

    for (let round = 0; round < 500; round++) {
      const roles = [
        makeRole('g', random() < 0.7 ? VIEW : 0n, { isEveryone: true, position: 0 }),
        makeRole('r1', bits(), { position: 1 }),
        makeRole('r2', bits() | (random() < 0.1 ? Permission.ADMINISTRATOR : 0n), { position: 2 }),
        makeRole('r3', bits(), { position: 3 }),
      ];
      const categoryLayer = layer();
      const channelLayer = layer();
      const server = makeServer(
        [
          {
            ...makeChannel('cat', { type: 'category' }),
            viewOverwrites: toViewOverwrites(categoryLayer),
          },
          {
            ...makeChannel('c', { parentId: 'cat' }),
            viewOverwrites: toViewOverwrites(channelLayer),
          },
        ],
        roles,
      );
      const sees = whoSeesChannel(server, 'c');

      for (const userId of ['ana', 'bea', 'dueña']) {
        const theirs = roles.slice(1).filter(() => random() < 0.5);
        const expected = computePermissions({
          member: {
            userId,
            roles: theirs.map((r) => ({
              id: r.id,
              permissions: BigInt(r.permissions),
              position: r.position,
            })),
          },
          guild: {
            type: 'server',
            ownerId: 'dueña',
            everyoneRole: {
              id: 'g',
              permissions: BigInt(roles[0]?.permissions ?? '0'),
              position: 0,
            },
          },
          channel: { overwrites: channelLayer, parentOverwrites: categoryLayer },
        });

        expect(
          sees(
            userId,
            theirs.map((r) => r.id),
          ),
        ).toBe(has(expected, VIEW));
      }
    }
  });
});

describe('toViewOverwrites', () => {
  it('keeps whoever touches VIEW_CHANNEL, in their direction', () => {
    expect(
      toViewOverwrites(
        new Map([
          ['g', { allow: 0n, deny: VIEW | Permission.SEND_MESSAGES }],
          ['staff', { allow: VIEW, deny: 0n }],
          ['vip', { allow: Permission.SEND_MESSAGES, deny: 0n }],
          ['raro', { allow: VIEW, deny: VIEW }],
        ]),
      ),
    ).toEqual({ allow: ['staff', 'raro'], deny: ['g', 'raro'] });
  });

  it('without view overwrites, nothing', () => {
    expect(toViewOverwrites(undefined)).toBeUndefined();
    expect(
      toViewOverwrites(new Map([['vip', { allow: ALL_PERMISSIONS & ~VIEW, deny: 0n }]])),
    ).toBeUndefined();
  });
});
