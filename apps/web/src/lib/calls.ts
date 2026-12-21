/**
 * Calls in DMs and groups, on the client (docs/05).
 *
 * Calling is joining the voice of the conversation's channel: the API starts the call and
 * rings the others. What arrives through the gateway (`CALL_*`) lives in `gateway-store`;
 * here, the actions and the hooks to paint it; what the phone does the same way, in
 * `@klang/client/calls`.
 */
import { useGatewayStore } from '@klang/client/gateway-store';
import type { VoiceState } from '@klang/shared';
import { useMemo } from 'react';

import { toggleCamera, joinVoice, useVoice } from './voice.js';

// Declining, ringing again and who it's ringing for are shared with the phone (docs/19, M1-Q).
export {
  canRingAgain,
  declineCall,
  ringAgain,
  useRinging,
  useConversationCall as useCall,
} from '@klang/client/calls';

/** Calls (or joins the ongoing call), with the camera on if asked. */
export async function startCall(
  guildId: string,
  channelId: string,
  withVideo: boolean,
): Promise<void> {
  // DMs and groups have no server plan: they go with the free quality.
  await joinVoice(guildId, channelId, 0);
  if (
    withVideo &&
    useVoice.getState().connection === 'connected' &&
    !useVoice.getState().cameraOn
  ) {
    await toggleCamera();
  }
}

const NOBODY: readonly VoiceState[] = [];

/** Who is in a channel's call (their voice states). */
export function useCallParticipants(guildId: string, channelId: string): readonly VoiceState[] {
  const ofServer = useGatewayStore((state) => state.voiceStates[guildId]);
  return useMemo(
    () =>
      ofServer
        ? Object.values(ofServer).filter((voiceState) => voiceState.channelId === channelId)
        : NOBODY,
    [ofServer, channelId],
  );
}
