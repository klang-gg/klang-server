/**
 * The end of the timeouts of whoever is connected here (docs/04, timeouts).
 *
 * A timeout expires on its own: nobody writes anything to Postgres when it ends, and the
 * API and the caches compare against the clock. But the server view the client has carries
 * the trimmed permissions, and someone has to send it the good one when it ends. Each gateway
 * does it with an in-memory timer per timed-out member **that it has connected**, set when
 * sending them the view (READY or GUILD_CREATE): when it fires, it rebuilds the view.
 *
 * It's not a background job: it doesn't scan the database or survive a restart, and it
 * doesn't need to. If the gateway restarts, the client reconnects and gets a new READY,
 * which sets it again; if the person disconnects, nobody is found when it fires.
 */

/** The longest a `setTimeout` waits (about 24.8 days). If it fires early, it's set again. */
const MAX_MS = 2 ** 31 - 1;
/** A margin so that, when the view is rebuilt, the time has really passed. */
const MARGIN_MS = 250;

export interface TimeoutWatcher {
  /**
   * Sets (or clears) the end of someone's timeout in a server. With a time in the past or
   * `null`, there's nothing to wait for: whatever there was is cleared.
   */
  readonly watch: (
    guildId: string,
    userId: string,
    until: Date | null | undefined,
    now?: number,
  ) => void;
  /** What to do when a timeout ends: rebuild that member's view. */
  readonly onEnd: (action: (guildId: string, userId: string) => void) => void;
  /** How many are scheduled. For the tests. */
  readonly count: () => number;
}

interface Pending {
  readonly until: number;
  readonly timer: NodeJS.Timeout;
}

/** One per process: its timers are for the members it has connected. */
export function createTimeoutWatcher(): TimeoutWatcher {
  /** By `guildId:userId`. */
  const pending = new Map<string, Pending>();

  let onEnd: (guildId: string, userId: string) => void = () => undefined;

  function watch(
    guildId: string,
    userId: string,
    until: Date | null | undefined,
    now: number = Date.now(),
  ): void {
    const key = `${guildId}:${userId}`;
    const current = pending.get(key);
    const ms = until?.getTime() ?? null;

    if (ms === null || ms <= now) {
      if (current) {
        clearTimeout(current.timer);
        pending.delete(key);
      }
      return;
    }
    if (current?.until === ms) return;
    if (current) clearTimeout(current.timer);

    const timer = setTimeout(
      () => {
        pending.delete(key);
        onEnd(guildId, userId);
      },
      Math.min(ms - now + MARGIN_MS, MAX_MS),
    );
    timer.unref();
    pending.set(key, { until: ms, timer });
  }

  return {
    watch,
    onEnd: (action) => {
      onEnd = action;
    },
    count: () => pending.size,
  };
}
