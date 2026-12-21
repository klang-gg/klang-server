/**
 * What the keys do in the message search dropdown (docs/08).
 *
 * The rule, as in Discord: Enter searches. It only picks a dropdown option if one is
 * highlighted, and that happens in two cases: the person picked it with the arrows, or what
 * they're typing is a half-written filter (`fro`, `has:`, `from:an`) and the option completes
 * it. The filter list and the history, with an empty field or with ordinary text, highlight
 * nothing: an Enter there can't put a `from:` by surprise.
 *
 * Pure functions, without React, so they can be tested alone. Shared by the web and the phone
 * (docs/19): on the phone the keyboard's search key is the Enter, and nothing is picked with arrows.
 */
import { normalizeSearchText } from '@klang/shared';

export interface SearchDropdownState {
  readonly open: boolean;
  /** How many options it shows now. */
  readonly total: number;
  /** The one picked with the arrows; null if they haven't been touched since the text changed. */
  readonly picked: number | null;
  /** The one that completes what's being typed; null if what's typed isn't a filter. */
  readonly suggested: number | null;
}

/** The lit option: the one picked by hand or, if not, the one that completes. Null if none. */
export function highlightedOption(state: SearchDropdownState): number | null {
  if (!state.open || state.total === 0) return null;
  const index = state.picked ?? state.suggested;
  if (index === null || index < 0) return null;
  return Math.min(index, state.total - 1);
}

export type EnterAction =
  | { readonly kind: 'pick'; readonly index: number }
  | { readonly kind: 'search' }
  | { readonly kind: 'open' };

/**
 * Enter picks the highlighted one if there is one; if not, it searches whatever there is (text
 * or chips); and with everything empty it only opens the dropdown.
 */
export function enterAction(state: SearchDropdownState, hasSomething: boolean): EnterAction {
  const index = highlightedOption(state);
  if (index !== null) return { kind: 'pick', index };
  return hasSomething ? { kind: 'search' } : { kind: 'open' };
}

/** Tab completes the highlighted one; without any, Tab does its own thing (move to the next). */
export function tabAction(state: SearchDropdownState): number | null {
  return highlightedOption(state);
}

/**
 * Where the arrows lead: from the highlighted one, one step, wrapping around. With none
 * highlighted, ↓ goes to the first and ↑ to the last.
 */
export function moveSelection(state: SearchDropdownState, step: 1 | -1): number | null {
  if (state.total === 0) return null;
  const from = highlightedOption({ ...state, open: true });
  if (from === null) return step === 1 ? 0 : state.total - 1;
  return (from + step + state.total) % state.total;
}

/** There's something to search: text or some chip. */
export function hasSomethingToSearch(text: string, chips: number): boolean {
  return text.trim() !== '' || chips > 0;
}

/**
 * Whether the half-written word is the start of a filter key, to highlight the filter that
 * completes it. It needs at least three letters and the key to be longer: `me`, `de` or `in`
 * are ordinary words, and Enter after them has to search.
 */
export function startsFilterKey(word: string, keys: readonly string[]): boolean {
  const written = normalizeSearchText(word);
  if (written.length < 3 || written.includes(':')) return false;
  return keys.some((key) => {
    const form = normalizeSearchText(key);
    return form.length > written.length && form.startsWith(written);
  });
}
