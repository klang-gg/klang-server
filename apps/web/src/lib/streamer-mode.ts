/**
 * Streamer mode (docs/00): it hides what you don't want to show while you stream.
 *
 * Its options belong to this device (`klang:streamer-mode` in `localStorage`, docs/02) and the
 * state lives here, in its own store: nobody else repaints when it changes. What it hides on
 * screen is hidden by the CSS (`data-private`, index.css) while <html> carries
 * `data-hide-details` or `data-hide-invites`, which are set from the subscription
 * below, outside React: turning the mode on or off repaints no list. System notifications and
 * sounds ask it when they play (`tapa`), without subscribing.
 */
import {
  readStreamerMode,
  platform,
  isStreamerModeActive,
  type StreamerModePreferences,
} from '@klang/shared';
import { useEffect } from 'react';
import { create } from 'zustand';

import { readItem } from './stored-item.js';

const KEY = 'klang:streamer-mode';

function readStored(): StreamerModePreferences {
  try {
    const stored = readItem(localStorage, KEY);
    return readStreamerMode(stored === null ? null : (JSON.parse(stored) as unknown));
  } catch {
    return readStreamerMode(null);
  }
}

function store(preferences: StreamerModePreferences): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(preferences));
  } catch {
    // Without storage, it lasts as long as the page.
  }
}

interface StreamerState {
  readonly preferences: StreamerModePreferences;
  /** The streaming program the desktop app sees open, or null. */
  readonly detected: string | null;
  /**
   * You turned it off with that program open: it doesn't turn on by itself again until it's
   * closed (and opened again). It isn't stored: on restart, it looks again.
   */
  readonly dismissed: boolean;
}

export const useStreamerMode = create<StreamerState>(() => ({
  preferences: readStored(),
  detected: null,
  dismissed: false,
}));

/** What each option hides while the mode is active. */
export type StreamerHides = 'personalData' | 'invites' | 'notifications' | 'sounds';

export const selectStreamerActive = (state: StreamerState): boolean => isStreamerModeActive(state);

/** Whether the mode is active and hides that, now: for notifications and sounds, when they play. */
export function streamerHides(what: StreamerHides): boolean {
  const state = useStreamerMode.getState();
  return isStreamerModeActive(state) && state.preferences[what];
}

export function setStreamerPreferences(change: Partial<StreamerModePreferences>): void {
  const preferences = { ...useStreamerMode.getState().preferences, ...change };
  useStreamerMode.setState({ preferences });
  store(preferences);
}

/** Turn it on by hand (Settings, your card). */
export function enableStreamerMode(): void {
  useStreamerMode.setState({ dismissed: false });
  setStreamerPreferences({ manual: true });
}

/**
 * Turn it off (the top strip, Settings, your card): the manual one is removed, and if it was
 * on by itself, it doesn't come back until the program is closed.
 */
export function disableStreamerMode(): void {
  if (useStreamerMode.getState().detected !== null) useStreamerMode.setState({ dismissed: true });
  setStreamerPreferences({ manual: false });
}

// --- What's seen: attributes on <html> that the CSS reads ---

function apply(state: StreamerState): void {
  const active = isStreamerModeActive(state);
  const root = document.documentElement;
  root.toggleAttribute('data-hide-details', active && state.preferences.personalData);
  root.toggleAttribute('data-hide-invites', active && state.preferences.invites);
}

// Without a page (the unit tests that import this along the way), nothing to paint.
if (typeof document !== 'undefined') {
  apply(useStreamerMode.getState());
  useStreamerMode.subscribe(apply);

  // Another tab has changed it: the same device, the same options.
  window.addEventListener('storage', (event) => {
    if (event.key === KEY) useStreamerMode.setState({ preferences: readStored() });
  });
}

// --- The automatic one: what the desktop app sees ---

const streaming = platform.desktop()?.streaming;

function onDetected(program: string | null): void {
  const { detected, dismissed } = useStreamerMode.getState();
  if (program === detected) return;
  // With the program closed, the "I turned it off" is forgotten: when reopened, it turns on.
  useStreamerMode.setState({
    detected: program,
    dismissed: program === null ? false : dismissed,
  });
}

/**
 * Checks whether there's a streaming program open while there's a session and the automatic
 * one is on; off, the desktop app doesn't even list the processes for this. It goes in the
 * shell, once. In the browser, or with an app that doesn't know how, nothing.
 */
export function useStreamingDetection(withSession: boolean): void {
  const automatic = useStreamerMode((state) => state.preferences.automatic);
  const active = streaming !== undefined && withSession && automatic;

  useEffect(() => {
    if (!streaming) return;
    if (!active) {
      streaming.disable();
      onDetected(null);
      return;
    }
    const stopListening = streaming.onChange(onDetected);
    streaming.enable();
    void streaming.current().then(onDetected);
    return stopListening;
  }, [active]);
}
