/**
 * Events are processed **one at a time**.
 *
 * Filtering by permissions requires querying, and querying requires waiting. If each
 * message were handled on its own, two arriving back to back could overtake each other and
 * go out with the `s` out of order, which is exactly what RESUME uses to know where the
 * client was. With a queue, the order is the arrival order, period.
 *
 * The wait is almost always zero: permissions come from the in-memory cache. That's why
 * nothing a client can ask for goes in here (0.0.22): a query on a client's request waits for
 * Postgres, and one connection asking for it in a loop held up the whole instance. Only
 * events and the views rebuilt after an invalidation, which the API publishes.
 */
export interface SerialQueue {
  /** Runs `task` after everything queued before it. If it fails, `onError` and the queue goes on. */
  readonly run: (task: () => Promise<void>, onError: (error: unknown) => void) => void;
}

export function createSerialQueue(): SerialQueue {
  let queue: Promise<void> = Promise.resolve();
  return {
    run(task, onError) {
      queue = queue.then(task).catch(onError);
    },
  };
}
