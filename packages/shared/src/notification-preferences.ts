/**
 * Your notifications (docs/02, `notification_preferences`; Settings › Notifications,
 * October 2026), in two blocks that don't mix:
 *
 *  - **In Klang** (`bell*`): what goes into the bell. The API enforces it, by not creating
 *    the notification of a type that's off (so it isn't counted nor sent over the gateway).
 *  - **Sound and notifications** (`desktop*`): what tells you someone wrote to you when
 *    you're not looking: Klang's message sound and the system notifications, the desktop
 *    app's and, since 18 October 2026, the browser's. The prefix comes from when there were
 *    only desktop ones, and it stays: it's what's stored. The client decides.
 *
 * What's stored (in the account, so it applies on all your devices) and the decisions,
 * pure, to test them without a window or gateway. The keys are flat on purpose: the API
 * merges a change into what's stored with jsonb's `||`, which doesn't look inside objects.
 */
import { z } from 'zod';

import type { NotificationLevel } from './notification-level.js';
import type { NotificationType } from './notifications.js';

/** What someone who hasn't touched anything has: everything as before there were settings, and more. */
export const DEFAULT_NOTIFICATION_PREFERENCES = {
  // --- In Klang: the bell ---
  /** You're mentioned (`@you`). */
  bellMentions: true,
  /** Someone replies to a message of yours. */
  bellReplies: true,
  /** Someone sends you a friend request. */
  bellFriendRequests: true,
  /** Someone accepts the one you sent. */
  bellFriendAccepts: true,

  // --- Sound and notifications: what tells you outside the conversation you're looking at ---
  /** The system notifications' master switch. It doesn't turn off the sound. */
  desktopEnabled: true,
  /**
   * "Sound for new messages" (since 18 October 2026): Klang's message sound, also with
   * the app in front if you're looking at another conversation (`shouldPlayMessageSound`). It used
   * to be the system sound on the notification: whoever turned it off didn't want their
   * notifications to make noise, and so it remains. A message's system notification now
   * always comes silent (Klang's already sounds); a friend request's sounds with the
   * system's only with this on. The call has its own ringtone (Settings › Voice).
   */
  desktopSound: true,
  desktopDirectMessages: true,
  /** Who direct messages notify you from: anyone or only your friends. */
  desktopDirectMessagesFrom: 'everyone',
  desktopGroups: true,
  /** In a server, when you're mentioned yourself. */
  desktopMentions: true,
  /** In a server, `@everyone` and the roles you have. */
  desktopEveryoneAndRoles: true,
  desktopFriendRequests: true,
  desktopCalls: true,
  /**
   * You're called with the window minimised or in the tray: it opens and comes to the
   * front. It isn't a notification, it's the window: it's separate from the master switch.
   */
  desktopCallsBringToFront: true,

  // --- The phone (docs/19, M2; Klang 0.0.32) ---
  /**
   * A phone's notification carries the message's text ("Ana in #general" and what she wrote).
   * Off, only who and where ("Ana mentioned you in #general"): with it on, the text goes through
   * Apple or Google to reach the phone. What notifies on the phone is decided by the same keys
   * as above (`wantsToKnow`), not by `desktopEnabled` nor `desktopSound`: the phone's switch
   * and sound are the system's.
   */
  pushMessageText: true,
} as const;

export const dmNotificationsFromSchema = z.enum(['everyone', 'friends']);
export type DmNotificationsFrom = z.infer<typeof dmNotificationsFromSchema>;

const P = DEFAULT_NOTIFICATION_PREFERENCES;

/**
 * On reading (from the database, the `READY` or `USER_SETTINGS_UPDATE`): whatever is
 * missing or invalid stays at its default. The column starts as `{}` and a new key
 * doesn't force any migration.
 */
export const notificationPreferencesSchema = z.object({
  bellMentions: z.boolean().catch(P.bellMentions),
  bellReplies: z.boolean().catch(P.bellReplies),
  bellFriendRequests: z.boolean().catch(P.bellFriendRequests),
  bellFriendAccepts: z.boolean().catch(P.bellFriendAccepts),
  desktopEnabled: z.boolean().catch(P.desktopEnabled),
  desktopSound: z.boolean().catch(P.desktopSound),
  desktopDirectMessages: z.boolean().catch(P.desktopDirectMessages),
  desktopDirectMessagesFrom: dmNotificationsFromSchema.catch(P.desktopDirectMessagesFrom),
  desktopGroups: z.boolean().catch(P.desktopGroups),
  desktopMentions: z.boolean().catch(P.desktopMentions),
  desktopEveryoneAndRoles: z.boolean().catch(P.desktopEveryoneAndRoles),
  desktopFriendRequests: z.boolean().catch(P.desktopFriendRequests),
  desktopCalls: z.boolean().catch(P.desktopCalls),
  desktopCallsBringToFront: z.boolean().catch(P.desktopCallsBringToFront),
  pushMessageText: z.boolean().catch(P.pushMessageText),
});
export type NotificationPreferences = z.infer<typeof notificationPreferencesSchema>;

/** On changing (`PATCH /users/@me/settings`): only what's sent, and valid. */
export const notificationPreferencesPatchSchema = z
  .object({
    bellMentions: z.boolean(),
    bellReplies: z.boolean(),
    bellFriendRequests: z.boolean(),
    bellFriendAccepts: z.boolean(),
    desktopEnabled: z.boolean(),
    desktopSound: z.boolean(),
    desktopDirectMessages: z.boolean(),
    desktopDirectMessagesFrom: dmNotificationsFromSchema,
    desktopGroups: z.boolean(),
    desktopMentions: z.boolean(),
    desktopEveryoneAndRoles: z.boolean(),
    desktopFriendRequests: z.boolean(),
    desktopCalls: z.boolean(),
    desktopCallsBringToFront: z.boolean(),
    pushMessageText: z.boolean(),
  })
  .partial();
export type NotificationPreferencesPatch = z.infer<typeof notificationPreferencesPatchSchema>;

/** The preferences from anything stored: it never fails. */
export function readNotificationPreferences(stored: unknown): NotificationPreferences {
  const obj = typeof stored === 'object' && stored !== null && !Array.isArray(stored) ? stored : {};
  return notificationPreferencesSchema.parse(obj);
}

// --- In Klang: the bell ---

/**
 * Whether a notification of this type goes into your bell. Staff warnings and what happens
 * with your reports always arrive: they're not noise, they're your account.
 */
export function showsInNotifications(
  prefs: NotificationPreferences,
  type: NotificationType,
): boolean {
  switch (type) {
    case 'mention':
      return prefs.bellMentions;
    case 'reply':
      return prefs.bellReplies;
    case 'friend_request':
      return prefs.bellFriendRequests;
    case 'friend_accept':
      return prefs.bellFriendAccepts;
    case 'warning':
    case 'report_update':
    case 'decision':
    case 'bot_beta_request':
      return true;
  }
}

// --- Sound and notifications ---

/** What happens and could notify. */
export type NotifyReason =
  | ({ readonly type: 'directMessage'; readonly fromFriend: boolean } & MutedInfo)
  | ({ readonly type: 'group' } & MutedInfo)
  /** In a server. A message can mention you and `@everyone` at the same time. */
  | {
      readonly type: 'server';
      readonly directMention: boolean;
      /** `@everyone` or a role you have. */
      readonly generalMention: boolean;
      /**
       * Whether the general part is, partly, a role of yours: while muted it still counts,
       * like your name (`mentionClaimsYou`, silencios.ts). Without saying so, no.
       */
      readonly roleMention?: boolean;
      /**
       * The server, the channel, its category or (in a thread) its channel are muted
       * (docs/03, muting).
       */
      readonly muted?: boolean;
      /**
       * Your notification level in that server for this message (docs/02, notification
       * level; `levelForMessage`). Without it, `mentions`: what Klang always did.
       */
      readonly level?: NotificationLevel;
    }
  | { readonly type: 'friendRequest' }
  | { readonly type: 'call' };

/**
 * A muted DM or group (docs/03, muting): only a message that mentions you by name
 * claims you.
 */
interface MutedInfo {
  readonly muted?: boolean;
  readonly directMention?: boolean;
}

export interface NotifyContext {
  /** The window is in front and focused: you're seeing it, no need to notify. */
  readonly windowFocused: boolean;
  /** Your status is "Do not disturb": no notifications and no window to the front (like Discord). */
  readonly doNotDisturb: boolean;
}

/**
 * Whether you want to know about this, be it with the sound or with a system notification:
 * "Notify me about" and "Direct messages from" apply to both (like in Discord, what doesn't
 * notify doesn't sound either).
 */
export function wantsToKnow(prefs: NotificationPreferences, reason: NotifyReason): boolean {
  switch (reason.type) {
    case 'directMessage':
      return (
        prefs.desktopDirectMessages &&
        (prefs.desktopDirectMessagesFrom === 'everyone' || reason.fromFriend) &&
        claimsWhileMuted(reason)
      );
    case 'group':
      return prefs.desktopGroups && claimsWhileMuted(reason);
    case 'server':
      // "Nothing": not even what mentions you (it still adds to your counters and your bell).
      if (reason.level === 'nothing') return false;
      // "All messages": every message, outside a mute. Inside one, the mute wins and only
      // what's for you calls, as with "only mentions".
      if (reason.level === 'all' && reason.muted !== true) return true;
      // While muted, `@everyone` claims nothing; your name and your roles, yes.
      return (
        (reason.directMention && prefs.desktopMentions) ||
        ((reason.muted === true ? reason.roleMention === true : reason.generalMention) &&
          prefs.desktopEveryoneAndRoles)
      );
    case 'friendRequest':
      return prefs.desktopFriendRequests;
    case 'call':
      return prefs.desktopCalls;
  }
}

/** Outside a mute, everything; inside, only what mentions you by name. */
function claimsWhileMuted(reason: MutedInfo): boolean {
  return reason.muted !== true || reason.directMention === true;
}

/** Whether a system notification pops up. */
export function shouldNotify(
  prefs: NotificationPreferences,
  reason: NotifyReason,
  ctx: NotifyContext,
): boolean {
  if (!prefs.desktopEnabled || ctx.doNotDisturb || ctx.windowFocused) {
    return false;
  }
  return wantsToKnow(prefs, reason);
}

/** What arrives as a message: the only thing with its own sound. */
export type MessageNotifyReason = Extract<
  NotifyReason,
  { type: 'directMessage' | 'group' | 'server' }
>;

export interface SoundContext {
  /** Your status is "Do not disturb": nothing sounds, as nothing notifies. */
  readonly doNotDisturb: boolean;
  /** You've deafened yourself (or a moderator has): you've asked to hear nothing. */
  readonly deafened: boolean;
  /** Streamer mode hides the sounds: they'd be heard on the stream (docs/00). */
  readonly soundsHidden: boolean;
  /**
   * The message's conversation is open and the window in front: you're watching it
   * arrive. In front but on another conversation, it does sound (like in Discord).
   */
  readonly isViewing: boolean;
}

/**
 * Whether Klang's message sound plays. It doesn't look at the system notifications' switch
 * nor whether the window is in front: it also sounds inside the app, which is exactly when
 * no notification pops up. Your own (from this session or another) doesn't get here.
 */
export function shouldPlayMessageSound(
  prefs: NotificationPreferences,
  reason: MessageNotifyReason,
  ctx: SoundContext,
): boolean {
  if (
    !prefs.desktopSound ||
    ctx.doNotDisturb ||
    ctx.deafened ||
    ctx.soundsHidden ||
    ctx.isViewing
  ) {
    return false;
  }
  return wantsToKnow(prefs, reason);
}

/** Whether an incoming call brings the window to the front. It's separate from notifications. */
export function shouldBringToFront(prefs: NotificationPreferences, ctx: NotifyContext): boolean {
  return prefs.desktopCallsBringToFront && !ctx.doNotDisturb && !ctx.windowFocused;
}
