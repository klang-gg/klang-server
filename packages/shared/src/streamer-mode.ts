/**
 * Streamer mode (docs/00), like Discord's: it hides what you don't want to show on a
 * stream. It's turned on by hand or on its own, when the desktop app sees a streaming
 * program open.
 *
 * Here, what doesn't depend on where it runs: its options (which are stored on the device,
 * docs/02, per-device settings), whether it's active and which programs turn it on.
 */
/** The options, as they're stored in `klang:streamer-mode`. */
export interface StreamerModePreferences {
  /** Turned on by hand (Settings, your card). */
  readonly manual: boolean;
  /** Turn it on by itself on seeing a streaming program open (on desktop). */
  readonly automatic: boolean;
  /** Hide your personal data: your email and your username on your own profile. */
  readonly personalData: boolean;
  /** Hide invite links. */
  readonly invites: boolean;
  /** System notifications without the content of the messages. */
  readonly notifications: boolean;
  /** No notification sounds: the system notifications' one and the ringtone of an incoming call. */
  readonly sounds: boolean;
}

/** Like Discord: everything it hides, hidden, and the automatic mode on. */
export const DEFAULT_STREAMER_MODE_PREFERENCES: StreamerModePreferences = {
  manual: false,
  automatic: true,
  personalData: true,
  invites: true,
  notifications: true,
  sounds: true,
};

const KEYS = Object.keys(DEFAULT_STREAMER_MODE_PREFERENCES) as (keyof StreamerModePreferences)[];

/** What was stored (without trusting it): each key that's missing or not a yes/no, by default. */
export function readStreamerMode(stored: unknown): StreamerModePreferences {
  const obj =
    typeof stored === 'object' && stored !== null ? (stored as Record<string, unknown>) : {};
  const read: Record<string, boolean> = {};
  for (const key of KEYS) {
    const value = obj[key];
    read[key] = typeof value === 'boolean' ? value : DEFAULT_STREAMER_MODE_PREFERENCES[key];
  }
  return read as unknown as StreamerModePreferences;
}

/**
 * Whether it's active: turned on by hand, or with the automatic mode and a streaming program
 * open, unless you've turned it off while that program is still open (`descartado`, which
 * lasts until it's closed).
 */
export function isStreamerModeActive(state: {
  readonly preferences: StreamerModePreferences;
  readonly detected: string | null;
  readonly dismissed: boolean;
}): boolean {
  return (
    state.preferences.manual ||
    (state.preferences.automatic && state.detected !== null && !state.dismissed)
  );
}

/**
 * The streaming programs that turn it on, by the name of their executable in lower case and
 * without a path (as `parseTasklist` and `parsePs` read it), with their name for showing it.
 * Windows ones with `.exe`; on macOS, the executable inside the `.app`; on Linux, the
 * command's.
 */
export const STREAMING_PROGRAMS: Readonly<Record<string, string>> = {
  // OBS Studio
  'obs64.exe': 'OBS Studio',
  'obs32.exe': 'OBS Studio',
  'obs.exe': 'OBS Studio',
  obs: 'OBS Studio',
  // Streamlabs (formerly Streamlabs OBS)
  'streamlabs obs.exe': 'Streamlabs',
  'streamlabs desktop.exe': 'Streamlabs',
  'streamlabs obs': 'Streamlabs',
  'streamlabs desktop': 'Streamlabs',
  // XSplit
  'xsplit.core.exe': 'XSplit',
  'xsplit.broadcaster.exe': 'XSplit',
  'xsplitbroadcaster.exe': 'XSplit',
  // Twitch Studio
  'twitchstudio.exe': 'Twitch Studio',
  'twitch studio.exe': 'Twitch Studio',
  'twitch studio': 'Twitch Studio',
  // Others with lots of users
  'prismlivestudio.exe': 'PRISM Live Studio',
  prismlivestudio: 'PRISM Live Studio',
  'vmix64.exe': 'vMix',
  'vmix.exe': 'vMix',
  'wirecast.exe': 'Wirecast',
  wirecast: 'Wirecast',
  'meld studio.exe': 'Meld Studio',
  'meld studio': 'Meld Studio',
  'ecamm live': 'Ecamm Live',
};

/** The first streaming program in the process list, by its name, or null. */
export function detectStreamingProgram(
  processes: readonly { readonly name: string }[],
): string | null {
  for (const process of processes) {
    // `hasOwn`: a process called "constructor" isn't OBS.
    if (Object.hasOwn(STREAMING_PROGRAMS, process.name)) {
      return STREAMING_PROGRAMS[process.name] ?? null;
    }
  }
  return null;
}
