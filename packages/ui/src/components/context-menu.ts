import type { KeyboardEvent, MouseEvent } from 'react';

/**
 * The app's right click (docs/08, right-click menus).
 *
 * On a row (a person, a channel, a server, a message) it opens that thing's menu, the
 * same `MenuAtPoint` everywhere, where the click happened. With the keyboard, the menu key
 * or Shift+F10 open it from the focused row, below it.
 *
 * The browser's (or the desktop's) is respected where it serves better than ours:
 * - in a text field, to cut, copy, paste and correct;
 * - with selected text under the pointer, to copy it;
 * - on a link to another website, to copy its address or open it separately.
 */

/** The minimum of an element we need to look at (so it can be tested without a DOM). */
interface InspectableElement {
  closest: (selector: string) => unknown;
}

/** The minimum of the document's selection. */
interface InspectableSelection {
  readonly isCollapsed: boolean;
  toString: () => string;
  containsNode: (node: never, partial: boolean) => boolean;
}

const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

function isElement(target: unknown): target is InspectableElement {
  return (
    typeof target === 'object' &&
    target !== null &&
    typeof (target as Partial<InspectableElement>).closest === 'function'
  );
}

/** Whether a link leads out of the app: the ones inside (a channel, a server) are ours. */
function isExternalLink(link: unknown, origin: string): boolean {
  const href = (link as { href?: unknown } | null)?.href;
  if (typeof href !== 'string' || href === '') return false;
  try {
    return new URL(href, origin).origin !== origin;
  } catch {
    return false;
  }
}

/**
 * Whether the right click on `target` belongs to the browser and not to us. `selection`
 * and `origin` are passed so it can be tested; in the app they come from the document.
 */
export function shouldUseBrowserMenu(
  target: EventTarget | null,
  selection: InspectableSelection | null = typeof window === 'undefined'
    ? null
    : window.getSelection(),
  origin: string = typeof window === 'undefined' ? '' : window.location.origin,
): boolean {
  if (!isElement(target)) return false;
  // Marked by hand: something that has to keep the system's.
  if (target.closest('[data-native-menu]')) return true;
  if (target.closest(EDITABLE)) return true;
  if (isExternalLink(target.closest('a[href]'), origin)) return true;
  if (
    selection &&
    !selection.isCollapsed &&
    selection.toString().trim() !== '' &&
    selection.containsNode(target as never, true)
  ) {
    return true;
  }
  return false;
}

/** The menu key or Shift+F10: the keyboard's right click. */
export function isMenuKey(event: { readonly key: string; readonly shiftKey: boolean }): boolean {
  return event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10');
}

/**
 * The row whose menu is open carries `data-menu-open`, so it stays lit while choosing
 * (as on hover): that way you see whose menu it is. Only one at a time; the menu itself
 * removes it when it closes (`MenuAtPoint`).
 */
let markedRow: Element | null = null;

export function markRow(row: Element): void {
  if (markedRow && markedRow !== row) markedRow.removeAttribute('data-menu-open');
  markedRow = row;
  row.setAttribute('data-menu-open', '');
}

/** The row marked now, so the menu knows which one is its own. */
export function menuRow(): Element | null {
  return markedRow;
}

/** Removes the mark, if it still belongs to `row` (another menu may have marked its own). */
export function unmarkRow(row: Element | null): void {
  if (row === null || markedRow !== row) return;
  row.removeAttribute('data-menu-open');
  markedRow = null;
}

/**
 * What to put on a row so the right click (and its key) open its menu:
 * `<li {...onRightClick((x, y) => open(person, x, y))}>`.
 *
 * It stops propagation: a person inside a message opens the person's menu, not the menu
 * of the message containing it. If the row already has its own `onKeyDown`, it's passed as
 * `before` and called first.
 */
export function onRightClick<T extends HTMLElement = HTMLElement>(
  open: (x: number, y: number) => void,
  before?: (event: KeyboardEvent<T>) => void,
): {
  onContextMenu: (event: MouseEvent<T>) => void;
  onKeyDown: (event: KeyboardEvent<T>) => void;
} {
  return {
    onContextMenu: (event) => {
      if (event.defaultPrevented || shouldUseBrowserMenu(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      markRow(event.currentTarget);
      open(event.clientX, event.clientY);
    },
    onKeyDown: (event) => {
      before?.(event);
      if (event.defaultPrevented || !isMenuKey(event)) return;
      if (isElement(event.target) && event.target.closest(EDITABLE)) return;
      event.preventDefault();
      event.stopPropagation();
      const box = event.currentTarget.getBoundingClientRect();
      markRow(event.currentTarget);
      open(box.left + 8, box.bottom);
    },
  };
}
