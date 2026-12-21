import type { PublicUser, VoiceState } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { callTiles } from './call-tiles.js';

const ME = '400000000000000001';
const ANA = '400000000000000002';
const LUIS = '400000000000000003';
const MARTA = '400000000000000004';

const user = (id: string): PublicUser =>
  ({ id, username: `p${id}`, displayName: `P${id}` }) as PublicUser;

const state = (userId: string, patch: Partial<VoiceState> = {}): VoiceState => ({
  guildId: '1',
  channelId: '2',
  userId,
  sessionId: `s${userId}`,
  selfMute: false,
  selfDeaf: false,
  selfVideo: false,
  selfStream: false,
  mute: false,
  deaf: false,
  user: user(userId),
  channelSince: new Date(0).toISOString(),
  ...patch,
});

const keys = (tiles: ReturnType<typeof callTiles>) => tiles.map((tile) => tile.key);

describe('the tiles of a call', () => {
  it('I go first, whatever position I joined in; the rest keep their order', () => {
    const tiles = callTiles({
      inCall: [state(ANA), state(LUIS), state(ME)],
      ringing: [],
      myId: ME,
    });
    expect(keys(tiles)).toEqual([`camera:${ME}`, `camera:${ANA}`, `camera:${LUIS}`]);
    expect(tiles.map((tile) => tile.isMe)).toEqual([true, false, false]);
  });

  it("muting, deafening or the camera don't move anyone", () => {
    const before = callTiles({ inCall: [state(ANA), state(ME)], ringing: [], myId: ME });
    const after = callTiles({
      inCall: [state(ANA, { selfDeaf: true, selfMute: true }), state(ME, { selfVideo: true })],
      ringing: [],
      myId: ME,
    });
    expect(keys(after)).toEqual(keys(before));
    expect(after[1]?.voiceState?.selfDeaf).toBe(true);
  });

  it('each screen goes right after its camera, mine too', () => {
    const tiles = callTiles({
      inCall: [state(ANA, { selfStream: true }), state(ME, { selfStream: true }), state(LUIS)],
      ringing: [],
      myId: ME,
    });
    expect(keys(tiles)).toEqual([
      `camera:${ME}`,
      `screen:${ME}`,
      `camera:${ANA}`,
      `screen:${ANA}`,
      `camera:${LUIS}`,
    ]);
    expect(tiles[1]).toMatchObject({ content: 'screen', isMe: true });
  });

  it('whoever it is ringing for goes last, without a voice state', () => {
    const tiles = callTiles({ inCall: [state(ME)], ringing: [user(MARTA)], myId: ME });
    expect(keys(tiles)).toEqual([`camera:${ME}`, `camera:${MARTA}`]);
    expect(tiles[1]).toMatchObject({ ringing: true, isMe: false });
    expect(tiles[1]?.voiceState).toBeUndefined();
  });

  it('while it rings for me, my ringing tile goes first, as mine', () => {
    const tiles = callTiles({
      inCall: [state(LUIS), state(ANA)],
      ringing: [user(MARTA), user(ME)],
      myId: ME,
    });
    expect(keys(tiles)).toEqual([
      `camera:${ME}`,
      `camera:${LUIS}`,
      `camera:${ANA}`,
      `camera:${MARTA}`,
    ]);
    expect(tiles[0]).toMatchObject({ ringing: true, isMe: true });
  });

  it('when I am not in, the order is the joining one', () => {
    const tiles = callTiles({ inCall: [state(LUIS), state(ANA)], ringing: [], myId: ME });
    expect(keys(tiles)).toEqual([`camera:${LUIS}`, `camera:${ANA}`]);
  });
});
