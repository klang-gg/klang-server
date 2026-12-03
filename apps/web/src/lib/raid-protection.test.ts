import {
  ALL_PERMISSIONS,
  DEFAULT_EVERYONE_PERMISSIONS,
  type PublicUser,
  type Server,
} from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { pendingServerVerification } from './raid-protection.js';

/**
 * What the composer says about the verification level (docs/04): the same rules as the
 * API, with what the server view and your user bring.
 */
const NOW = Date.parse('2026-10-24T12:00:00.000Z');

const me = {
  id: '2',
  isAnonymous: true,
  emailVerified: false,
  createdAt: new Date(NOW - 60_000).toISOString(),
} as PublicUser;

function server(extra: Partial<Server> = {}): Server {
  return {
    id: '1',
    ownerId: '9',
    verificationLevel: 'member_age',
    permissions: DEFAULT_EVERYONE_PERMISSIONS.toString(),
    me: { roleIds: [], nickname: null, joinedAt: new Date(NOW - 30_000).toISOString() },
    ...extra,
  } as Server;
}

describe('pendingServerVerification', () => {
  it('a guest is asked to sign up, and someone who meets everything, nothing', () => {
    expect(pendingServerVerification(server(), me, NOW)).toEqual({
      requirement: 'registered',
      until: null,
    });
    const veteran = {
      ...me,
      isAnonymous: false,
      emailVerified: true,
      createdAt: new Date(NOW - 86_400_000).toISOString(),
    };
    expect(pendingServerVerification(server(), veteran, NOW)).toEqual({
      requirement: 'member_age',
      until: NOW - 30_000 + 600_000,
    });
    expect(pendingServerVerification(server(), veteran, NOW + 600_000)).toBeNull();
  });

  it('without a level, the owner, with a role or with ADMINISTRATOR, nothing', () => {
    expect(pendingServerVerification(server({ verificationLevel: 'none' }), me, NOW)).toBeNull();
    expect(pendingServerVerification(server({ ownerId: '2' }), me, NOW)).toBeNull();
    expect(
      pendingServerVerification(
        server({
          me: { roleIds: ['5'], nickname: null, joinedAt: new Date(NOW).toISOString() },
        }),
        me,
        NOW,
      ),
    ).toBeNull();
    expect(
      pendingServerVerification(server({ permissions: ALL_PERMISSIONS.toString() }), me, NOW),
    ).toBeNull();
  });

  it('without a user or without a server yet, nothing is said', () => {
    expect(pendingServerVerification(undefined, me, NOW)).toBeNull();
    expect(pendingServerVerification(server(), null, NOW)).toBeNull();
  });
});
