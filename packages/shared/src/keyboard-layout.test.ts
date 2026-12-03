import { describe, expect, it } from 'vitest';

import { SCAN_CODES, dependsOnLayout, uiohookKeyFromVk } from './keyboard-layout.js';

/** Some uiohook-napi keys (`UiohookKey`), so as not to depend on the native module. */
const UIOHOOK = { Semicolon: 39, BracketLeft: 26, BracketRight: 27, Equal: 13, Q: 16, A: 30 };

describe('uiohookKeyFromVk', () => {
  it('punctuation, like the uiohook table on Windows', () => {
    expect(uiohookKeyFromVk(0xba)).toBe(UIOHOOK.Semicolon);
    expect(uiohookKeyFromVk(0xdb)).toBe(UIOHOOK.BracketLeft);
    expect(uiohookKeyFromVk(0xdd)).toBe(UIOHOOK.BracketRight);
    expect(uiohookKeyFromVk(0xbb)).toBe(UIOHOOK.Equal);
    expect(uiohookKeyFromVk(0xe2)).toBe(0x0e46);
  });

  it('letters and numbers by their ASCII', () => {
    expect(uiohookKeyFromVk(0x41)).toBe(UIOHOOK.A);
    expect(uiohookKeyFromVk(0x51)).toBe(UIOHOOK.Q);
    expect(uiohookKeyFromVk(0x31)).toBe(0x02);
    expect(uiohookKeyFromVk(0x30)).toBe(0x0b);
  });

  it('what is not layout-dependent, nothing', () => {
    expect(uiohookKeyFromVk(0x70)).toBeNull(); // F1
    expect(uiohookKeyFromVk(0x25)).toBeNull(); // left arrow
  });

  it('Spanish keyboard: the key to the right of P gives VK_OEM_1, which uiohook calls ";"', () => {
    // MapVirtualKey(0x1A) with the Spanish layout is VK_OEM_1 (0xBA).
    expect(SCAN_CODES['BracketLeft']).toBe(0x1a);
    expect(uiohookKeyFromVk(0xba)).toBe(UIOHOOK.Semicolon);
  });

  it('in the US everything falls into place: each position gives the key of its own name', () => {
    // With the US layout, a position's VK is the one of its name, and its uiohook key is
    // its own scan code.
    const usVks: Record<string, number> = {
      KeyA: 0x41,
      Digit5: 0x35,
      BracketLeft: 0xdb,
      Quote: 0xde,
    };
    for (const [code, vk] of Object.entries(usVks)) {
      expect(uiohookKeyFromVk(vk)).toBe(SCAN_CODES[code]);
    }
  });

  it('what depends on the layout', () => {
    expect(dependsOnLayout('BracketLeft')).toBe(true);
    expect(dependsOnLayout('KeyM')).toBe(true);
    expect(dependsOnLayout('F9')).toBe(false);
    expect(dependsOnLayout('ControlLeft')).toBe(false);
    // What is inherited from Object is not a key.
    expect(dependsOnLayout('constructor')).toBe(false);
    expect(dependsOnLayout('toString')).toBe(false);
    expect(dependsOnLayout('__proto__')).toBe(false);
  });
});
