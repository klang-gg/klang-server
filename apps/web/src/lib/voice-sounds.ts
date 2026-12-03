/**
 * What sounds with each thing that happens in voice, apart from how it sounds (sounds.ts).
 *
 * They're pure rules, without LiveKit or Web Audio, so they can be tested: whoever listens to
 * the events (voice.ts) asks them and plays what they say.
 */
import { ringingUserIds, type Call, type VoiceState } from '@klang/shared';

import type { Sound, Tone } from './sounds.js';

/**
 * Someone who isn't me joins or leaves my channel. Deafened it isn't heard: whoever deafens
 * has asked not to hear anyone, and that includes finding out who arrives.
 */
export function soundForPeer(change: {
  readonly wasThere: boolean;
  readonly isThere: boolean;
  readonly deafened: boolean;
}): Sound | null {
  if (change.deafened || change.wasThere === change.isThere) return null;
  return change.isThere ? 'join' : 'leave';
}

/**
 * Someone starts or stops sharing their screen in my channel or call, me included.
 *
 *  - Only while connected: what was already being shared when joining arrives while I connect,
 *    and it's nothing new (joining already has its sound).
 *  - Whoever leaves the room while sharing stops sharing, but what's heard is that they leave:
 *    `salir` sounds and not both things.
 *  - The others', not while deafened; mine yes, since it's the confirmation of what I do.
 */
export function soundForScreenShare(change: {
  readonly starts: boolean;
  readonly mine: boolean;
  readonly connected: boolean;
  /** Whether whoever stops sharing is still in the room (if not, they've left). */
  readonly stillInRoom: boolean;
  readonly deafened: boolean;
}): Sound | null {
  if (!change.connected) return null;
  if (!change.mine && change.deafened) return null;
  if (change.starts) return 'share';
  if (!change.mine && !change.stillInRoom) return null;
  return 'stopSharing';
}

/**
 * Pressing or releasing the push-to-talk key. On press it only sounds if you really start
 * being heard: muted, deafened, muted by a moderator or without a microphone, pressing opens
 * nothing and silence is the honest answer. On release it sounds if it sounded on press: they
 * always go in pairs, and never a "stop talking" for something that didn't start.
 */
export function soundForPushToTalk(change: {
  readonly pressed: boolean;
  /** On press: whether the microphone opens (nobody and nothing prevents it). */
  readonly audible: boolean;
  /** On release: whether it sounded when pressed. */
  readonly soundedOnPress: boolean;
}): Sound | null {
  if (change.pressed) return change.audible ? 'talk' : null;
  return change.soundedOnPress ? 'stopTalking' : null;
}

/** What's needed to decide which call tone sounds. */
export interface CallsState {
  readonly calls: Readonly<Record<string, Call>>;
  /** The voice states of the server (DM or group) where I am, or nothing. */
  readonly serverVoiceStates: Readonly<Record<string, VoiceState>> | undefined;
  readonly me: string | null;
  /** The channel I'm in voice in (connected or connecting), or null. */
  readonly voiceChannelId: string | null;
  /** With "Do not disturb", calls are seen but don't sound. */
  readonly doNotDisturb: boolean;
  readonly now: number;
}

/**
 * Which tone sounds, and until when the answer is valid (when the first ringing that counts
 * expires): past that moment it has to be asked again, without any event arriving.
 *
 *  - Incoming: a call is ringing for me and I'm not in it. It stops on accepting (I join), on
 *    declining (it stops ringing for me) and after 45 s (it expires).
 *  - Outgoing: I'm alone in a call and it's still ringing for someone. It stops as soon as
 *    someone joins, on hanging up or when it stops ringing for everyone.
 *
 * Incoming wins: if I'm called while waiting for an answer, that's what matters.
 */
export function pickTone(state: CallsState): {
  readonly tone: Tone | null;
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
