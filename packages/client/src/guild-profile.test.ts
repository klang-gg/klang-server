import { withGuildProfile, type GuildMember, type PublicUser, type Server } from '@klang/shared';
import { beforeEach, describe, expect, it } from 'vitest';

import { useGatewayStore } from './gateway-store.js';
import { serverAvatarOf, serverProfileOf } from './guild-profile.js';

const SERVER = '100';
const OTHER = '200';
const ME = '1';
const ANA = '2';

const user = (id: string): PublicUser =>
  ({
    id,
    username: `u${id}`,
    displayName: `User ${id}`,
    avatarUrl: `https://cdn/avatars/${id}/1.png`,
    bannerUrl: null,
    bio: 'Global bio',
  }) as unknown as PublicUser;

function member(
  id: string,
  guildId: string,
  profile: Partial<Pick<GuildMember, 'avatarUrl' | 'bannerUrl' | 'bio'>> = {},
): GuildMember {
  return {
    guildId,
    user: user(id),
    roleIds: [],
    nickname: null,
    joinedAt: new Date(0).toISOString(),
    ...profile,
  };
}

const serverWith = (id: string, me: Partial<Server['me']> = {}): Server =>
  ({
    id,
    me: { roleIds: [], nickname: null, joinedAt: new Date(0).toISOString(), ...me },
  }) as unknown as Server;

describe('which avatar, banner and bio show where (P3)', () => {
  beforeEach(() => {
    useGatewayStore.setState({
      user: user(ME),
      servers: [
        serverWith(SERVER, { avatarUrl: 'https://cdn/guild-avatars/100/1/5.png' }),
        serverWith(OTHER),
      ],
      members: {
        [SERVER]: {
          [ANA]: member(ANA, SERVER, {
            avatarUrl: 'https://cdn/guild-avatars/100/2/7.png',
            bio: 'Bio here',
          }),
        },
        [OTHER]: { [ANA]: member(ANA, OTHER) },
      },
    });
  });

  it('in the server where they set one, theirs; in another, the global one', () => {
    const state = useGatewayStore.getState();
    expect(serverAvatarOf(state, SERVER, ANA)).toBe('https://cdn/guild-avatars/100/2/7.png');
    expect(serverAvatarOf(state, OTHER, ANA)).toBeNull();

    const here = withGuildProfile(user(ANA), serverProfileOf(state, SERVER, ANA));
    expect(here.avatarUrl).toBe('https://cdn/guild-avatars/100/2/7.png');
    expect(here.bio).toBe('Bio here');
    // The banner they didn't set here stays the global one.
    expect(here.bannerUrl).toBeNull();

    const there = withGuildProfile(user(ANA), serverProfileOf(state, OTHER, ANA));
    expect(there.avatarUrl).toBe(`https://cdn/avatars/${ANA}/1.png`);
    expect(there.bio).toBe('Global bio');
  });

  it('outside a server, or with their member not loaded yet, the global one', () => {
    const state = useGatewayStore.getState();
    expect(serverProfileOf(state, null, ANA)).toBeNull();
    expect(serverProfileOf(state, undefined, ANA)).toBeNull();
    // Someone whose member hasn't arrived: nothing known, so the global one (no extra request).
    expect(serverProfileOf(state, SERVER, '3')).toBeNull();
    expect(serverAvatarOf(state, SERVER, '3')).toBeNull();
  });

  it('mine comes from the server’s view even before the member list loads me', () => {
    const state = useGatewayStore.getState();
    expect(serverAvatarOf(state, SERVER, ME)).toBe('https://cdn/guild-avatars/100/1/5.png');
    expect(serverAvatarOf(state, OTHER, ME)).toBeNull();
  });

  it('the member arriving fills it in, and a GUILD_MEMBER_UPDATE with null takes it away', () => {
    useGatewayStore
      .getState()
      .onMemberUpsert(
        member('3', SERVER, { avatarUrl: 'https://cdn/guild-avatars/100/3/9.png' }),
        false,
      );
    expect(serverAvatarOf(useGatewayStore.getState(), SERVER, '3')).toBe(
      'https://cdn/guild-avatars/100/3/9.png',
    );
    useGatewayStore.getState().onMemberUpsert(member('3', SERVER, { avatarUrl: null }), false);
    expect(serverAvatarOf(useGatewayStore.getState(), SERVER, '3')).toBeNull();
  });
});

describe('my profile in a server’s view', () => {
  beforeEach(() => {
    useGatewayStore.setState({
      user: user(ME),
      servers: [serverWith(SERVER), serverWith(OTHER, { bio: 'Elsewhere' })],
      members: {},
    });
  });

  it('changes only that server, and the same again repaints nothing', () => {
    useGatewayStore
      .getState()
      .onOwnGuildProfile(SERVER, { avatarUrl: 'https://cdn/a.png', bannerUrl: null, bio: 'Hi' });
    const { servers } = useGatewayStore.getState();
    expect(servers.find((s) => s.id === SERVER)?.me).toMatchObject({
      avatarUrl: 'https://cdn/a.png',
      bio: 'Hi',
    });
    expect(servers.find((s) => s.id === OTHER)?.me.bio).toBe('Elsewhere');

    useGatewayStore
      .getState()
      .onOwnGuildProfile(SERVER, { avatarUrl: 'https://cdn/a.png', bannerUrl: null, bio: 'Hi' });
    expect(useGatewayStore.getState().servers).toBe(servers);
  });

  it('a member without the fields (an API from before 0.0.28) changes nothing', () => {
    useGatewayStore.getState().onOwnGuildProfile(OTHER, {});
    expect(useGatewayStore.getState().servers.find((s) => s.id === OTHER)?.me.bio).toBe(
      'Elsewhere',
    );
    // With null, back to the global one.
    useGatewayStore.getState().onOwnGuildProfile(OTHER, { bio: null });
    expect(useGatewayStore.getState().servers.find((s) => s.id === OTHER)?.me.bio).toBeNull();
  });
});
