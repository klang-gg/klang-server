/**
 * Custom statuses in the client (Klang 0.0.28, P1; docs/03, more profile). Someone else's lives in
 * their presence paths (U5, who sees your status), yours apart (`ownCustomStatus`): your own
 * presence isn't a path.
 *
 * They hide at their `expiresAt` even if the gateway's notice arrives late or never (a dropped
 * connection): the store keeps a clock (`customStatusNow`) that moves only when the soonest one
 * expires, with **one** timer for all of them, and `useCustomStatus` hides what's over by it. No
 * timer per row, and nothing repaints but the rows whose status ends.
 */
import type { CustomStatus } from '@klang/shared';

/** When the soonest of these expires after `after` (ms), or null if none does. */
export function nextExpiryAfter(
  statuses: Iterable<CustomStatus | null>,
  after: number,
): number | null {
  let soonest: number | null = null;
  for (const status of statuses) {
    if (status?.expiresAt == null) continue;
    const at = Date.parse(status.expiresAt);
    if (Number.isFinite(at) && at > after && (soonest === null || at < soonest)) soonest = at;
  }
  return soonest;
}

/** The longest a `setTimeout` waits; "today" is never that far, but just in case. */
const MAX_WAIT_MS = 2 ** 31 - 1;

/**
 * Keeps one timer for a moment in time: calling it again with another moment moves it, with null
 * clears it. When it fires, `due` runs (and the store calls this again with the next one).
 */
export function createExpiryScheduler(due: () => void): (at: number | null) => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let scheduledFor: number | null = null;
  return (at) => {
    if (at === scheduledFor) return;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    scheduledFor = at;
    if (at === null) return;
    timer = setTimeout(
      () => {
        timer = null;
        scheduledFor = null;
        due();
      },
      Math.min(Math.max(0, at - Date.now()) + 50, MAX_WAIT_MS),
    );
  };
}
