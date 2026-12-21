/**
 * The microphone, the speakers and the push-to-talk key belong to this machine, not to the
 * account (Klang 0.0.30; docs/02, what belongs to each device): a device id only means
 * something on the computer that listed it, and the talk key depends on its keyboard and mouse.
 * They live in the device's storage (`klang:voice:devices`, a JSON; `localStorage` on the web,
 * platform.ts); the desktop app loads the web, so it keeps them the same way.
 *
 * Until 0.0.29 they were saved in the account (`user_settings.input_device_id`,
 * `output_device_id`, `ptt_keybind`). The columns stay, and the API still accepts and returns
 * them, for the older clients. Here, the first time a machine has nothing of its own, it takes
 * the account's values **once** and keeps them; from then on the account's are neither read nor
 * written. The settings that arrive from the account (READY, `USER_SETTINGS_UPDATE`, the
 * settings request, a save's answer) go through `withMachineVoiceDevices` before anything reads
 * them, so voice, the output and the composer keep reading `settings.inputDeviceId` and the
 * rest as always.
 *
 * Every access to the storage is in a try/catch: without it (a strict private window) they
 * last as long as the page, in memory.
 */
import { isValidPttKeybind } from '@klang/shared';

import { deviceStorage, readItem, type KeyValueStorage } from './platform.js';

export const VOICE_DEVICES_KEY = 'klang:voice:devices';

export interface VoiceDevices {
  /** The microphone's `enumerateDevices` id; null, the system's. */
  readonly inputDeviceId: string | null;
  /** The output's; null, the system's. */
  readonly outputDeviceId: string | null;
  /** The push-to-talk key, as `pttKeybind` (push-to-talk.ts in @klang/shared); null, none. */
  readonly pttKeybind: string | null;
}

type StorageLike = Pick<KeyValueStorage, 'getItem' | 'setItem'>;

/** The same limits the API puts on them (`updateSettingsSchema`). */
const MAX_DEVICE_ID = 256;
const MAX_KEYBIND = 32;

function deviceIdOf(value: unknown): string | null {
  return typeof value === 'string' && value !== '' && value.length <= MAX_DEVICE_ID ? value : null;
}

function keybindOf(value: unknown): string | null {
  return typeof value === 'string' && value.length <= MAX_KEYBIND && isValidPttKeybind(value)
    ? value
    : null;
}

/** Normalized: what doesn't make sense is the default (null). */
export function voiceDevicesOf(values: {
  readonly inputDeviceId?: unknown;
  readonly outputDeviceId?: unknown;
  readonly pttKeybind?: unknown;
}): VoiceDevices {
  return {
    inputDeviceId: deviceIdOf(values.inputDeviceId),
    outputDeviceId: deviceIdOf(values.outputDeviceId),
    pttKeybind: keybindOf(values.pttKeybind),
  };
}

/**
 * What this machine keeps, or null if it keeps nothing yet. Something that isn't an object
 * (another version, edited by hand) is like nothing; a field that doesn't make sense, its
 * default.
 */
export function parseVoiceDevices(raw: string | null): VoiceDevices | null {
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return voiceDevicesOf(value);
}

/** Without storage (Node in the tests, a strict private window), this page load's. */
let inMemory: VoiceDevices | null = null;

function storageOrNull(): StorageLike | null {
  return deviceStorage();
}

function write(devices: VoiceDevices, storage: StorageLike | null): void {
  inMemory = devices;
  try {
    storage?.setItem(VOICE_DEVICES_KEY, JSON.stringify(devices));
  } catch {
    // They stay in memory: they apply now and the next load takes them from the account.
  }
}

/** This machine's, or null if it has none yet. */
export function storedVoiceDevices(
  storage: StorageLike | null = storageOrNull(),
): VoiceDevices | null {
  return parseVoiceDevices(readItem(storage, VOICE_DEVICES_KEY)) ?? inMemory;
}

/**
 * This machine's devices: the stored ones or, if it has none, the account's, which are kept
 * here then (the migration from 0.0.29, once per machine).
 */
export function machineVoiceDevices(
  account: Parameters<typeof voiceDevicesOf>[0],
  storage: StorageLike | null = storageOrNull(),
): VoiceDevices {
  const stored = storedVoiceDevices(storage);
  if (stored) return stored;
  const migrated = voiceDevicesOf(account);
  write(migrated, storage);
  return migrated;
}

/**
 * Settings from the account with this machine's devices in place of the account's. The same
 * object if they already are (a store's selector doesn't see a change that isn't one).
 */
export function withMachineVoiceDevices<T extends Parameters<typeof voiceDevicesOf>[0]>(
  settings: T,
  storage: StorageLike | null = storageOrNull(),
): T {
  const devices = machineVoiceDevices(settings, storage);
  if (
    settings.inputDeviceId === devices.inputDeviceId &&
    settings.outputDeviceId === devices.outputDeviceId &&
    settings.pttKeybind === devices.pttKeybind
  ) {
    return settings;
  }
  return { ...settings, ...devices };
}

/** Saves a change on this machine (never in the account) and returns all three. */
export function saveVoiceDevices(
  change: Partial<VoiceDevices>,
  storage: StorageLike | null = storageOrNull(),
): VoiceDevices {
  const current = storedVoiceDevices(storage) ?? voiceDevicesOf({});
  const next = voiceDevicesOf({ ...current, ...change });
  write(next, storage);
  return next;
}

/** For the tests: forgets the in-memory copy. */
export function forgetVoiceDevicesInMemory(): void {
  inMemory = null;
}
