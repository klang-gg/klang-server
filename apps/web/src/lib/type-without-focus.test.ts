import { describe, expect, it } from 'vitest';

import { isTypingKey, type KeyPress } from './type-without-focus.js';

const key = (value: string, extra: Partial<KeyPress> = {}): KeyPress => ({
  key: value,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  isComposing: false,
  defaultPrevented: false,
  altGr: false,
  ...extra,
});

describe('isTypingKey', () => {
  it('letters, numbers, signs and `ñ` type', () => {
    for (const value of ['a', 'Z', '7', '¿', 'ñ', '@', 'é']) {
      expect(isTypingKey(key(value))).toBe(true);
    }
  });

  it('with Shift too: it is an uppercase letter, not a shortcut', () => {
    expect(isTypingKey(key('A'))).toBe(true);
  });

  it('a dead key types (the accent before the letter)', () => {
    expect(isTypingKey(key('Dead'))).toBe(true);
  });

  it('shortcuts with Ctrl, ⌘ or Alt do not', () => {
    expect(isTypingKey(key('k', { ctrlKey: true }))).toBe(false);
    expect(isTypingKey(key('v', { metaKey: true }))).toBe(false);
    expect(isTypingKey(key('f', { altKey: true }))).toBe(false);
  });

  it('AltGr does type: on Windows it arrives as Ctrl + Alt', () => {
    expect(isTypingKey(key('@', { ctrlKey: true, altKey: true, altGr: true }))).toBe(true);
  });

  it('neither the space, nor the movement or function keys', () => {
    for (const value of [' ', 'Enter', 'Tab', 'Escape', 'ArrowUp', 'PageDown', 'F5', 'Shift']) {
      expect(isTypingKey(key(value))).toBe(false);
    }
  });

  it('what someone else already handled, or a half-done composition, does not', () => {
    expect(isTypingKey(key('a', { defaultPrevented: true }))).toBe(false);
    expect(isTypingKey(key('a', { isComposing: true }))).toBe(false);
  });
});
