/**
 * The tiles of a DM or group call (docs/05, call panel), and their order.
 *
 * You always go first, on the left, whatever the others do; then whoever is in, in the order
 * they joined (the order of the store's voice states, which a change of state doesn't move:
 * `onVoiceState`); then whoever it's ringing for. Each screen goes right after the camera of
 * whoever shares it. Muting yourself, turning on the camera or sharing doesn't move anyone.
 */
import type { PublicUser, VoiceState } from '@klang/shared';

/** What's in each tile: someone's camera (or avatar), or their screen. */
export type TileContent = 'camera' | 'screen';

export interface CallTile {
  /** `camera:<id>` or `screen:<id>`: what gets enlarged. */
  readonly key: string;
  readonly user: PublicUser;
  readonly content: TileContent;
  readonly isMe: boolean;
  /** Their voice state, if they're in (muted, deafened…); not while it's ringing for them. */
  readonly voiceState?: VoiceState;
  /** It's ringing for them and they haven't joined yet. */
  readonly ringing?: boolean;
}

export function callTiles({
  inCall,
  ringing,
  myId,
}: {
  /** Who is in the call, in the order they joined. */
  readonly inCall: readonly VoiceState[];
  /** Who it's ringing for and isn't in yet. */
  readonly ringing: readonly PublicUser[];
  readonly myId: string | undefined;
}): CallTile[] {
  const mine = inCall.filter((voiceState) => voiceState.userId === myId);
  const others = inCall.filter((voiceState) => voiceState.userId !== myId);
  const ringingTile = (user: PublicUser): CallTile => ({
    key: `camera:${user.id}`,
    user,
    content: 'camera',
    isMe: user.id === myId,
    ringing: true,
  });
  return [
    // While it rings for me and I haven't joined, my tile is a ringing one: also first.
    ...ringing.filter((user) => user.id === myId).map(ringingTile),
    ...[...mine, ...others].flatMap((voiceState): CallTile[] => {
      const isMe = voiceState.userId === myId;
      const camera: CallTile = {
        key: `camera:${voiceState.userId}`,
        user: voiceState.user,
        content: 'camera',
        isMe,
        voiceState,
      };
      if (!voiceState.selfStream) return [camera];
      return [
        camera,
        {
          key: `screen:${voiceState.userId}`,
          user: voiceState.user,
          content: 'screen',
          isMe,
          voiceState,
        },
      ];
    }),
    ...ringing.filter((user) => user.id !== myId).map(ringingTile),
  ];
}
