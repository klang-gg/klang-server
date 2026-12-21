import { beforeEach, describe, expect, it } from 'vitest';

import {
  VOICE_DEVICES_KEY,
  forgetVoiceDevicesInMemory,
  machineVoiceDevices,
  parseVoiceDevices,
  saveVoiceDevices,
  storedVoiceDevices,
  withMachineVoiceDevices,
} from './voice-devices.js';

/** A `localStorage` of its own for each test. */
function memoryStorage(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => {
      items.set(key, value);
    },
  };
}

/** A storage that refuses everything, as in a strict private window. */
const blocked = {
  getItem: (): string | null => {
    throw new Error('SecurityError');
  },
  setItem: (): void => {
    throw new Error('SecurityError');
  },
};

const ACCOUNT = {
  userId: '1',
  theme: 'dark',
  inputDeviceId: 'mic-from-the-account',
  outputDeviceId: 'speakers-from-the-account',
  pttKeybind: 'KeyB',
  pttEnabled: true,
};

const NONE = { inputDeviceId: null, outputDeviceId: null, pttKeybind: null };

beforeEach(() => {
  forgetVoiceDevicesInMemory();
});

describe('the devices of this machine (Klang 0.0.30)', () => {
  it('the first time, the account’s are taken and kept here', () => {
    const storage = memoryStorage();
    const settings = withMachineVoiceDevices(ACCOUNT, storage);
    expect(settings).toBe(ACCOUNT);
    expect(JSON.parse(storage.items.get(VOICE_DEVICES_KEY) ?? 'null')).toEqual({
      inputDeviceId: 'mic-from-the-account',
      outputDeviceId: 'speakers-from-the-account',
      pttKeybind: 'KeyB',
    });
  });

  it('once kept, the account’s aren’t read again: another session’s change doesn’t move them', () => {
    const storage = memoryStorage();
    withMachineVoiceDevices(ACCOUNT, storage);
    // An older client on another computer saves its own in the account.
    const fromElsewhere = { ...ACCOUNT, inputDeviceId: 'other-mic', pttKeybind: 'Mouse4' };
    const settings = withMachineVoiceDevices(fromElsewhere, storage);
    expect(settings).toMatchObject({
      inputDeviceId: 'mic-from-the-account',
      pttKeybind: 'KeyB',
      // What isn't a device still comes from the account.
      pttEnabled: true,
      theme: 'dark',
    });
    expect(fromElsewhere.inputDeviceId).toBe('other-mic');
  });

  it('a machine that chose its own keeps them over the account’s', () => {
    const storage = memoryStorage({
      [VOICE_DEVICES_KEY]: JSON.stringify({
        inputDeviceId: 'usb-mic',
        outputDeviceId: null,
        pttKeybind: 'Mouse5',
      }),
    });
    expect(withMachineVoiceDevices(ACCOUNT, storage)).toEqual({
      ...ACCOUNT,
      inputDeviceId: 'usb-mic',
      outputDeviceId: null,
      pttKeybind: 'Mouse5',
    });
  });

  it('“the system’s” chosen here (null) is a choice: the account doesn’t fill it again', () => {
    const storage = memoryStorage();
    withMachineVoiceDevices(ACCOUNT, storage);
    saveVoiceDevices({ outputDeviceId: null }, storage);
    expect(withMachineVoiceDevices(ACCOUNT, storage).outputDeviceId).toBeNull();
  });

  it('an account without any migrates as nothing chosen', () => {
    const storage = memoryStorage();
    const empty = { ...ACCOUNT, ...NONE };
    expect(withMachineVoiceDevices(empty, storage)).toBe(empty);
    expect(storedVoiceDevices(storage)).toEqual(NONE);
    // And then the account getting some (an older client) changes nothing here.
    expect(withMachineVoiceDevices(ACCOUNT, storage)).toMatchObject(NONE);
  });

  it('saving changes only what’s given, here, and keeps the rest', () => {
    const storage = memoryStorage();
    withMachineVoiceDevices(ACCOUNT, storage);
    expect(saveVoiceDevices({ pttKeybind: 'KeyV' }, storage)).toEqual({
      inputDeviceId: 'mic-from-the-account',
      outputDeviceId: 'speakers-from-the-account',
      pttKeybind: 'KeyV',
    });
    expect(machineVoiceDevices({}, storage).pttKeybind).toBe('KeyV');
  });

  it('what doesn’t make sense is the default: a forbidden button, a huge id, another type', () => {
    expect(
      parseVoiceDevices(
        JSON.stringify({ inputDeviceId: 'x'.repeat(257), outputDeviceId: 7, pttKeybind: 'Mouse1' }),
      ),
    ).toEqual(NONE);
    expect(parseVoiceDevices(JSON.stringify({ pttKeybind: 'Mouse3' }))).toEqual({
      ...NONE,
      pttKeybind: 'Mouse3',
    });
    // The account's are checked the same way when they're taken.
    const storage = memoryStorage();
    expect(machineVoiceDevices({ ...ACCOUNT, pttKeybind: 'Mouse2' }, storage).pttKeybind).toBe(
      null,
    );
  });

  it('something stored that isn’t an object is like nothing: the account’s are taken', () => {
    for (const raw of ['not json', 'null', '[]', '"KeyV"']) {
      forgetVoiceDevicesInMemory();
      const storage = memoryStorage({ [VOICE_DEVICES_KEY]: raw });
      expect(parseVoiceDevices(raw)).toBeNull();
      expect(machineVoiceDevices(ACCOUNT, storage).inputDeviceId).toBe('mic-from-the-account');
    }
  });

  it('without storage, they last as long as the page, and nothing throws', () => {
    expect(withMachineVoiceDevices(ACCOUNT, blocked)).toBe(ACCOUNT);
    expect(saveVoiceDevices({ inputDeviceId: 'headset' }, blocked).inputDeviceId).toBe('headset');
    expect(withMachineVoiceDevices(ACCOUNT, blocked).inputDeviceId).toBe('headset');
    expect(withMachineVoiceDevices(ACCOUNT, null).inputDeviceId).toBe('headset');
  });
});
