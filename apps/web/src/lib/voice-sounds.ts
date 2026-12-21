/**
 * What sounds with each thing that happens in voice, apart from how it sounds (sounds.ts).
 *
 * They're pure rules, without LiveKit or Web Audio, so they can be tested: whoever listens to
 * the events (voice.ts) asks them and plays what they say.
 */
import type { Sound } from './sounds.js';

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

// Which call tone sounds is shared with the phone, which vibrates instead (docs/19, M1-Q).
export { pickTone, type CallsState } from '@klang/client/calls';
