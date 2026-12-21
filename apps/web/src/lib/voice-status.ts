/**
 * A voice channel's status on the web (docs/05, voice channel status): who can set it
 * from here and the request. What's shown changes when `VOICE_CHANNEL_STATUS_UPDATE` arrives,
 * the same for whoever sets it and for the others.
 */
import { useGatewayStore } from '@klang/client/gateway-store';
import type { ChannelVoice } from '@klang/client/menu-entries';
import type { VoiceStatus } from '@klang/shared';
import { useMutation } from '@tanstack/react-query';

import { api } from './api.js';

/** Where I am with respect to that channel: just enough to decide, as text (fine selector). */
type MyPlace = 'outside' | 'inside' | 'muted';

// What's needed from voice to decide, and the rule, are @klang/client's (the menus' entries).
export { canEditVoiceStatus, type ChannelVoice } from '@klang/client/menu-entries';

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

/** `PUT /channels/:id/voice-status`. `null` or empty removes it. */
export function useSetVoiceStatus(channelId: string) {
  return useMutation({
    mutationFn: (status: string | null) =>
      api.put<VoiceStatus>(`/api/v1/channels/${channelId}/voice-status`, { status }),
  });
}
