/**
 * Pinning a DM or a group at the top of the list, for you (docs/03, pinned conversations;
 * 19 October 2026), as in Telegram or WhatsApp.
 *
 * The logic (painted at once, saved in the account, its own echo ignored while in flight, the
 * cap checked before asking) is @klang/client's, shared with the phone (docs/19). Here, how the
 * web tells a failure: a notice with what the API says or, if not, the menu's text.
 */
import {
  pinConversation as pinConversationInClient,
  receiveConversationPin,
  unpinConversation as unpinConversationInClient,
} from '@klang/client/pinned-conversations';
import { ErrorCode } from '@klang/shared';
import { showToast } from '@klang/ui';

import { errorMessage } from '../i18n/errors.js';
import { translate } from '../i18n/index.js';

import { notifyFailure } from './menu-actions.js';

/** Pins the conversation at the top of the list; with the cap reached, it only says so. */
export function pinConversation(guildId: string): void {
  pinConversationInClient(guildId, {
    onLimit: () => {
      showToast(errorMessage(ErrorCode.CONVERSATION_PINS_LIMIT_REACHED), { kind: 'error' });
    },
    onFailure: (error) => {
      notifyFailure(error, translate('conversation.pinFailed', { ns: 'menus' }));
    },
  });
}

/** Unpins it: it goes back to its place by activity. */
export function unpinConversation(guildId: string): void {
  unpinConversationInClient(guildId, (error) => {
    notifyFailure(error, translate('conversation.unpinFailed', { ns: 'menus' }));
  });
}

/** What arrives through the gateway: from another session, or the echo of a change of yours. */
export { receiveConversationPin };
