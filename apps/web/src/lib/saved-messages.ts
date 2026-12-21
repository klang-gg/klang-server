/**
 * Saved messages on the client (docs/02, `saved_messages`; Klang 0.0.19).
 *
 * The ids, the list and how the gateway's events change them are @klang/client's, shared with
 * the phone (docs/19). Here, how the web confirms a change: a toast, and the API's reason (or
 * the offline sentence) when it says no.
 */
import { useToggleSavedMessage as useToggleInClient } from '@klang/client/saved-messages';
import { showToast } from '@klang/ui';

import { translate } from '../i18n/index.js';

import { ApiRequestError } from './api.js';

export {
  SAVED_MESSAGE_IDS_KEY,
  SAVED_MESSAGES_LIST_KEY,
  onSavedMessageAdd,
  onSavedMessageDeleted,
  onSavedMessageEdited,
  onSavedMessageRemove,
  onSavedMessagesReady,
  useIsMessageSaved,
  useSavedMessageIds,
  useSavedMessages,
} from '@klang/client/saved-messages';

/**
 * Saves or removes a message, at once (@klang/client), with a toast that confirms it or says
 * why it didn't work.
 */
export function useToggleSavedMessage() {
  return useToggleInClient({
    onDone: (save) => {
      showToast(
        save
          ? translate('saved.notices.saved', { ns: 'search' })
          : translate('saved.notices.removed', { ns: 'search' }),
      );
    },
    onFailed: (error) => {
      showToast(
        error instanceof ApiRequestError
          ? error.message
          : translate('saved.notices.offline', { ns: 'search' }),
        { kind: 'error' },
      );
    },
  });
}
