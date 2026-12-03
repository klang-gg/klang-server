/**
 * Message timestamps (`<t:1735689600:R>`, docs/00, basic markdown) in this client: the
 * date in the reader's language and zone, also where a message reads as one line of text,
 * and the clock that keeps the relative ones (`R`) alive.
 */
import {
  replaceTimestamps,
  stripMarkdown,
  type Timestamp,
  type TimestampStyle,
} from '@klang/shared';
import { useSyncExternalStore } from 'react';

import { formatter, type Formatter } from '../i18n/format.js';

/** How a timestamp reads in a line of text: its date, as in the message, seen from now. */
export function timestampAsText(timestamp: Timestamp, f: Formatter = formatter()): string {
  return f.timestamp(timestamp.unix * 1000, timestamp.style, Date.now());
}

/**
 * A message's text in one line, without marks (`stripMarkdown`) and with its timestamps
 * written: a reply's quote, search, the pinned and saved lists, the system notifications.
 */
export function plainMessageText(text: string, f: Formatter = formatter()): string {
  return stripMarkdown(text, {
    timestamp: (timestamp) => timestampAsText(timestamp, f),
  });
}

/**
 * Text that's already plain (the bell's excerpt, which the API writes) with its timestamps
 * written instead of the markup.
 */
export function withReadableTimestamps(text: string, f: Formatter = formatter()): string {
  return replaceTimestamps(text, (timestamp) => timestampAsText(timestamp, f));
}

// --- The clock of the relative ones ---

/**
 * One clock for all the relative timestamps on screen, ticking every second while there's
 * at least one (in a virtualized list, the visible ones) and stopped when there's none.
 * Each timestamp subscribes with its own text as the snapshot (`useRelativeTimestamp`): on
 * each tick React only repaints the ones whose text changed, and nothing else in the list.
 */
const TICK_MS = 1000;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;
let now = Date.now();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (timer === null) {
    now = Date.now();
    timer = setInterval(() => {
      now = Date.now();
      for (const notify of listeners) notify();
    }, TICK_MS);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
}

/**
 * The time of the clock. Stopped (nothing relative on screen), it's refreshed on reading, so
 * the first paint isn't stale; it moves only when a second has passed, so two reads in the
 * same render agree.
 */
function clockNow(): number {
  if (timer === null && Date.now() - now >= TICK_MS) now = Date.now();
  return now;
}

/** A timestamp's text, alive if it's relative: "in 5 seconds", "1 minute ago". */
export function useTimestampText(f: Formatter, ms: number, style: TimestampStyle): string {
  const relative = style === 'R';
  return useSyncExternalStore(relative ? subscribe : subscribeNever, () =>
    f.timestamp(ms, style, relative ? clockNow() : 0),
  );
}

function subscribeNever(): () => void {
  return () => undefined;
}
