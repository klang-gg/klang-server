/**
 * A call's row in a DM or a group (docs/05): the `call_started` message told as the call went —
 * ongoing (with "Join" if you're not in it), missed, or with how long it lasted. Pure: each app
 * paints it and says it with its texts (`voice:row.*` and `voice:duration.*`).
 */
import { callSummary, type Message } from '@klang/shared';

/** Which sentence tells it (and, ended, how long it lasted). */
export type CallRowSentence =
  | { readonly kind: 'ongoing' }
  | { readonly kind: 'noAnswer' }
  | { readonly kind: 'missed' }
  | { readonly kind: 'ended'; readonly durationMs: number };

export interface CallRow {
  readonly sentence: CallRowSentence;
  /** Nobody answered: the red phone. */
  readonly missed: boolean;
  /** Going on and you're not in it: "Join" next to it. */
  readonly canJoin: boolean;
}

export function callRow(
  message: Pick<Message, 'call' | 'author' | 'createdAt'>,
  options: {
    /** You started it: a missed call of yours is "nobody answered", not "missed call from". */
    readonly isMine: boolean;
    /** You're in this call (or joining it). */
    readonly amInside: boolean;
  },
): CallRow {
  const summary = callSummary(
    message.call ?? { endedAt: null, participantIds: [] },
    message.author?.id ?? null,
    message.createdAt,
  );
  const missed = summary.kind === 'missed';
  return {
    sentence: missed ? { kind: options.isMine ? 'noAnswer' : 'missed' } : summary,
    missed,
    canJoin: summary.kind === 'ongoing' && !options.amInside,
  };
}

/**
 * How long it lasted, in the pieces the sentence says, rounded to the minute: `null` for under
 * half a minute ("a few seconds"), otherwise hours and minutes ("12 minutes", "1 hour and 5
 * minutes", "2 hours").
 */
export function callDuration(
  ms: number,
): { readonly hours: number; readonly minutes: number } | null {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return null;
  return { hours: Math.floor(minutes / 60), minutes: minutes % 60 };
}
