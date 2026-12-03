/**
 * Calls in DMs and groups, on the client (docs/05).
 *
 * Calling is joining the voice of the conversation's channel: the API starts the call and
 * rings the others. What arrives through the gateway (`CALL_*`) lives in `gateway-store`;
 * here, the actions and the hooks to paint it.
 */
import { ringingUserIds, type Call, type VoiceState } from '@klang/shared';
import { useEffect, useMemo, useState } from 'react';

import { api } from './api.js';
import { useGatewayStore } from './gateway-store.js';
import { toggleCamera, joinVoice, useVoice } from './voice.js';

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

/** Decline: stops ringing here and in all my sessions. */
export function declineCall(channelId: string): void {
  void api.delete(`/api/v1/channels/${channelId}/call/ring`).catch(() => undefined);
}

/** Ring again whoever hasn't joined. */
export function ringAgain(channelId: string): void {
  void api.post(`/api/v1/channels/${channelId}/call/ring`, {}).catch(() => undefined);
}

export function useCall(channelId: string | null): Call | undefined {
  return useGatewayStore((state) => (channelId === null ? undefined : state.calls[channelId]));
}

/**
 * Who a call is ringing for right now. It repaints by itself when someone's ringing expires
 * (after 45 s), without anything having to arrive from the server.
 */
export function useRinging(call: Call | undefined): string[] {
  const [now, setNow] = useState(() => Date.now());
  const next = useMemo(() => {
    if (!call) return null;
    const upcoming = call.ringing.map((r) => Date.parse(r.until)).filter((t) => t > now);
    return upcoming.length === 0 ? null : Math.min(...upcoming);
  }, [call, now]);

  useEffect(() => {
    if (next === null) return;
    const wait = setTimeout(
      () => {
        setNow(Date.now());
      },
      Math.max(0, next - Date.now()) + 50,
    );
    return () => {
      clearTimeout(wait);
    };
  }, [next]);

  return useMemo(() => (call ? ringingUserIds(call, now) : []), [call, now]);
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
