/**
 * What the place where the web runs can do (docs/01): the browser or the desktop app. The
 * interface asks about capabilities —`platform.canCaptureSystemAudio()`—, never "am I in
 * Electron?".
 *
 * The desktop app exposes `window.klangDesktop` from its preload (through
 * `contextBridge`, and only to our origin). Its type lives here because it's the contract
 * between the web and the main process: both sides import it.
 */

import type { Language } from './languages.js';
import { fromLegacyDesktopBridge, type LegacyDesktopBridge } from './legacy-desktop-bridge.js';
import type { ShortcutAction, VoiceShortcuts } from './voice-shortcuts.js';

export type OperatingSystem = 'windows' | 'macos' | 'linux';

/** A screen or a window that can be shared, with its thumbnail. */
export interface CaptureSource {
  readonly id: string;
  readonly name: string;
  readonly type: 'screen' | 'window';
  /** Image as a `data:` URL. */
  readonly thumbnail: string;
  readonly icon: string | null;
}

/** What the main process asks to pick when the web calls `getDisplayMedia`. */
export interface ScreenPickerRequest {
  readonly sources: readonly CaptureSource[];
  /** Whether the system sound can be shared too (Windows and macOS 13 or later). */
  readonly audioAvailable: boolean;
  /** On macOS, the screen recording permission; without it, the thumbnails come out black. */
  readonly permission: 'granted' | 'denied' | 'unknown';
  /**
   * The id of the source that is the open game's window, if known (Windows), to bring it
   * preselected when sharing from the game's card. Optional: earlier versions of the app
   * don't give it, and then the web looks for it by title.
   */
  readonly gameWindowId?: string | null;
}

export interface ScreenPickerChoice {
  readonly id: string;
  readonly withAudio: boolean;
}

/** The game the desktop app sees open right now. */
export interface DetectedGame {
  readonly name: string;
  /** The catalogue one, or null if it's one added by hand. */
  readonly gameId: string | null;
  /** The name of the process that gives it away (without a path): it's what's stored when renaming it. */
  readonly executable: string;
  /** When it saw it open, in Unix milliseconds. */
  readonly since: number;
  /**
   * Its IGDB cover (the `image_id`), or null. Optional: versions of the app before covers
   * don't give it, and the web is the same.
   */
  readonly cover?: string | null;
}

/** An open program that can be added as a game (Settings › Games › Add). */
export interface OpenProgram {
  readonly executable: string;
  /** Its window's title or, if there's none, its name: what's suggested as the name. */
  readonly name: string;
}

/** A game of the account, as detection needs it. */
export interface DesktopOwnGame {
  readonly name: string;
  readonly executable: string;
  readonly gameId: string | null;
  /** Its IGDB cover, if one was found (optional: the older web doesn't send it). */
  readonly cover?: string | null;
}

/**
 * The main process's game detection (docs/00, game activity). It only looks while the
 * web has it on: with "Show what you’re playing" off, not even a process is listed.
 */
export interface GameDetection {
  /** Starts looking (or keeps going, with the new own games). `apiUrl`: where to download the catalogue from. */
  enable(options: { readonly apiUrl: string; readonly ownGames: readonly DesktopOwnGame[] }): void;
  /** Stops looking and forgets the current game. */
  disable(): void;
  /** The account's games have changed. */
  setOwnGames(list: readonly DesktopOwnGame[]): void;
  current(): Promise<DetectedGame | null>;
  /** It only signals changes: opening a game, closing it or switching to another. */
  onChange(listener: (game: DetectedGame | null) => void): () => void;
  /** The programs with a window open now, to add one by hand. */
  openPrograms(): Promise<readonly OpenProgram[]>;
}

/**
 * The global mute and deafen shortcuts (docs/05): the main process hears them with the
 * same hook as the push-to-talk key, with the window behind or minimised.
 */
export interface GlobalVoiceShortcuts {
  /** Which shortcuts to listen for (atajos-de-voz.ts); both `null`, none, and the hook is removed if nothing else uses it. */
  set(shortcuts: VoiceShortcuts): void;
  /** One was pressed: once per press, even if held. */
  onPress(listener: (action: ShortcutAction) => void): () => void;
}

/**
 * The open streaming programs (docs/00, streamer mode), with the same process reading as
 * games: if both are active, a single pass serves both. It only looks while the web has it
 * on.
 */
export interface StreamingDetection {
  enable(): void;
  /** Stops looking and forgets what was seen. */
  disable(): void;
  /** The name of the program open now (`OBS Studio`), or null. */
  current(): Promise<string | null>;
  /** It only signals changes: opening one, closing it or switching to another. */
  onChange(listener: (program: string | null) => void): () => void;
}

/**
 * How the new version is going. `checking`, `up-to-date` and `error` come out when checking
 * (by hand, or in the every-four-hours round); `downloading` and `ready`, when there is one.
 * Versions of the app before "Check for updates" only send the last two.
 */
export type UpdateStatus =
  | { readonly status: 'checking' }
  | { readonly status: 'up-to-date' }
  | { readonly status: 'error' }
  | { readonly status: 'downloading'; readonly version: string; readonly percent: number }
  | { readonly status: 'ready'; readonly version: string };

/**
 * `window.klangDesktop`: the native bits the desktop app adds. Up to 0.0.19 it was
 * `window.klangEscritorio`, in Spanish; the installed apps that haven't updated still have
 * only that one, which `platform.desktop()` translates (legacy-desktop-bridge.ts).
 */
export interface DesktopBridge {
  readonly version: string;
  readonly os: OperatingSystem;
  /**
   * The title bar is ours (like in Discord): the web paints a strip of this height that
   * drags the window, and leaves room for the system buttons, which go on the right
   * (Windows and Linux) or on the left (macOS traffic lights).
   */
  readonly titleBar: { readonly height: number; readonly controls: 'left' | 'right' };
  /** The colours of minimise, maximise and close, so they follow the theme (Windows and Linux). */
  setTitleBarColors(background: string, symbols: string): void;
  /**
   * The web has painted its first real screen (the session resolved and, with a session,
   * connected): the desktop's loading screen can go. Optional because versions of the app
   * before 0.0.3 don't have it, and the web is the same.
   */
  loaded?(): void;

  /**
   * The system language (`app.getLocale()`), which is "the device's" for whoever hasn't
   * chosen one. Optional: earlier versions of the app don't say it, and then Chromium's
   * (`navigator.languages`) applies, which in Electron comes from the same place.
   */
  readonly systemLanguage?: string;
  /**
   * The language the web is in, for what the main process paints: the tray, the taskbar
   * number and the loading screen of the next startup.
   */
  setLanguage?(language: Language): void;

  /** The main process asks to pick what to share: the web shows its picker. */
  onScreenPickerRequest(listener: (request: ScreenPickerRequest) => void): () => void;
  /** The answer to the picker; `null` is cancelling. */
  chooseScreen(choice: ScreenPickerChoice | null): void;
  /** macOS: opens System Preferences at the screen recording permission. */
  openScreenPermission(): void;
  /**
   * The system sound of the last screen share didn't start: the next `getDisplayMedia`
   * with sound is the retry, with another way of capturing it and the same screen, without
   * asking again (docs/05). Optional: versions of the app before this fix don't have it,
   * and the web is the same.
   */
  retryScreenAudio?(): void;

  /**
   * Global push-to-talk: the key (the browser's `code` or a mouse button, "Mouse4",
   * push-to-talk.ts) or `null` to stop listening. Versions of the app before the buttons
   * don't understand them: they hear nothing, as with a key they don't know.
   */
  setPushToTalkKey(code: string | null): void;
  onPushToTalk(listener: (pressed: boolean) => void): () => void;

  /** The taskbar or dock number (0 removes it). */
  setBadgeCount(total: number): void;
  /** Brings the window to the front (on clicking a notification). */
  focus(): void;
  /**
   * You're being called: the window comes out of the tray or from minimised and goes to
   * the front. If the system doesn't allow taking the focus from another app, it flashes
   * in the taskbar (Windows) or bounces in the dock (macOS) until you look at it. Optional:
   * versions before 0.0.11 don't have it (the web uses `enfocar`).
   */
  bringToFront?(): void;
  /**
   * Whether the window is in front and focused, according to the system. Minimised or in
   * the tray, no; the page's `document.hasFocus()` doesn't always notice.
   */
  isWindowFocused(): boolean;

  getLaunchAtLogin(): Promise<boolean>;
  setLaunchAtLogin(enabled: boolean): Promise<void>;

  onUpdate(listener: (status: UpdateStatus) => void): () => void;
  /** Closes and opens the already downloaded version. */
  installUpdate(): void;
  /**
   * Checks right now whether there's a new version; what happens arrives through
   * `alActualizacion`. Optional: earlier versions of the app don't have it, and the web is
   * the same.
   */
  checkForUpdate?(): void;

  /**
   * A `klang://` link that opened the app from outside (an invite in the browser): the
   * main process validates it and passes it as a web route (`desktopLinkRoute`,
   * only `/invite/<code>`), and the web navigates to it without reloading. Optional:
   * versions of the app before 0.0.7 don't register the protocol, and the web is the
   * same.
   */
  onOpenRoute?(listener: (route: string) => void): () => void;

  /**
   * What you're playing. Optional because earlier versions of the app don't have it, and
   * the web is the same: without this, Settings › Games explains it as in the browser.
   */
  readonly games?: GameDetection;

  /**
   * Mute and deafen with global shortcuts. Optional: earlier versions of the app don't
   * have it, and then the web only hears the shortcuts with the window in front, as in the
   * browser.
   */
  readonly voiceShortcuts?: GlobalVoiceShortcuts;

  /**
   * Seeing whether a streaming program is open, for automatic streamer mode. Optional for
   * the same reason: without this, streamer mode only turns on by hand.
   */
  readonly streaming?: StreamingDetection;
}

let legacyBridge: { readonly from: LegacyDesktopBridge; readonly bridge: DesktopBridge } | null =
  null;

function bridge(): DesktopBridge | null {
  const global = globalThis as {
    klangDesktop?: DesktopBridge;
    klangEscritorio?: LegacyDesktopBridge;
  };
  if (global.klangDesktop) return global.klangDesktop;
  // An installed app of 0.0.17-0.0.19: it needs this to reach "Klang needs to update" (why it
  // stays: legacy-desktop-bridge.ts).
  const old = global.klangEscritorio;
  if (!old) return null;
  if (legacyBridge?.from !== old)
    legacyBridge = { from: old, bridge: fromLegacyDesktopBridge(old) };
  return legacyBridge.bridge;
}

export const platform = {
  /** The desktop bridge, or `null` in the browser. */
  desktop: bridge,
  isDesktop(): boolean {
    return bridge() !== null;
  },
  /**
   * System sound when sharing the screen: the desktop app on Windows (and on macOS 13 or
   * later, which only the main process knows: `ScreenPickerRequest.audioAvailable` says so).
   */
  canCaptureSystemAudio(): boolean {
    return bridge()?.os === 'windows';
  },
  /** Push-to-talk with the window in the background or minimised. */
  hasGlobalPushToTalk(): boolean {
    return bridge() !== null;
  },
  /** Our own screen and window picker, with thumbnails. */
  hasNativeScreenPicker(): boolean {
    return bridge() !== null;
  },
  /** Our own title bar, integrated with the app. */
  hasCustomTitleBar(): boolean {
    return bridge() !== null;
  },
  /** System notifications when something arrives with the window in the background. */
  hasNativeNotifications(): boolean {
    return bridge() !== null;
  },
  /** Seeing what you play: only the desktop app, and from the version that brings it. */
  canDetectGames(): boolean {
    return bridge()?.games !== undefined;
  },
  /** Mute and deafen shortcuts with the window in the background. */
  hasGlobalVoiceShortcuts(): boolean {
    return bridge()?.voiceShortcuts !== undefined;
  },
  /** Turning streamer mode on by itself, on seeing OBS and the others open. */
  canDetectStreamingSoftware(): boolean {
    return bridge()?.streaming !== undefined;
  },
};
