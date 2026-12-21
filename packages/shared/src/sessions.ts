/**
 * The open sessions of your account (Settings › Security, docs/09): what the API shows you
 * about each one and how the device is read from its user agent.
 *
 * The user agent is read in the API and doesn't travel: the list says "Chrome on Windows",
 * not the whole string, which is no use to anyone and is one more piece of data to show.
 * The parsing is deliberately small (no library): the browser and the system almost
 * everyone uses, the desktop app, which is Electron, and the phone app, which says it is
 * (`KlangMobile/<version> (<system> <version>)`, docs/19). What isn't recognised comes out as
 * unknown.
 */
import { z } from 'zod';

import { snowflakeSchema } from './user.js';

/** How many live sessions the list returns at most, the most recent first. */
export const OPEN_SESSIONS_MAX = 100;

/**
 * What the device is: Klang's desktop app, Klang's phone app, a browser on a computer, one on
 * a phone or a tablet, or something that isn't recognised.
 */
export type DeviceType = 'desktop-app' | 'mobile-app' | 'computer' | 'mobile' | 'unknown';

export interface SessionDevice {
  readonly device: DeviceType;
  /** "Chrome", "Firefox"… Null in the desktop app and if it isn't recognised. */
  readonly browser: string | null;
  /** "Windows", "macOS", "Android"… Null if it isn't recognised. */
  readonly os: string | null;
}

/** An open session, as its owner sees it. It never carries the token. */
export interface OpenSession extends SessionDevice {
  readonly id: string;
  /** It's this device's: the one of whoever asks for the list. */
  readonly current: boolean;
  /** ISO of when they signed in. */
  readonly createdAt: string;
  /**
   * ISO of the last known activity: when the session was last extended. Better Auth
   * extends it at most once a day, so it's **accurate to a day**: the real one is between
   * this and a day later.
   */
  readonly lastActiveAt: string;
  /** The IP they signed in from (or from which it was last extended). */
  readonly ipAddress: string | null;
}

export const sessionParamsSchema = z.object({ sessionId: snowflakeSchema });

/** The system, from most to least specific: iOS and Android before macOS and Linux. */
const OPERATING_SYSTEMS: readonly (readonly [RegExp, string])[] = [
  [/Windows/, 'Windows'],
  [/iPhone|iPad|iPod/, 'iOS'],
  // The phone app's own ("KlangMobile/0.0.32 (iOS 18.2)"); FxiOS and CriOS don't match it.
  [/\biOS\b/, 'iOS'],
  [/Android/, 'Android'],
  [/CrOS/, 'ChromeOS'],
  [/Mac OS X|Macintosh/, 'macOS'],
  [/Linux|X11/, 'Linux'],
];

/**
 * The browser, from most to least specific: Edge, Opera and the other Chromiums also carry
 * "Chrome/", and almost all of them carry "Safari/".
 */
const BROWSERS: readonly (readonly [RegExp, string])[] = [
  [/\bEdg(?:e|A|iOS)?\//, 'Edge'],
  [/\bOPR\/|\bOpera\b/, 'Opera'],
  [/\bSamsungBrowser\//, 'Samsung Internet'],
  [/\bVivaldi\//, 'Vivaldi'],
  [/\bYaBrowser\//, 'Yandex'],
  [/\bFirefox\/|\bFxiOS\//, 'Firefox'],
  [/\bChrome\/|\bCriOS\/|\bChromium\//, 'Chrome'],
  [/\bSafari\//, 'Safari'],
];

function firstMatch(list: readonly (readonly [RegExp, string])[], text: string): string | null {
  for (const [pattern, name] of list) if (pattern.test(text)) return name;
  return null;
}

/** What a user agent says about the device. Without a user agent, unknown. */
export function parseUserAgent(userAgent: string | null | undefined): SessionDevice {
  const text = userAgent ?? '';
  const os = firstMatch(OPERATING_SYSTEMS, text);
  // The desktop app is Electron: its user agent carries "Electron/" (and "Klang/").
  if (/\bElectron\//.test(text)) return { device: 'desktop-app', browser: null, os };
  // The phone app says it is: without that, okhttp's or CFNetwork's user agent said nothing.
  if (/\bKlangMobile\//.test(text)) return { device: 'mobile-app', browser: null, os };

  const browser = firstMatch(BROWSERS, text);
  if (os === null && browser === null) return { device: 'unknown', browser: null, os: null };
  const mobile = os === 'iOS' || os === 'Android' || /\bMobile\b/.test(text);
  return { device: mobile ? 'mobile' : 'computer', browser, os };
}
