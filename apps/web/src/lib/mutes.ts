/**
 * Muting a server, a DM, a group or a channel, for you (docs/03, muting; 18 October
 * 2026), as in Discord: 15 minutes, 1 hour, 8 hours, 24 hours or until you turn it back on.
 *
 * The logic (painted at once, saved in the account, its own echo ignored while in flight) is
 * @klang/client's, shared with the phone (docs/19). Here, how the web tells a failure: a notice
 * with what the API says or, if not, the menu's text.
 */
import {
  mute as muteInClient,
  receiveMuteUpdate,
  unmute as unmuteInClient,
} from '@klang/client/mutes';
import type { MuteScope, MuteDuration } from '@klang/shared';

import { translate } from '../i18n/index.js';

import { notifyFailure } from './menu-actions.js';

function onFailure(error: unknown): void {
  notifyFailure(error, translate('mute.failed', { ns: 'menus' }));
}

/** Mutes something for `durationSeconds` (null: until you turn it back on). */
export function mute(scope: MuteScope, id: string, durationSeconds: MuteDuration | null): void {
  muteInClient(scope, id, durationSeconds, onFailure);
}

/** Removes the mute. */
export function unmute(scope: MuteScope, id: string): void {
  unmuteInClient(scope, id, onFailure);
}

/** What arrives through the gateway: from another session, or the echo of a change of yours. */
export { receiveMuteUpdate };
