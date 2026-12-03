import { describe, expect, it } from 'vitest';

import {
  shortcutFromButton,
  shortcutFromKey,
  clashesWithPushToTalk,
  shortcutsClash,
  matchesShortcut,
  formatShortcut,
  isShortcutAction,
  isValidShortcut,
  interferesWithTyping,
  parseShortcut,
  sameModifiers,
  type Shortcut,
} from './voice-shortcuts.js';

const NONE = { ctrlKey: false, altKey: false, shiftKey: false, metaKey: false };

describe('leerAtajo and escribirAtajo', () => {
  it('parse a key with its modifiers and write it the same', () => {
    const shortcut = parseShortcut('Control+Shift+KeyM');
    expect(shortcut).toEqual({
      control: true,
      alt: false,
      shift: true,
      meta: false,
      key: 'KeyM',
    } satisfies Shortcut);
    expect(shortcut && formatShortcut(shortcut)).toBe('Control+Shift+KeyM');
  });

  it('a single key and the middle and side buttons are valid', () => {
    for (const text of ['F13', 'KeyV', 'Mouse3', 'Mouse4', 'Alt+Mouse5', 'Meta+Digit1']) {
      expect(isValidShortcut(text)).toBe(true);
      const shortcut = parseShortcut(text);
      expect(shortcut && formatShortcut(shortcut)).toBe(text);
    }
  });

  it('a lone modifier, left or right, disorder and oddities are not valid', () => {
    for (const text of [
      '',
      'Control',
      'ControlLeft',
      'Shift+ShiftLeft',
      'Mouse1',
      'Mouse2',
      'Mouse7',
      'Shift+Control+KeyM',
      'Control+Control+KeyM',
      'Hyper+KeyM',
      'Control+',
      'Control+Key M',
      `Control+${'K'.repeat(90)}`,
    ]) {
      expect(parseShortcut(text)).toBeNull();
    }
    expect(parseShortcut(null)).toBeNull();
    expect(parseShortcut(undefined)).toBeNull();
  });
});

describe('atajoDeTecla and atajoDeBoton', () => {
  it('record the key with the pressed modifiers', () => {
    expect(shortcutFromKey({ ...NONE, ctrlKey: true, shiftKey: true, code: 'KeyM' })).toBe(
      'Control+Shift+KeyM',
    );
    expect(shortcutFromKey({ ...NONE, code: 'F13' })).toBe('F13');
  });

  it('a lone modifier is not a shortcut yet', () => {
    expect(shortcutFromKey({ ...NONE, ctrlKey: true, code: 'ControlLeft' })).toBeNull();
    expect(shortcutFromKey({ ...NONE, metaKey: true, code: 'MetaRight' })).toBeNull();
  });

  it('the buttons, middle and side ones, with their modifiers', () => {
    expect(shortcutFromButton({ ...NONE, button: 3 })).toBe('Mouse4');
    expect(shortcutFromButton({ ...NONE, altKey: true, button: 1 })).toBe('Alt+Mouse3');
    expect(shortcutFromButton({ ...NONE, button: 0 })).toBeNull();
    expect(shortcutFromButton({ ...NONE, button: 2 })).toBeNull();
  });
});

describe('matchesShortcut', () => {
  const shortcut = parseShortcut('Control+KeyM');
  it('requires the key and exactly those modifiers', () => {
    if (!shortcut) throw new Error('no shortcut');
    expect(matchesShortcut(shortcut, 'KeyM', { ...NONE, ctrlKey: true })).toBe(true);
    expect(matchesShortcut(shortcut, 'KeyM', NONE)).toBe(false);
    expect(matchesShortcut(shortcut, 'KeyM', { ...NONE, ctrlKey: true, shiftKey: true })).toBe(
      false,
    );
    expect(matchesShortcut(shortcut, 'KeyN', { ...NONE, ctrlKey: true })).toBe(false);
    expect(sameModifiers(shortcut, { ...NONE, ctrlKey: true })).toBe(true);
  });
});

describe('chocanLosAtajos and chocaConLaDeHablar', () => {
  it('two shortcuts clash if they are the same combination', () => {
    expect(shortcutsClash('Control+KeyM', 'Control+KeyM')).toBe(true);
    expect(shortcutsClash('Control+KeyM', 'Control+Shift+KeyM')).toBe(false);
    expect(shortcutsClash('Mouse4', 'Mouse4')).toBe(true);
    expect(shortcutsClash('Mouse4', null)).toBe(false);
    expect(shortcutsClash(null, null)).toBe(false);
  });

  it('with push-to-talk, the same key or a modifier the shortcut carries', () => {
    expect(clashesWithPushToTalk('Control+KeyV', 'KeyV')).toBe(true);
    expect(clashesWithPushToTalk('Mouse4', 'Mouse4')).toBe(true);
    expect(clashesWithPushToTalk('Control+KeyM', 'ControlLeft')).toBe(true);
    expect(clashesWithPushToTalk('Control+KeyM', 'ShiftRight')).toBe(false);
    expect(clashesWithPushToTalk('Control+KeyM', 'KeyV')).toBe(false);
    expect(clashesWithPushToTalk('Control+KeyM', null)).toBe(false);
    expect(clashesWithPushToTalk(null, 'KeyV')).toBe(false);
  });
});

describe('interferesWithTyping', () => {
  const interferes = (text: string): boolean => {
    const shortcut = parseShortcut(text);
    if (!shortcut) throw new Error(text);
    return interferesWithTyping(shortcut);
  };
  it('a letter, a number or an arrow without Ctrl, Alt or ⌘ get in the way', () => {
    expect(interferes('KeyM')).toBe(true);
    expect(interferes('Shift+KeyM')).toBe(true);
    expect(interferes('ArrowUp')).toBe(true);
    expect(interferes('Space')).toBe(true);
  });
  it('with Ctrl, Alt or ⌘, a function key or a button, no', () => {
    expect(interferes('Control+Shift+KeyM')).toBe(false);
    expect(interferes('Alt+KeyM')).toBe(false);
    expect(interferes('Meta+KeyM')).toBe(false);
    expect(interferes('F13')).toBe(false);
    expect(interferes('Shift+F2')).toBe(false);
    expect(interferes('Mouse4')).toBe(false);
  });
});

describe('isShortcutAction', () => {
  it('only mute and deafen', () => {
    expect(isShortcutAction('mute')).toBe(true);
    expect(isShortcutAction('deafen')).toBe(true);
    expect(isShortcutAction('hablar')).toBe(false);
    expect(isShortcutAction(null)).toBe(false);
  });
});
