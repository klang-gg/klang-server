/**
 * Message search on the client (docs/00, docs/02, search).
 *
 * What's typed, its chips, what travels to the API, the state of each search and its results
 * are @klang/client's, shared with the phone (docs/19). Here, what's the web's: the language's
 * forms read with its `t` (the `search` namespace).
 */
// First: the client is configured (its storage, the API's address) before the search's store
// reads the "hide blocked" preference.
import './api.js';

import { languageFormsFrom, type LanguageForms } from '@klang/client/search';
import type { TFunction } from 'i18next';

export {
  FILTER_I18N_KEY,
  chipToEdit,
  chipValue,
  clearSearchHistory,
  closeSearch,
  contentTypeIn,
  hideSearchResults,
  isEmptyQuery,
  loadSearchHistory,
  openSearch,
  pinnedIn,
  queryAsText,
  relativeDateIn,
  searchParamsOf,
  searchTermsOf,
  setHideBlocked,
  setSearchSort,
  submitSearch,
  useSearch,
  usePlaceSearch,
  useSearchResults,
  type LanguageForms,
  type RelativeDate,
  type SearchChip,
  type SearchQuery,
} from '@klang/client/search';

/** The forms of `t`'s language. Cheap, but it's only rebuilt when the language changes. */
export function languageForms(t: TFunction<'search'>): LanguageForms {
  return languageFormsFrom((key) => t(key));
}
