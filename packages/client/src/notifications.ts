/**
 * The bell (docs/00): the counter, the list and the jump to the message. Shared by the web
 * (the inbox's Notifications tab) and the phone (the Inbox tab, docs/19).
 *
 * The counter arrives in the READY and moves with the gateway; the list doesn't travel in the
 * READY and is requested when the bell opens. What's read is always decided by the server
 * (`NOTIFICATIONS_READ`): that way two tabs, or reading the channel, don't throw the count
 * off.
 */
import type { Notification } from '@klang/shared';
import { create } from 'zustand';

import { api } from './api.js';

interface NotificationsState {
  readonly unread: number;
  readonly items: readonly Notification[];
  /** Whether the first page has already been requested since the last READY. */
  readonly loaded: boolean;
  readonly loading: boolean;
  readonly hasMore: boolean;
  /** A message to jump to as soon as its conversation is open. */
  readonly jumpTo: { readonly channelId: string; readonly messageId: string } | null;
}

const PAGE = 30;

export const useNotificationBell = create<NotificationsState>(() => ({
  unread: 0,
  items: [],
  loaded: false,
  loading: false,
  hasMore: false,
  jumpTo: null,
}));

/**
 * The ones marked as read that weren't in the list. Either they're from before connecting
 * (the READY counts them) or they haven't arrived yet: a mention is taken as read when its
 * channel is read, and that notice can get ahead of the notification's, which writes another
 * request. They're subtracted anyway and, if the notification arrives afterwards, what was
 * subtracted is given back: it wasn't one of the READY's. That's why the count can go below
 * zero for a moment (it's painted as zero).
 */
const readUnseen = new Set<string>();
const MAX_REMEMBERED = 200;

/** After connecting (or reconnecting): the new count, and the list will be requested again. */
export const onNotificationsReady = (unread: number): void => {
  readUnseen.clear();
  useNotificationBell.setState({ unread, items: [], loaded: false, hasMore: false });
};

export const onNotificationCreate = (n: Notification): void => {
  const state = useNotificationBell.getState();
  const early = readUnseen.delete(n.id);
  const added = early && !n.read ? { ...n, read: true } : n;
  useNotificationBell.setState({
    // Early: it was subtracted without being counted, and that is given back; it's already read.
    unread: early || !n.read ? state.unread + 1 : state.unread,
    items: state.loaded ? [added, ...state.items] : state.items,
  });
};

/**
 * Deleted messages (`MESSAGE_DELETE`, `MESSAGE_DELETE_BULK`): their text leaves the open bell,
 * as the API already removed it from the rows (docs/09, the 0.0.22 review).
 */
export const onMessagesDeleted = (messageIds: readonly string[]): void => {
  const state = useNotificationBell.getState();
  const deleted = new Set(messageIds);
  if (!state.items.some((n) => n.messageId !== null && deleted.has(n.messageId))) return;
  useNotificationBell.setState({
    items: state.items.map((n) => {
      if (n.messageId === null || !deleted.has(n.messageId) || n.data.excerpt === undefined) {
        return n;
      }
      const { excerpt: _excerpt, ...data } = n.data;
      return { ...n, data };
    }),
  });
};

/** `null` means "all". The ids are only those that have just become read. */
export const onNotificationsRead = (ids: readonly string[] | null): void => {
  const state = useNotificationBell.getState();
  if (ids === null) {
    readUnseen.clear();
    useNotificationBell.setState({
      unread: 0,
      items: state.items.map((n) => ({ ...n, read: true })),
    });
    return;
  }
  const inList = new Map(state.items.map((n) => [n.id, n]));
  let subtract = 0;
  for (const id of ids) {
    const seen = inList.get(id);
    if (seen) {
      // Already read here (with "Mark all as read", at once): it isn't subtracted twice.
      if (!seen.read) subtract += 1;
      continue;
    }
    subtract += 1;
    if (readUnseen.size >= MAX_REMEMBERED) readUnseen.clear();
    readUnseen.add(id);
  }
  const read = new Set(ids);
  useNotificationBell.setState({
    unread: state.unread - subtract,
    items: state.items.map((n) => (read.has(n.id) ? { ...n, read: true } : n)),
  });
};

/** The first page, or the next one. */
export async function loadNotifications(): Promise<void> {
  const state = useNotificationBell.getState();
  if (state.loading) return;
  const last = state.loaded ? state.items.at(-1)?.id : undefined;
  useNotificationBell.setState({ loading: true });
  try {
    const page = await api.get<Notification[]>(
      `/api/v1/users/@me/notifications${last ? `?before=${last}` : ''}`,
    );
    const now = useNotificationBell.getState();
    const seen = new Set(now.items.map((n) => n.id));
    useNotificationBell.setState({
      items: [...now.items, ...page.filter((n) => !seen.has(n.id))],
      loaded: true,
      hasMore: page.length === PAGE,
    });
  } finally {
    useNotificationBell.setState({ loading: false });
  }
}

export function markNotificationsRead(ids?: readonly string[]): void {
  // "All" is seen at once: the server will mark them all anyway, and its `NOTIFICATIONS_READ`
  // (which always arrives, even if none were left) confirms it.
  if (!ids) onNotificationsRead(null);
  void api.post('/api/v1/users/@me/notifications/read', ids ? { ids } : {});
}

export const jumpToMessage = (channelId: string, messageId: string): void => {
  useNotificationBell.setState({ jumpTo: { channelId, messageId } });
};
export const jumpDone = (): void => {
  useNotificationBell.setState({ jumpTo: null });
};
