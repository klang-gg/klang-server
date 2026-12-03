import { describe, expect, it } from 'vitest';

import {
  buttonFromKeybind,
  browserButtonFromKeybind,
  isValidPttKeybind,
  keybindFromButton,
} from './push-to-talk.js';
import { updateSettingsSchema } from './user.js';

describe('keybindFromButton', () => {
  it('stores the middle and side buttons with the games numbering', () => {
    expect(keybindFromButton(1)).toBe('Mouse3');
    expect(keybindFromButton(3)).toBe('Mouse4');
    expect(keybindFromButton(4)).toBe('Mouse5');
  });

  it('neither left nor right is allowed, nor what does not exist', () => {
    expect(keybindFromButton(0)).toBeNull();
    expect(keybindFromButton(2)).toBeNull();
    expect(keybindFromButton(5)).toBeNull();
    expect(keybindFromButton(-1)).toBeNull();
  });
});

describe('botonDeTecla and botonDelNavegador', () => {
  it('read the stored buttons', () => {
    expect(buttonFromKeybind('Mouse3')).toBe(3);
    expect(buttonFromKeybind('Mouse5')).toBe(5);
    expect(browserButtonFromKeybind('Mouse3')).toBe(1);
    expect(browserButtonFromKeybind('Mouse4')).toBe(3);
    expect(browserButtonFromKeybind('Mouse5')).toBe(4);
  });

  it('a keyboard key is not a button', () => {
    for (const code of ['KeyV', 'Space', 'F24', 'ShiftLeft', 'Digit4', null, undefined]) {
      expect(buttonFromKeybind(code)).toBeNull();
      expect(browserButtonFromKeybind(code)).toBeNull();
    }
  });

  it('round trip for the allowed ones', () => {
    for (const button of [1, 3, 4]) {
      expect(browserButtonFromKeybind(keybindFromButton(button))).toBe(button);
    }
  });

  it('is not fooled by lookalikes', () => {
    for (const code of ['Mouse1', 'Mouse2', 'Mouse6', 'Mouse', 'Mouse04', 'Mouse 4', 'mouse4']) {
      expect(buttonFromKeybind(code), code).toBeNull();
    }
  });
});

describe('isValidPttKeybind', () => {
  it('accepts the usual keys and the allowed buttons', () => {
    for (const code of ['KeyV', 'Space', 'F24', 'AltRight', 'Mouse3', 'Mouse4', 'Mouse5']) {
      expect(isValidPttKeybind(code), code).toBe(true);
    }
  });

  it('rejects left, right and made-up buttons', () => {
    for (const code of ['', 'Mouse1', 'Mouse2', 'Mouse6', 'Mouse12', 'Mouse']) {
      expect(isValidPttKeybind(code), code).toBe(false);
    }
  });

  it('the settings schema applies it', () => {
    expect(updateSettingsSchema.safeParse({ pttKeybind: 'Mouse4' }).success).toBe(true);
    expect(updateSettingsSchema.safeParse({ pttKeybind: 'KeyV' }).success).toBe(true);
    expect(updateSettingsSchema.safeParse({ pttKeybind: null }).success).toBe(true);
    expect(updateSettingsSchema.safeParse({ pttKeybind: 'Mouse1' }).success).toBe(false);
  });
});
