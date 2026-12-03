/**
 * Whether this copy of Klang is modified (docs/02, modified clients; docs/09).
 *
 * Someone hands out a tampered desktop `app.asar` whose preload injects into the page, before
 * our code, a script that fakes Pro. Here some **named signals** are checked (the closed list
 * `MODIFIED_CLIENT_SIGNALS` from @klang/shared) at startup and during the first minutes,
 * because some take a while to show (that crack's pill appears after a second and a half). If
 * any shows: the API records it once per page load and the app shows a notice that can be
 * closed. **Nothing more**: it neither blocks nor changes what can be done, which is always
 * decided by the server.
 *
 * Better to lose a positive than to accuse someone who uses the real app, so only signals
 * that nothing legitimate gives count:
 *
 * - **Page marks** (in the browser and on desktop): `window` and the DOM with the names that
 *   crack leaves. Nothing of ours nor of our dependencies uses them.
 * - **Replaced browser functions** (`Function.prototype.toString` without `[native code]`),
 *   **only in the desktop app** and only for four functions that nothing of ours wraps:
 *   `JSON.parse`, `Response.prototype.json`, `RTCRtpSender.prototype.setParameters` and
 *   `navigator.mediaDevices.getDisplayMedia`. In a browser, any extension can wrap them (and
 *   our e2e tests wrap `getDisplayMedia`); on desktop there are no extensions, and its preload
 *   doesn't touch the page. Checked in October 2026: Sentry wraps `fetch`, the console, the
 *   timers and `addEventListener` (that's why `fetch` isn't here); `webrtc-adapter` (the one in
 *   livekit-client) only changes `getDisplayMedia` and `getParameters` in Firefox and
 *   `getStats` in Chrome; the app wraps none. **If something of ours starts wrapping one of
 *   these, it has to be removed from here.**
 *
 * Discarded: the console messages (the console would have to be wrapped, which Sentry already
 * wraps), `localStorage['klang:screen:quality']` (`1080p60` and `1440p60` are legitimate
 * values with Plus and Pro) and `window.fetch` (Sentry and many extensions wrap it).
 */
import { platform, type ModifiedClientSignal } from '@klang/shared';
import { create } from 'zustand';

import { api } from './api.js';

/** Where the signals are checked: the window and the document, or fake ones in the tests. */
export interface PageEnvironment {
  /** `window` (or `globalThis`). */
  readonly global: Record<string, unknown>;
  readonly document: {
    getElementById(id: string): { readonly tagName: string } | null;
  };
  /** Whether it's the desktop app: only there do the replaced functions count. */
  readonly desktop: boolean;
}

interface Signal {
  readonly name: ModifiedClientSignal;
  /** Only counts in the desktop app (see above). */
  readonly desktopOnly: boolean;
  readonly seen: (environment: PageEnvironment) => boolean;
}

/**
 * The functions' `toString`, taken when the module loads: if they change it later, the
 * browser's keeps being used. (If it already came changed, at most the signal is lost.)
 */
// eslint-disable-next-line @typescript-eslint/unbound-method -- always called with `.call(fn)`
const toText = Function.prototype.toString;
const NATIVE = /\{\s*\[native code\]\s*\}\s*$/;

/** That it exists and isn't the browser's. If it doesn't exist, it says nothing. */
function replaced(fn: unknown): boolean {
  if (typeof fn !== 'function') return false;
  return !NATIVE.test(toText.call(fn));
}

/** A property without trusting that what's in between exists. */
function read(object: unknown, ...path: string[]): unknown {
  let current = object;
  for (const key of path) {
    if ((typeof current !== 'object' && typeof current !== 'function') || current === null) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

export const SIGNAL_DETECTORS: readonly Signal[] = [
  {
    name: 'klangcord_flag',
    desktopOnly: false,
    seen: ({ global }) => global['__KLANGCORD_FULL_PRO__'] === true,
  },
  {
    name: 'klangcord_pill',
    desktopOnly: false,
    seen: ({ document: doc }) => doc.getElementById('klangcord-pill') !== null,
  },
  {
    name: 'klangcord_theme',
    desktopOnly: false,
    seen: ({ document: doc }) =>
      doc.getElementById('klangcord-theme')?.tagName.toUpperCase() === 'STYLE',
  },
  {
    name: 'json_parse_patched',
    desktopOnly: true,
    seen: ({ global }) => replaced(read(global, 'JSON', 'parse')),
  },
  {
    name: 'response_json_patched',
    desktopOnly: true,
    seen: ({ global }) => replaced(read(global, 'Response', 'prototype', 'json')),
  },
  {
    name: 'rtc_set_parameters_patched',
    desktopOnly: true,
    seen: ({ global }) => replaced(read(global, 'RTCRtpSender', 'prototype', 'setParameters')),
  },
  {
    name: 'get_display_media_patched',
    desktopOnly: true,
    seen: ({ global }) => replaced(read(global, 'navigator', 'mediaDevices', 'getDisplayMedia')),
  },
];

/** The signals seen now, in the list's order. One that fails when checked, no. */
export function seenSignals(environment: PageEnvironment): ModifiedClientSignal[] {
  return SIGNAL_DETECTORS.filter((signal) => {
    if (signal.desktopOnly && !environment.desktop) return false;
    try {
      return signal.seen(environment);
    } catch {
      return false;
    }
  }).map((signal) => signal.name);
}

/**
 * When it's checked, from app startup: the first, after the pill's second and a half; then,
 * more and more spaced out, up to five minutes. Each check is a couple of lookups by id and
 * four `toString`: nothing.
 */
export const CHECK_TIMES_MS = [2_000, 6_000, 15_000, 45_000, 120_000, 300_000] as const;

/**
 * Checks at each moment until something shows, and then calls `onSeen` once with what it saw.
 * Returns how to stop checking.
 */
export function watchSignals(
  environment: () => PageEnvironment,
  onSeen: (signals: ModifiedClientSignal[]) => void,
  schedule: (fn: () => void, ms: number) => () => void = (fn, ms) => {
    const id = setTimeout(fn, ms);
    return () => {
      clearTimeout(id);
    };
  },
): () => void {
  let seen = false;
  const cancels: (() => void)[] = [];
  const stop = (): void => {
    for (const cancel of cancels.splice(0)) cancel();
  };
  for (const ms of CHECK_TIMES_MS) {
    cancels.push(
      schedule(() => {
        if (seen) return;
        const signals = seenSignals(environment());
        if (signals.length === 0) return;
        seen = true;
        stop();
        onSeen(signals);
      }, ms),
    );
  }
  return stop;
}

interface ModifiedClientState {
  /** What was seen, or null if nothing was seen (or not yet). */
  readonly signals: readonly ModifiedClientSignal[] | null;
  /** The notice, closed: it doesn't come back until the next page load. */
  readonly dismissed: boolean;
}

export const useModifiedClient = create<ModifiedClientState>(() => ({
  signals: null,
  dismissed: false,
}));

export function dismissModifiedClientNotice(): void {
  useModifiedClient.setState({ dismissed: true });
}

function browserEnvironment(): PageEnvironment {
  return {
    global: window as unknown as Record<string, unknown>,
    document,
    desktop: platform.desktop() !== null,
  };
}

/** At startup, after painting (main.tsx): starts checking. */
export function watchModifiedClient(): void {
  watchSignals(browserEnvironment, (signals) => {
    useModifiedClient.setState({ signals });
  });
}

let reported = false;

/**
 * Tells the API once per page load, when there's already a session (the notice can show
 * before signing in). If it fails, it isn't retried: it's nothing the person is waiting for.
 */
export function reportModifiedClient(signals: readonly ModifiedClientSignal[]): void {
  if (reported) return;
  reported = true;
  api.post('/api/v1/users/@me/modified-client', { signals }).catch(() => undefined);
}
