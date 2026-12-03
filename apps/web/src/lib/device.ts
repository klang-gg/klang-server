/**
 * The device mark (docs/02, sessions; docs/09, ban evasion): a random 128-bit
 * identifier generated the first time and kept in `localStorage`. It travels to the API in its
 * header when creating the account, when signing in and when asking for the gateway ticket,
 * and it's associated with the session: if someone is sanctioned, no accounts are created from
 * their device for a while. The desktop app loads this web, so it works the same.
 *
 * **It isn't a fingerprint**: it doesn't come from anything in the browser, only from chance.
 * Clearing the `localStorage` clears it.
 */
import { DEVICE_ID_BYTES, DEVICE_HEADER, isDeviceId, deviceIdFromBytes } from '@klang/shared';

import { readItem } from './stored-item.js';

const KEY = 'klang:device';

/** Without storage (strict private browsing), the one of this page load. */
let inMemory: string | null = null;

/** This browser's mark: the stored one or, if there's none that's valid, a new one. */
export function deviceId(): string {
  try {
    const stored = readItem(localStorage, KEY);
    if (isDeviceId(stored)) return stored;
  } catch {
    // No access to storage: the in-memory one, below.
  }
  inMemory ??= deviceIdFromBytes(crypto.getRandomValues(new Uint8Array(DEVICE_ID_BYTES)));
  try {
    localStorage.setItem(KEY, inMemory);
  } catch {
    // It stays in memory: the next load will have another one, and that's fine.
  }
  return inMemory;
}

/** The header with the mark, for the requests that carry it. */
export function deviceHeader(): Record<string, string> {
  return { [DEVICE_HEADER]: deviceId() };
}
