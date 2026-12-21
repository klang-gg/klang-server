/**
 * Calls in DMs and groups, on the client (docs/05): what the web and the phone share (docs/19,
 * M1-Q).
 *
 * Calling is joining the voice of the conversation's channel: the API starts the call and rings
 * the others. What arrives through the gateway (`CALL_*`) lives in `gateway-store`; here, the
 * calls to the API, the rules of the ringing (who it rings for, until when, which tone, which
 * call is ringing for me) and the hooks that repaint when a ringing expires. Joining is each
 * app's (its own voice).
 */
import { ringingUserIds, type Call } from '@klang/shared';
import { useEffect, useMemo, useState } from 'react';

import { api } from './api.js';
import { useGatewayStore } from './gateway-store.js';

/** Decline: stops ringing here and in all my sessions. */
export function declineCall(channelId: string): void {
  void api.delete(`/api/v1/channels/${channelId}/call/ring`).catch(() => undefined);
}

/** Ring again whoever hasn't joined. */
export function ringAgain(channelId: string): void {
  void api.post(`/api/v1/channels/${channelId}/call/ring`, {}).catch(() => undefined);
}

/** The ongoing call of a conversation, if any. */
export function useConversationCall(channelId: string | null): Call | undefined {
  return useGatewayStore((state) => (channelId === null ? undefined : state.calls[channelId]));
}

/**
 * When the next ringing of this call expires (after `now`), or null if none is left: past that
 * moment who it rings for has to be asked again, without anything arriving from the server.
 */
export function nextRingExpiry(
  call: Pick<Call, 'ringing'> | undefined,
  now: number,
): number | null {
  if (!call) return null;
  const upcoming = call.ringing.map((r) => Date.parse(r.until)).filter((t) => t > now);
  return upcoming.length === 0 ? null : Math.min(...upcoming);
}

/**
 * A clock that ticks only at `until` (and then gives the new time): what makes a ringing
 * disappear by itself when it expires.
 */
export function useClockUntil(until: (now: number) => number | null): number {
  const [now, setNow] = useState(() => Date.now());
  const next = until(now);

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

  return now;
}

/**
 * Who a call is ringing for right now. It repaints by itself when someone's ringing expires
 * (after 45 s), without anything having to arrive from the server.
 */
export function useRinging(call: Call | undefined): string[] {
  const now = useClockUntil((at) => nextRingExpiry(call, at));
  return useMemo(() => (call ? ringingUserIds(call, now) : []), [call, now]);
}

/**
 * Whether "Call again" makes sense in a private call I'm in: someone of the conversation isn't
 * in, and it's no longer ringing for anyone (it expired, or they declined).
 */
export function canRingAgain(options: {
  /** The conversation's people, me included or not. */
  readonly people: readonly string[];
  readonly me: string | null | undefined;
  readonly inCall: ReadonlySet<string>;
  /** Who it's ringing for now (`useRinging`). */
  readonly ringing: readonly string[];
}): boolean {
  const { people, me, inCall, ringing } = options;
  const missing = people.filter((id) => id !== me && !inCall.has(id));
  const stillRinging = people.filter((id) => ringing.includes(id) && !inCall.has(id));
  return missing.length > 0 && stillRinging.length === 0;
}

/**
 * The call ringing for me right now that I'm not in (the first one, if several), and when its
 * ringing for me expires; null if none. With "Do not disturb" it's still shown (it just doesn't
 * sound: `pickTone`).
 */
export function incomingCall(state: {
  readonly calls: Readonly<Record<string, Call>>;
  readonly me: string | null;
  /** The channel I'm in voice in (connected or connecting), or null. */
  readonly voiceChannelId: string | null;
  readonly now: number;
}): { readonly call: Call; readonly until: number } | null {
  const { calls, me, voiceChannelId, now } = state;
  if (me === null) return null;
  for (const call of Object.values(calls)) {
    if (call.channelId === voiceChannelId) continue;
    const mine = call.ringing.find((r) => r.userId === me);
    const until = mine === undefined ? Number.NaN : Date.parse(mine.until);
    if (until > now) return { call, until };
  }
  return null;
}

export type CallTone = 'incoming' | 'outgoing';

/** What's needed to decide which call tone sounds. */
export interface CallsState {
  readonly calls: Readonly<Record<string, Call>>;
  /** The voice states of the server (DM or group) where I am, or nothing. */
  readonly serverVoiceStates: Readonly<Record<string, { readonly channelId: string }>> | undefined;
  readonly me: string | null;
  /** The channel I'm in voice in (connected or connecting), or null. */
  readonly voiceChannelId: string | null;
  /** With "Do not disturb", calls are seen but don't sound. */
  readonly doNotDisturb: boolean;
  readonly now: number;
}

/**
 * Which tone sounds (or vibrates, on a phone), and until when the answer is valid (when the first
 * ringing that counts expires): past that moment it has to be asked again, without any event
 * arriving.
 *
 *  - Incoming: a call is ringing for me and I'm not in it. It stops on accepting (I join), on
 *    declining (it stops ringing for me) and after 45 s (it expires).
 *  - Outgoing: I'm alone in a call and it's still ringing for someone. It stops as soon as
 *    someone joins, on hanging up or when it stops ringing for everyone.
 *
 * Incoming wins: if I'm called while waiting for an answer, that's what matters.
 */
export function pickTone(state: CallsState): {
  readonly tone: CallTone | null;
  readonly until: number | null;
} {
  const { calls, me, voiceChannelId: inVoiceIn, now } = state;
  if (me === null) return { tone: null, until: null };

  // The ringings that count and are still alive: the first to expire is when to look again.
  const alive: number[] = [];
  for (const call of Object.values(calls)) {
    if (call.channelId === inVoiceIn) continue;
    const mine = call.ringing.find((r) => r.userId === me);
    if (mine && Date.parse(mine.until) > now) alive.push(Date.parse(mine.until));
  }
  const incoming = alive.length > 0;

  const myCall = inVoiceIn === null ? undefined : calls[inVoiceIn];
  const inside = Object.values(state.serverVoiceStates ?? {}).filter(
    (voice) => voice.channelId === myCall?.channelId,
  ).length;
  const waiting =
    myCall !== undefined && inside <= 1 && ringingUserIds(myCall, now).some((id) => id !== me);
  if (myCall) {
    for (const r of myCall.ringing) {
      if (r.userId !== me && Date.parse(r.until) > now) alive.push(Date.parse(r.until));
    }
  }

  const until = alive.length === 0 ? null : Math.min(...alive);
  if (incoming && !state.doNotDisturb) return { tone: 'incoming', until };
  if (waiting) return { tone: 'outgoing', until };
  return { tone: null, until };
}
