import { describe, expect, it } from 'vitest';

import {
  enterAction,
  tabAction,
  startsFilterKey,
  hasSomethingToSearch,
  moveSelection,
  highlightedOption,
  type EnterAction,
  type SearchDropdownState,
} from './search-keyboard.js';

const list = (changes: Partial<SearchDropdownState> = {}): SearchDropdownState => ({
  open: true,
  total: 6,
  picked: null,
  suggested: null,
  ...changes,
});

/** An Enter action, typed so that renaming its fields follows here too. */
const action = (expected: EnterAction) => expected;

describe('Enter in the search box', () => {
  it('with a chip and the field empty, it searches: it does not put the first filter', () => {
    expect(enterAction(list(), hasSomethingToSearch('', 1))).toEqual(action({ kind: 'search' }));
  });

  it('with ordinary text, it searches', () => {
    expect(enterAction(list(), hasSomethingToSearch('hola', 0))).toEqual(
      action({ kind: 'search' }),
    );
  });

  it('with everything empty, it does nothing but open', () => {
    expect(enterAction(list(), hasSomethingToSearch('   ', 0))).toEqual(action({ kind: 'open' }));
    expect(enterAction(list({ open: false }), false)).toEqual(action({ kind: 'open' }));
  });

  it('picks the option taken with the arrows', () => {
    expect(enterAction(list({ picked: 2 }), true)).toEqual(action({ kind: 'pick', index: 2 }));
    expect(enterAction(list({ picked: 0 }), false)).toEqual(action({ kind: 'pick', index: 0 }));
  });

  it('completes the half-written filter', () => {
    expect(enterAction(list({ suggested: 1 }), true)).toEqual(action({ kind: 'pick', index: 1 }));
  });

  it('what is picked with the arrows wins over the suggestion', () => {
    expect(enterAction(list({ suggested: 1, picked: 4 }), true)).toEqual(
      action({ kind: 'pick', index: 4 }),
    );
  });

  it('with the dropdown closed it searches even if something was highlighted', () => {
    expect(enterAction(list({ open: false, suggested: 0 }), true)).toEqual(
      action({ kind: 'search' }),
    );
  });

  it('without options, it searches (what is typed by hand is resolved when searching)', () => {
    expect(enterAction(list({ total: 0, suggested: 0 }), true)).toEqual(action({ kind: 'search' }));
  });
});

describe('the highlight and the arrows', () => {
  it('nothing highlighted by default', () => {
    expect(highlightedOption(list())).toBeNull();
  });

  it('a picked one that was left outside the list is adjusted to the last', () => {
    expect(highlightedOption(list({ total: 3, picked: 5 }))).toBe(2);
  });

  it('↓ with nothing goes to the first; ↑, to the last; and they wrap around', () => {
    expect(moveSelection(list(), 1)).toBe(0);
    expect(moveSelection(list(), -1)).toBe(5);
    expect(moveSelection(list({ picked: 5 }), 1)).toBe(0);
    expect(moveSelection(list({ picked: 0 }), -1)).toBe(5);
  });

  it('the arrows start from the suggestion', () => {
    expect(moveSelection(list({ suggested: 1 }), 1)).toBe(2);
    expect(moveSelection(list({ suggested: 1 }), -1)).toBe(0);
  });

  it('without options, nothing', () => {
    expect(moveSelection(list({ total: 0 }), 1)).toBeNull();
  });

  it('Tab completes the highlighted one, and without any lets it through', () => {
    expect(tabAction(list({ suggested: 0 }))).toBe(0);
    expect(tabAction(list({ picked: 3 }))).toBe(3);
    expect(tabAction(list())).toBeNull();
  });
});

describe('a word that starts a filter', () => {
  const keys = ['from', 'de', 'mentions', 'menciona', 'in', 'en', 'pinned', 'fijado'];

  it('from three letters, if the key is longer', () => {
    expect(startsFilterKey('fro', keys)).toBe(true);
    expect(startsFilterKey('Ment', keys)).toBe(true);
    expect(startsFilterKey('fij', keys)).toBe(true);
  });

  it('short or whole words search', () => {
    expect(startsFilterKey('me', keys)).toBe(false);
    expect(startsFilterKey('de', keys)).toBe(false);
    expect(startsFilterKey('in', keys)).toBe(false);
    expect(startsFilterKey('from', keys)).toBe(false);
    expect(startsFilterKey('hola', keys)).toBe(false);
  });
});
