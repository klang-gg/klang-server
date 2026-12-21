/**
 * Your notification level in a server (docs/03, notification level; Klang 0.0.24): every
 * message, only mentions or nothing, as in Discord.
 *
 * The logic (painted at once, saved in the account, its own echo ignored while in flight) is
 * @klang/client's, shared with the phone (docs/19). Here, how the web tells a failure: a notice
 * with what the API says or, if not, the menu's text.
 */
import {
  receiveNotificationLevelUpdate,
  setNotificationLevel as setNotificationLevelInClient,
} from '@klang/client/notification-levels';
import type { NotificationLevel } from '@klang/shared';

import { translate } from '../i18n/index.js';

import { notifyFailure } from './menu-actions.js';

/** Sets your level in a server. */
export function setNotificationLevel(guildId: string, level: NotificationLevel): void {
  setNotificationLevelInClient(guildId, level, (error) => {
    notifyFailure(error, translate('notificationLevel.failed', { ns: 'menus' }));
  });
}

/** What arrives through the gateway: from another session, or the echo of a change of yours. */
export { receiveNotificationLevelUpdate };
