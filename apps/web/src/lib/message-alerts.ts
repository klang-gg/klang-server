/**
 * What happens when a message reaches you: whether Klang's one sounds, whether a system
 * notification shows and, in the browser without permission, whether one was missed (to
 * invite to turn them on).
 *
 * It's pure, to test each case without a window or a gateway; whoever carries it out is
 * `notifyMessage` (desktop.ts), which gathers the current state (the window, the
 * address, your preferences, your status) and plays or notifies. Your preferences are decided
 * by packages/shared (`shouldPlayMessageSound`, `shouldNotify`): here only what belongs to this window
 * is added.
 */
import {
  shouldNotify,
  shouldPlayMessageSound,
  type Message,
  type MessageNotifyReason,
  type NotificationPreferences,
} from '@klang/shared';

export interface IncomingMessage {
  readonly channelId: string;
  readonly type: Message['type'];
  /** Whether you wrote it, from here or from another session of yours. */
  readonly mine: boolean;
  readonly reason: MessageNotifyReason;
}

export interface NotificationContext {
  readonly preferences: NotificationPreferences;
  readonly doNotDisturb: boolean;
  readonly deafened: boolean;
  /** Streamer mode hides the sounds. */
  readonly soundsHidden: boolean;
  /** The window (or the tab) is visible and focused. */
  readonly windowFocused: boolean;
  /** The conversation open in this window, or null. */
  readonly openChannelId: string | null;
  /** With several tabs, whether this is the one that sounds and notifies (tab-leader.ts). */
  readonly isTabLeader: boolean;
  /** Whether a system notification can show here: on desktop, yes; in the browser, with permission. */
  readonly canNotify: boolean;
}

export interface MessageAlert {
  readonly playSound: boolean;
  readonly notify: boolean;
  /** It would have notified, but the browser doesn't have permission yet: it can be invited. */
  readonly missed: boolean;
}

const NOTHING: MessageAlert = { playSound: false, notify: false, missed: false };

export function alertForMessage(message: IncomingMessage, now: NotificationContext): MessageAlert {
  // Your own doesn't notify, nor does the one that says a call has started (the call notifies),
  // nor a poll's end notice: it counts as unread but calls for nobody (docs/02, polls).
  if (
    message.mine ||
    message.type === 'call_started' ||
    message.type === 'poll_result' ||
    !now.isTabLeader
  ) {
    return NOTHING;
  }
  const sound = shouldPlayMessageSound(now.preferences, message.reason, {
    doNotDisturb: now.doNotDisturb,
    deafened: now.deafened,
    soundsHidden: now.soundsHidden,
    isViewing: now.windowFocused && now.openChannelId === message.channelId,
  });
  const wouldNotify = shouldNotify(now.preferences, message.reason, {
    windowFocused: now.windowFocused,
    doNotDisturb: now.doNotDisturb,
  });
  return {
    playSound: sound,
    notify: wouldNotify && now.canNotify,
    missed: wouldNotify && !now.canNotify,
  };
}
