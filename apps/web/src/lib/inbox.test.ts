import { describe, expect, it } from 'vitest';

import { appShortcutOf, isInboxShortcut } from './inbox.js';

describe('isInboxShortcut', () => {
  const press = (overrides: Partial<Parameters<typeof isInboxShortcut>[0]>) => ({
    key: 'i',
    code: 'KeyI',
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    ...overrides,
  });

  it('Ctrl+I, and ⌘I on macOS', () => {
    expect(isInboxShortcut(press({ ctrlKey: true }), false)).toBe(true);
    expect(isInboxShortcut(press({ ctrlKey: true, key: 'I' }), false)).toBe(true);
    expect(isInboxShortcut(press({ metaKey: true }), true)).toBe(true);
    expect(isInboxShortcut(press({ ctrlKey: true }), true)).toBe(false);
    expect(isInboxShortcut(press({ metaKey: true }), false)).toBe(false);
  });

  it('not with Shift (the developer tools), Alt, another key or while composing', () => {
    expect(isInboxShortcut(press({ ctrlKey: true, shiftKey: true }), false)).toBe(false);
    expect(isInboxShortcut(press({ ctrlKey: true, altKey: true }), false)).toBe(false);
    expect(isInboxShortcut(press({ ctrlKey: true, key: 'k', code: 'KeyK' }), false)).toBe(false);
    expect(isInboxShortcut(press({ ctrlKey: true, isComposing: true }), false)).toBe(false);
  });

  it('the I of the layout, and on a non-Latin one the key where the I is', () => {
    // Dvorak: the key that is I in QWERTY types "c".
    expect(isInboxShortcut(press({ ctrlKey: true, key: 'c' }), false)).toBe(false);
    expect(isInboxShortcut(press({ ctrlKey: true, key: 'i', code: 'KeyG' }), false)).toBe(true);
    // Russian: that key types "ш".
    expect(isInboxShortcut(press({ ctrlKey: true, key: 'ш' }), false)).toBe(true);
  });
});

describe('appShortcutOf, for refusing a voice shortcut that clashes', () => {
  const press = (key: string, code: string, ctrlKey = true) => ({
    key,
    code,
    ctrlKey,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
  });

  it('QWERTY: Ctrl+K is the switcher, Ctrl+I the inbox', () => {
    expect(appShortcutOf(press('k', 'KeyK'), false)).toBe('switcher');
    expect(appShortcutOf(press('i', 'KeyI'), false)).toBe('inbox');
    expect(appShortcutOf(press('m', 'KeyM'), false)).toBeNull();
  });

  it('Dvorak: matched by the letter the layout types, not by the physical key', () => {
    // The physical K types `t` on Dvorak: no clash. The physical V types `k`: the switcher.
    expect(appShortcutOf(press('t', 'KeyK'), false)).toBeNull();
    expect(appShortcutOf(press('k', 'KeyV'), false)).toBe('switcher');
    // The physical I types `c`; the physical G types `i`.
    expect(appShortcutOf(press('c', 'KeyI'), false)).toBeNull();
    expect(appShortcutOf(press('i', 'KeyG'), false)).toBe('inbox');
  });

  it('a layout without Latin letters: the QWERTY position', () => {
    expect(appShortcutOf(press('л', 'KeyK'), false)).toBe('switcher');
  });

  it('without Ctrl (or ⌘ on macOS), nothing', () => {
    expect(appShortcutOf(press('k', 'KeyK', false), false)).toBeNull();
  });
});
