import { describe, expect, it } from 'vitest';

import { shouldUseBrowserMenu, isMenuKey } from './context-menu.js';

const ORIGIN = 'https://klang.gg';

/** A fake element: says which selectors it has above it (and itself). */
function element(above: Record<string, unknown> = {}) {
  return {
    closest: (selector: string) => above[selector] ?? null,
  } as unknown as EventTarget;
}

const NO_SELECTION = {
  isCollapsed: true,
  toString: () => '',
  containsNode: () => false,
};

function selection(text: string, contains: boolean) {
  return { isCollapsed: false, toString: () => text, containsNode: () => contains };
}

describe('shouldUseBrowserMenu', () => {
  it('any row opens ours', () => {
    expect(shouldUseBrowserMenu(element(), NO_SELECTION, ORIGIN)).toBe(false);
  });

  it("a text field keeps the system's (cut, copy, paste)", () => {
    const field = element({
      'input, textarea, select, [contenteditable]:not([contenteditable="false"])': {},
    });
    expect(shouldUseBrowserMenu(field, NO_SELECTION, ORIGIN)).toBe(true);
  });

  it('what is marked by hand with data-native-menu, too', () => {
    expect(shouldUseBrowserMenu(element({ '[data-native-menu]': {} }), NO_SELECTION, ORIGIN)).toBe(
      true,
    );
  });

  it("a link to another website is the browser's; one in the app (a channel), ours", () => {
    const outside = element({ 'a[href]': { href: 'https://ejemplo.com/algo' } });
    const inside = element({ 'a[href]': { href: 'https://klang.gg/servers/1/2' } });
    expect(shouldUseBrowserMenu(outside, NO_SELECTION, ORIGIN)).toBe(true);
    expect(shouldUseBrowserMenu(inside, NO_SELECTION, ORIGIN)).toBe(false);
  });

  it("with selected text under the pointer, the browser's, to copy it", () => {
    expect(shouldUseBrowserMenu(element(), selection('hola', true), ORIGIN)).toBe(true);
    // Selected somewhere else, or only spaces: ours.
    expect(shouldUseBrowserMenu(element(), selection('hola', false), ORIGIN)).toBe(false);
    expect(shouldUseBrowserMenu(element(), selection('  ', true), ORIGIN)).toBe(false);
  });

  it('without an element (the document), ours does not open', () => {
    expect(shouldUseBrowserMenu(null, NO_SELECTION, ORIGIN)).toBe(false);
  });
});

describe('isMenuKey', () => {
  it('the menu key and Shift+F10, nothing else', () => {
    expect(isMenuKey({ key: 'ContextMenu', shiftKey: false })).toBe(true);
    expect(isMenuKey({ key: 'F10', shiftKey: true })).toBe(true);
    expect(isMenuKey({ key: 'F10', shiftKey: false })).toBe(false);
    expect(isMenuKey({ key: 'Enter', shiftKey: true })).toBe(false);
  });
});
