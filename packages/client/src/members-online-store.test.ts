import type { GuildMembersChunkPayload } from '@klang/protocol';
import type { PresenceStatus, PublicUser } from '@klang/shared';
import { beforeEach, describe, expect, it } from 'vitest';

import { isMembersPage, useGatewayStore } from './gateway-store.js';

/**
 * Who is online first (Klang 0.0.32, docs/03, `REQUEST_MEMBERS`): the answers to `online` and
 * `userIds` are merged with what's loaded, members and presence, like a page; but only a page
 * moves the cursor the list keeps asking from.
 */
const ME = '1';
const SERVER = '100';

const state = () => useGatewayStore.getState();

function chunk(
  members: { id: string; status: PresenceStatus }[],
  extra: Partial<GuildMembersChunkPayload> = {},
): GuildMembersChunkPayload {
  return {
    guildId: SERVER,
    members: members.map((member) => ({
      guildId: SERVER,
      user: { id: member.id, status: member.status } as unknown as PublicUser,
      roleIds: [],
      nickname: null,
      joinedAt: '2026-12-01T00:00:00.000Z',
      communicationDisabledUntil: null,
    })),
    nextCursor: null,
    query: null,
    nonce: null,
    activities: [],
    ...extra,
  };
}

beforeEach(() => {
  state().reset();
  useGatewayStore.setState({ user: { id: ME, status: 'online' } as unknown as PublicUser });
});

describe('who is online and some people by id', () => {
  it('the answer to online brings members and their presence, and leaves the cursor alone', () => {
    state().onMembersChunk(
      chunk(
        [
          { id: '7', status: 'online' },
          { id: '9', status: 'idle' },
        ],
        { online: true, nonce: 'o1' },
      ),
    );
    expect(Object.keys(state().members[SERVER] ?? {}).sort()).toEqual(['7', '9']);
    expect(state().presences['7']).toBe('online');
    expect(state().presences['9']).toBe('idle');
    // Never requested by pages: still `undefined`, so the list asks for its first page.
    expect(SERVER in state().membersCursor).toBe(false);
  });

  it('a first page after the online answer still sets the cursor, and keeps both', () => {
    state().onMembersChunk(chunk([{ id: '900', status: 'online' }], { online: true }));
    state().onMembersChunk(
      chunk(
        [
          { id: '2', status: 'offline' },
          { id: '3', status: 'online' },
        ],
        { nextCursor: '3' },
      ),
    );
    expect(state().membersCursor[SERVER]).toBe('3');
    expect(Object.keys(state().members[SERVER] ?? {}).sort()).toEqual(['2', '3', '900']);
  });

  it('the answer by id merges too, and neither it nor online moves a cursor already there', () => {
    state().onMembersChunk(chunk([{ id: '2', status: 'online' }], { nextCursor: '2' }));
    state().onMembersChunk(
      chunk([{ id: '50', status: 'dnd' }], { userIds: ['50', '51'], nextCursor: null }),
    );
    state().onMembersChunk(chunk([{ id: '60', status: 'online' }], { online: true }));
    expect(state().membersCursor[SERVER]).toBe('2');
    expect(state().members[SERVER]?.['50']?.user.id).toBe('50');
    expect(state().presences['50']).toBe('dnd');
    expect(state().presences['60']).toBe('online');
  });

  it('a gateway from before 0.0.32 answers online with a page: it moves the cursor as one', () => {
    // Without the mark it's a page, and the same first page again changes nothing harmful.
    state().onMembersChunk(chunk([{ id: '2', status: 'online' }], { nextCursor: '2' }));
    state().onMembersChunk(
      chunk([{ id: '2', status: 'online' }], { nextCursor: '2', nonce: 'o1' }),
    );
    expect(state().membersCursor[SERVER]).toBe('2');
  });

  it('only a page counts as a page', () => {
    const base = { query: null } as const;
    expect(isMembersPage(base)).toBe(true);
    expect(isMembersPage({ query: 'an' })).toBe(false);
    expect(isMembersPage({ ...base, online: true })).toBe(false);
    expect(isMembersPage({ ...base, userIds: ['2'] })).toBe(false);
  });
});
