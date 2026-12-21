/**
 * What the web does differently when it runs in the desktop app (docs/01).
 *
 * Everything goes through `platform` (packages/shared): in the browser there's no bridge.
 * Here live the system notifications (with your preferences from Settings › Notifications;
 * the decision, in packages/shared/src/notification-preferences.ts), which since
 * 18 October 2026 also show in the browser if permission has been granted
 * (browser-notifications.ts); Klang's message sound, which plays in both; the taskbar number
 * and the new-version notice. The global key lives with the rest of voice (lib/voice.ts) and
 * the screen picker, in components/desktop.tsx.
 */
import {
  isMuted,
  notificationLevelOf,
  pendingAttention,
  useGatewayStore,
} from '@klang/client/gateway-store';
import {
  shouldNotify,
  shouldBringToFront,
  welcomePhrase,
  readNotificationPreferences,
  platform,
  isMutedNow,
  levelForMessage,
  type NotifyContext,
  type UpdateStatus,
  type Message,
  type MessageNotifyReason,
  type NotificationPreferences,
  type Relationship,
  type Server,
} from '@klang/shared';
import { useEffect, useRef } from 'react';
import { create } from 'zustand';

import { translate } from '../i18n/index.js';

import { onNotificationMissed, notificationsAllowed } from './browser-notifications.js';
import { withReadableChannels } from './channel-mentions.js';
import { alertForMessage } from './message-alerts.js';
import { componentsText } from './message-components.js';
import { jumpToMessage } from './notifications.js';
import { playMessageSound } from './sounds.js';
import { streamerHides } from './streamer-mode.js';
import { openConversationId, isTabLeader, isWindowFocused } from './tab-leader.js';
import { plainMessageText } from './timestamps.js';
import { richEmbedSummary, senderAvatar, senderName } from './webhooks.js';

const desktop = platform.desktop();

// --- Going to a conversation from outside React (when clicking a notification) ---

/** A conversation, or `friends`: the friends list, with the requests. */
type Destination = { readonly guildId: string | null; readonly channelId: string } | 'friends';
type Navigate = (destination: Destination) => void;
let navigate: Navigate | null = null;

/** The shell registers how to navigate; this module doesn't know the router. */
export function registerNavigation(fn: Navigate): () => void {
  navigate = fn;
  return () => {
    if (navigate === fn) navigate = null;
  };
}

// --- System notifications ---

/** Yours (Settings › Notifications, docs/02), with defaults for whatever is missing. */
function preferences(): NotificationPreferences {
  return readNotificationPreferences(useGatewayStore.getState().settings?.notificationPreferences);
}

/**
 * Whether you're looking at the window and whether you have "Do not disturb". Null if no
 * notification can show here: in the browser without permission, or in a tab that isn't the
 * notifying one.
 */
function context(): NotifyContext | null {
  if (!notificationsAllowed() || !isTabLeader()) return null;
  return {
    windowFocused: isWindowFocused(),
    doNotDisturb: useGatewayStore.getState().user?.status === 'dnd',
  };
}

/**
 * Whether you're deafened, by yourself or by a moderator. Voice knows it (voice.ts), and it
 * registers itself when loaded: importing it from here would go round in a circle (voice
 * imports the gateway, and the gateway, this).
 */
let deafened: () => boolean = () => false;
export function registerDeafened(fn: () => boolean): void {
  deafened = fn;
}

const NOTHING = (): void => undefined;

/**
 * Shows a system notification and returns how to remove it. On desktop, the first time it
 * asks for permission; in the browser never (asking without a gesture blocks it): without
 * permission, nothing. Clicking it brings the window (or the tab) and runs `onClick`. The
 * system sound plays if you have it on, unless `silent` is asked for.
 */
function notify(title: string, options: NotificationOptions, onClick: () => void): () => void {
  if (typeof Notification === 'undefined' || Notification.permission === 'denied') return NOTHING;
  if (!desktop && Notification.permission !== 'granted') return NOTHING;
  let notification: Notification | null = null;
  let removed = false;
  const show = (): void => {
    if (removed) return;
    // In streamer mode, without sound if it hides it (docs/00): it would be heard on stream.
    const silent = !preferences().desktopSound || streamerHides('sounds');
    const created = new Notification(title, { silent, ...options });
    created.onclick = () => {
      if (desktop) desktop.focus();
      else {
        // The browser doesn't remove it by itself when clicked, and `focus` brings the tab forward.
        window.focus();
        created.close();
      }
      onClick();
    };
    notification = created;
  };
  if (Notification.permission === 'granted') show();
  else
    void Notification.requestPermission().then((permission) => {
      if (permission === 'granted') show();
    });
  return () => {
    removed = true;
    notification?.close();
  };
}

/** Readable text: `<@id>` to `@name` where known, and attachments without text, said. */
function body(message: Message): string {
  // A pin notice has no text: it says what happened.
  if (message.type === 'pin') {
    return translate('desktop.pinnedAMessage', { ns: 'people' });
  }
  // The welcome doesn't either: its sentence, the one it got, in the reader's language.
  if (message.type === 'member_join') {
    return translate(`welcome.phrases.${String(welcomePhrase(message.welcome)) as '0'}`, {
      ns: 'chat',
      name: message.author?.displayName ?? translate('welcome.someone', { ns: 'chat' }),
    }).replaceAll(/<\/?nombre>/g, '');
  }
  // A role panel doesn't either: its title.
  if (message.rolePanel) {
    return translate('rolePanel.inline', { ns: 'chat', title: message.rolePanel.title });
  }
  // Nor a tickets one.
  if (message.ticketPanel) {
    return translate('ticketPanel.inline', {
      ns: 'chat',
      title: message.ticketPanel.title,
    });
  }
  // What happens in a ticket, in its sentence: "Bea claimed the ticket".
  if (message.ticketEvent) {
    const someone = translate('ticket.someone', { ns: 'chat' });
    const { userId } = message.ticketEvent;
    const member =
      userId == null ? undefined : useGatewayStore.getState().members[message.guildId]?.[userId];
    return translate(`ticket.lines.${message.ticketEvent.action}` as 'ticket.lines.opened', {
      ns: 'chat',
      name: message.author?.displayName ?? someone,
      person: member ? (member.nickname ?? member.user.displayName) : someone,
    }).replaceAll(/<\/?[a-z]+>/g, '');
  }
  // A poll has no text: its question.
  if (message.poll) {
    return translate('poll.inline', { ns: 'chat', question: message.poll.question });
  }
  const me = useGatewayStore.getState().user;
  // With functions and not with the text: a `$` in a translation isn't read as a pattern.
  const someone = translate('system.someoneMention', { ns: 'notifications' });
  const role = translate('system.roleMention', { ns: 'notifications' });
  const channel = translate('system.channel', { ns: 'notifications' });
  // A visible channel, by its name; one that isn't, plain "channel".
  // A bot's v2 message has no text of its own: its text displays' (0.0.27).
  const source = message.content.trim() === '' ? (componentsText(message) ?? '') : message.content;
  const text = withReadableChannels(plainMessageText(source), channel)
    .replaceAll(/<@(\d+)>/g, (_, id: string) => (id === me?.id ? `@${me.displayName}` : someone))
    .replaceAll(/<@&\d+>/g, () => role)
    .trim();
  if (text !== '') return text.length > 180 ? `${text.slice(0, 180)}…` : text;
  // A webhook's message without text: its first embed's title (docs/02, `RichEmbed`).
  const embed = richEmbedSummary(message);
  if (embed !== null) return embed.length > 180 ? `${embed.slice(0, 180)}…` : embed;
  return message.attachments.length > 0 ? translate('system.file', { ns: 'notifications' }) : '';
}

/**
 * What a message notifies about: a DM (and whether it's from a friend), a group or a server,
 * and whether it arrives muted (docs/03, muting): there only what mentions you or one of
 * your roles calls for you. In a server, with your notification level there (Klang 0.0.24).
 */
function messageReason(message: Message, server: Server | undefined): MessageNotifyReason {
  const state = useGatewayStore.getState();
  const me = state.user?.id;
  const directMention = me !== undefined && message.mentionUserIds.includes(me);
  if (server) {
    const myRoles = server.me.roleIds;
    const roleMention = message.mentionRoleIds.some((id) => myRoles.includes(id));
    return {
      type: 'server',
      directMention,
      generalMention: message.mentionsEveryone || roleMention,
      roleMention,
      muted: isMuted(state, server.id, message.channelId),
      level: levelForMessage(notificationLevelOf(state, server.id), message.type),
    };
  }
  const conversation = state.privateChannels.find((c) => c.channelId === message.channelId);
  const muted = isMutedNow(state.mutedGuilds[message.guildId]);
  if (conversation?.type === 'group') {
    return { type: 'group', muted, directMention };
  }
  const author = message.author?.id;
  return {
    type: 'directMessage',
    fromFriend: state.relationships.some((r) => r.user.id === author && r.type === 'friend'),
    muted,
    directMention,
  };
}

/**
 * What's done when a message arrives is done after painting it: neither the sound (the first
 * one is synthesized, 5 to 25 ms) nor the notification can delay the message on screen
 * (perceived speed comes first). With the tab hidden there are no frames to wait for. And a minimized
 * window can stay `visible` without painting (Electron on Linux): the frame never comes,
 * so it isn't waited for longer than 100 ms, or the notification wouldn't go out.
 */
function afterPaint(fn: () => void): void {
  if (document.visibilityState === 'hidden') {
    setTimeout(fn, 0);
    return;
  }
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    setTimeout(fn, 0);
  };
  requestAnimationFrame(run);
  setTimeout(run, 100);
}

/** A message that arrives (MESSAGE_CREATE): it sounds, notifies or nothing, after painting it. */
export function notifyMessage(message: Message, server: Server | undefined, mine: boolean): void {
  // A poll's end notice neither sounds nor notifies (docs/02, polls): `alertForMessage` says so
  // too, but this way it isn't even scheduled.
  if (mine || message.type === 'call_started' || message.type === 'poll_result') return;
  afterPaint(() => {
    notifyMessageNow(message, server, mine);
  });
}

/**
 * A message that reaches you (the decision, in message-alerts.ts):
 *
 *  - Klang's sound plays if your preferences say so (`shouldPlayMessageSound`), also with the
 *    window in front if you're in another conversation;
 *  - with the window in the background (minimized, hidden in the tray, behind or in another
 *    tab), a system notification shows if they say so (`shouldNotify`). Silently: Klang's sound
 *    already plays, or you turned it off and don't want anything to sound.
 *
 * The one that says a call has started, no: the call notifies by itself.
 */
function notifyMessageNow(message: Message, server: Server | undefined, mine: boolean): void {
  const reason = messageReason(message, server);
  const what = alertForMessage(
    { channelId: message.channelId, type: message.type, mine, reason },
    {
      preferences: preferences(),
      doNotDisturb: useGatewayStore.getState().user?.status === 'dnd',
      deafened: deafened(),
      soundsHidden: streamerHides('sounds'),
      windowFocused: isWindowFocused(),
      openChannelId: openConversationId(),
      isTabLeader: isTabLeader(),
      canNotify: notificationsAllowed(),
    },
  );
  if (what.playSound) playMessageSound();
  if (what.missed) onNotificationMissed();
  if (!what.notify) return;

  // A webhook's message, with the name it was published with (docs/02, incoming webhooks).
  const author = senderName(message, translate('system.someone', { ns: 'notifications' }));
  const face = senderAvatar(message).src;
  const channel = server?.channels.find((c) => c.id === message.channelId);
  const title = server
    ? translate('system.titleInServer', {
        ns: 'notifications',
        author,
        // With its hash if it's a text one; a voice channel's chat, without it (docs/05).
        channel: channel ? (channel.type === 'voice' ? channel.name : `#${channel.name}`) : '',
        server: server.name,
      })
    : author;

  const remove = notify(
    title,
    {
      // In streamer mode, who and where, but not what (docs/00).
      body: streamerHides('notifications')
        ? translate('system.hiddenMessage', { ns: 'notifications' })
        : body(message),
      silent: true,
      // One per conversation: the new one replaces the previous one instead of stacking.
      tag: message.channelId,
      ...(face ? { icon: face } : {}),
    },
    () => {
      jumpToMessage(message.channelId, message.id);
      navigate?.({ guildId: server ? message.guildId : null, channelId: message.channelId });
    },
  );
  // This one has already replaced this conversation's previous one (`tag`).
  messageNotifications.delete(message.channelId);
  messageNotifications.set(message.channelId, { messageId: message.id, remove });
  if (messageNotifications.size > REMEMBERED_NOTIFICATIONS) {
    const oldest = messageNotifications.keys().next().value;
    if (oldest !== undefined) messageNotifications.delete(oldest);
  }
}

/**
 * The last system notification of each conversation (one per `tag`) and how to remove it: if
 * you read it in another session of yours (`MESSAGE_ACK`), it stops calling for you here too.
 * At most those of the last conversations that notified; one already closed by hand is no
 * bother.
 */
const REMEMBERED_NOTIFICATIONS = 50;
const messageNotifications = new Map<
  string,
  { readonly messageId: string; readonly remove: () => void }
>();

/** Removes a conversation's system notification if you've already read up to its message. */
export function removeReadNotification(channelId: string, messageId: string): void {
  const notification = messageNotifications.get(channelId);
  if (!notification || BigInt(notification.messageId) > BigInt(messageId)) return;
  messageNotifications.delete(channelId);
  notification.remove();
}

/**
 * Someone has sent you a friend request (`RELATIONSHIP_ADD` with `pending_incoming`). It goes
 * by the relationship and not by the bell: turning off the bell doesn't turn this off, and
 * vice versa.
 */
export function notifyFriendRequest(relationship: Relationship): void {
  const now = context();
  if (!now || relationship.type !== 'pending_incoming') return;
  if (!shouldNotify(preferences(), { type: 'friendRequest' }, now)) return;
  notify(
    relationship.user.displayName,
    {
      body: translate('system.request', { ns: 'notifications' }),
      tag: `friend-request:${relationship.user.id}`,
      ...(relationship.user.avatarUrl ? { icon: relationship.user.avatarUrl } : {}),
    },
    () => {
      navigate?.('friends');
    },
  );
}

/** What a call's notification says: the same as the in-app one. */
export interface RingingCall {
  readonly channelId: string;
  readonly titulo: string;
  readonly body: string;
  readonly icon: string | null;
}

/**
 * You're being called (docs/01, notifications): with the window minimized, in the tray or
 * behind, it brings it to the front if you have that on (only on desktop: a tab can't) and
 * notifies with a system one that takes you to the call. Nothing with "Do not disturb". Returns
 * how to remove the notification.
 */
function notifyCall(call: RingingCall): () => void {
  const now = context();
  if (!now) return NOTHING;
  const mine = preferences();
  if (desktop && shouldBringToFront(mine, now)) {
    // Versions before 0.0.11 don't know how: at least, bring it out of the tray.
    if (desktop.bringToFront) desktop.bringToFront();
    else desktop.focus();
  }
  if (!shouldNotify(mine, { type: 'call' }, now)) return NOTHING;
  return notify(
    call.titulo,
    {
      body: call.body,
      tag: `call:${call.channelId}`,
      // Klang's ringtone already plays (or you removed it in Settings › Voice).
      silent: true,
      requireInteraction: true,
      ...(call.icon ? { icon: call.icon } : {}),
    },
    () => {
      navigate?.({ guildId: null, channelId: call.channelId });
    },
  );
}

/**
 * The call ringing for you now, or null. It notifies once per call, when it starts ringing,
 * and removes the notification when it stops ringing (you accept, decline, they hang up or the
 * 45 s pass). The texts are read when notifying: someone changing their name while it rings
 * doesn't notify again.
 */
export function useCallNotification(call: RingingCall | null): void {
  const latest = useRef(call);
  latest.current = call;
  const channelId = call?.channelId ?? null;
  useEffect(() => {
    if (channelId === null || latest.current === null) return;
    return notifyCall(latest.current);
  }, [channelId]);
}

// --- The taskbar or dock number ---

/** Unread mentions and private messages (`pendingAttention`): what asks you to come back. */
export function useDesktopBadge(): void {
  const total = useGatewayStore(pendingAttention);
  useEffect(() => {
    desktop?.setBadgeCount(total);
  }, [total]);
}

// --- The loading screen ---

let notified = false;

/**
 * Tells the desktop app that the real app is now visible, so it removes its loading screen
 * (once per startup). `ready`: it's already known what to paint and with which theme.
 * `withSession`: it also waits for the connection (or for it to fail and the connection
 * notice to say so), so as not to show the empty frame and fill it an instant later.
 */
export function useNotifyLoaded(ready: boolean, withSession: boolean): void {
  // Once notified, the selector doesn't change anymore: a reconnection doesn't repaint the shell.
  const connected = useGatewayStore(
    (state) => notified || state.status === 'ready' || state.status === 'reconnecting',
  );
  const done = ready && (!withSession || connected);
  useEffect(() => {
    if (done) notifyLoaded();
  }, [done]);
}

/**
 * Tells the desktop app right away (once per startup) that what's painted now is what will be
 * seen. For a screen that doesn't wait for anything, like "Klang needs to update".
 */
export function notifyLoaded(): void {
  if (notified || !desktop?.loaded) return;
  notified = true;
  const tell = (): void => {
    desktop.loaded?.();
  };
  // Two frames: in the first this render is painted and in the second it's on screen.
  // Hidden in the tray there are no frames: it's told right away.
  if (document.visibilityState === 'hidden') tell();
  else
    requestAnimationFrame(() => {
      requestAnimationFrame(tell);
    });
}

// --- `klang://` links that open the app (an invite from the browser) ---

/** The only thing the desktop app can ask to open: an invite. */
const LINK_ROUTE = /^\/invite\/([A-Za-z0-9-]{1,32})$/;

/**
 * Navigates to the invite that opened the app from outside, without reloading (docs/01). The
 * main process has already validated it; here it's checked again, because on this side of the
 * bridge a route is a navigation and not just anything is opened, just in case.
 */
export function useDesktopLinks(openInvite: (code: string) => void): void {
  useEffect(
    () =>
      desktop?.onOpenRoute?.((route) => {
        const code = LINK_ROUTE.exec(route)?.[1];
        if (code !== undefined) openInvite(code);
      }),
    [openInvite],
  );
}

// --- New version of the app ---

export const useAppUpdate = create<{ readonly status: UpdateStatus | null }>(() => ({
  status: null,
}));
desktop?.onUpdate((status) => {
  useAppUpdate.setState({ status });
});

export function installUpdate(): void {
  desktop?.installUpdate();
}

/** Whether the app can check by hand (versions before 0.0.7, no). */
export const canCheckForUpdates = typeof desktop?.checkForUpdate === 'function';

export function checkForUpdates(): void {
  desktop?.checkForUpdate?.();
}
