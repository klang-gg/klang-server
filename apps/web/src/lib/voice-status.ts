/**
 * A voice channel's status on the web (docs/05, voice channel status): who can set it
 * from here and the request. What's shown changes when `VOICE_CHANNEL_STATUS_UPDATE` arrives,
 * the same for whoever sets it and for the others.
 */
import { voiceStatusDenial, type VoiceStatus, type ServerChannel } from '@klang/shared';
import { useMutation } from '@tanstack/react-query';

import { api } from './api.js';
import { useGatewayStore } from './gateway-store.js';

/** Where I am with respect to that channel: just enough to decide, as text (fine selector). */
type MyPlace = 'outside' | 'inside' | 'muted';

/**
 * What's needed from voice to decide whether someone can touch a channel's status: whether
 * they're inside (and whether a moderator has muted them) and how many people there are. For
 * `voiceStatusDenial` and `channelMenuEntries`.
 */
export interface ChannelVoice {
  readonly inside: { readonly mute: boolean } | null;
  readonly occupants: number;
}

/** A channel's voice as seen by me, subscribed only to what changes it. */
export function useChannelVoice(guildId: string, channelId: string): ChannelVoice {
  const place = useGatewayStore((state): MyPlace => {
    const me = state.user?.id;
    const mine = me === undefined ? undefined : state.voiceStates[guildId]?.[me];
    if (mine?.channelId !== channelId) return 'outside';
    return mine.mute ? 'muted' : 'inside';
  });
  const occupied = useGatewayStore(
    (state) =>
      Object.values(state.voiceStates[guildId] ?? {}).filter((e) => e.channelId === channelId)
        .length,
  );
  return {
    inside: place === 'outside' ? null : { mute: place === 'muted' },
    occupants: occupied,
  };
}

/**
 * Whether I can open that channel's status field: set it (with someone inside) or, if it
 * already has one, change or remove it. The same rule as the API, which decides again.
 */
export function canEditVoiceStatus(
  channel: Pick<ServerChannel, 'type' | 'permissions' | 'voiceStatus'>,
  voice: ChannelVoice,
): boolean {
  if (channel.type !== 'voice') return false;
  return (
    voiceStatusDenial({
      permissions: BigInt(channel.permissions),
      voiceState: voice.inside,
      occupants: voice.occupants,
      clear: channel.voiceStatus !== undefined,
    }) === null
  );
}

/** `PUT /channels/:id/voice-status`. `null` or empty removes it. */
export function useSetVoiceStatus(channelId: string) {
  return useMutation({
    mutationFn: (status: string | null) =>
      api.put<VoiceStatus>(`/api/v1/channels/${channelId}/voice-status`, { status }),
  });
}
