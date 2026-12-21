/**
 * Slowmode on the client (docs/02, slowmode): until when this person waits in each
 * channel before being able to send another message.
 *
 * The server decides; this is so as not to let you send something that will be rejected and
 * to show the countdown. It is set when sending (with the channel's slowmode duration) and,
 * if the server says not yet (`6009`), with what it says is left, which wins. Per channel
 * and in memory: on reload it's lost, and the worst that can happen is a `6009` that sets
 * it again.
 */
import { ErrorCode } from '@klang/shared';
import { create } from 'zustand';

import { ApiRequestError } from './api.js';

interface SlowmodeWaits {
  /** Per channel, until when (ms). */
  readonly until: Readonly<Record<string, number>>;
  readonly setUntil: (channelId: string, until: number) => void;
  readonly clear: (channelId: string) => void;
}

export const useSlowmodeWaits = create<SlowmodeWaits>((set, get) => ({
  until: {},
  setUntil: (channelId, until) => {
    set((state) => ({ until: { ...state.until, [channelId]: until } }));
    // When it ends it removes itself: that's what lets you send again and turns off the
    // countdown, without anyone having to watch the clock. If another one was set meanwhile,
    // that one wins.
    setTimeout(
      () => {
        if (get().until[channelId] === until) get().clear(channelId);
      },
      Math.max(0, until - Date.now()),
    );
  },
  clear: (channelId) => {
    set(({ until: { [channelId]: _removed, ...rest } }) => ({ until: rest }));
  },
}));

/** Until when someone waits in a channel (ms), or 0. With a fine selector: only that channel. */
export function useChannelSlowmodeWait(channelId: string): number {
  return useSlowmodeWaits((state) => state.until[channelId] ?? 0);
}

/** The seconds the server says are left, if the error is a slowmode one. */
export function slowmodeWaitFromError(error: unknown): number | null {
  if (!(error instanceof ApiRequestError) || error.code !== ErrorCode.SLOWMODE_ACTIVE) return null;
  const { details } = error;
  if (typeof details !== 'object' || details === null) return null;
  const seconds = (details as { retryAfterSeconds?: unknown }).retryAfterSeconds;
  return typeof seconds === 'number' && seconds > 0 ? seconds : null;
}

/** When sending in a channel with slowmode: from now, wait for its duration. */
export function startSlowmodeWait(channelId: string, seconds: number, now = Date.now()): void {
  if (seconds <= 0) return;
  useSlowmodeWaits.getState().setUntil(channelId, now + seconds * 1000);
}

/**
 * If sending fails: with a `6009`, what the server says; with another error, the turn is
 * given back (the server has already given it back) and there's no wait.
 */
export function onSendFailed(channelId: string, error: unknown, now = Date.now()): void {
  const seconds = slowmodeWaitFromError(error);
  if (seconds === null) useSlowmodeWaits.getState().clear(channelId);
  else useSlowmodeWaits.getState().setUntil(channelId, now + seconds * 1000);
}

/**
 * What's left of a wait, as a clock reads it: "0:08", "4:59", "1:05:00". From a day on,
 * in days rounding up (`null`: let `duration` say it). Pure.
 */
export function countdownClock(seconds: number): string | null {
  const total = Math.max(0, Math.ceil(seconds));
  if (total >= 86_400) return null;
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = String(total % 60).padStart(2, '0');
  return hours > 0
    ? `${String(hours)}:${String(minutes).padStart(2, '0')}:${rest}`
    : `${String(minutes)}:${rest}`;
}
