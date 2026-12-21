/**
 * Saved messages on the client (docs/02, `saved_messages`; Klang 0.0.19). Shared by the web and
 * the phone (docs/19): each app says how a change is confirmed or a failure told.
 *
 * Two things, separately:
 * - **The ids** of yours (500 at most), so that a message's menu says "Save message" or "Remove
 *   from saved". They're requested **once per session**, the first time a menu needs them, and
 *   from then on kept up to date with `SAVED_MESSAGE_ADD` and `SAVED_MESSAGE_REMOVE` (docs/03),
 *   without polling. A `READY` marks them as stale: what happened while the connection was down
 *   didn't arrive.
 * - **The list**, in pages of 25 by cursor, when it's opened. A message saved in another session
 *   marks it stale (it's requested again if it's open, or when opened); one removed, deleted or
 *   edited is changed in it without asking.
 */
import type { SavedMessagePayload } from '@klang/protocol';
import type { Message, SavedMessageIds, SavedMessagesPage } from '@klang/shared';
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
} from '@tanstack/react-query';

import { api } from './api.js';

export const SAVED_MESSAGE_IDS_KEY = ['saved-messages', 'ids'] as const;
export const SAVED_MESSAGES_LIST_KEY = ['saved-messages', 'list'] as const;

type SavedList = InfiniteData<SavedMessagesPage, string | null>;

const ROUTE = '/api/v1/users/@me/saved-messages';

const fetchIds = async (): Promise<readonly string[]> =>
  (await api.get<SavedMessageIds>(`${ROUTE}/ids`)).ids;

/** The ids of your saved messages, from the last saved to the first. */
export function useSavedMessageIds(enabled = true) {
  return useQuery({
    queryKey: SAVED_MESSAGE_IDS_KEY,
    enabled,
    queryFn: fetchIds,
    // What changes arrives through the gateway: no need to ask again.
    staleTime: Infinity,
  });
}

/**
 * Whether a message is among your saved ones. With a selector: only what concerns **that**
 * message repaints. While the ids haven't arrived, `false` (saving again does nothing, so being
 * wrong there costs nothing).
 */
export function useIsMessageSaved(messageId: string): boolean {
  const { data } = useQuery({
    queryKey: SAVED_MESSAGE_IDS_KEY,
    queryFn: fetchIds,
    staleTime: Infinity,
    select: (ids: readonly string[]) => ids.includes(messageId),
  });
  return data ?? false;
}

/** The list, in pages, once it's opened. */
export function useSavedMessages(enabled: boolean) {
  return useInfiniteQuery({
    queryKey: SAVED_MESSAGES_LIST_KEY,
    enabled,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api.get<SavedMessagesPage>(pageParam === null ? ROUTE : `${ROUTE}?before=${pageParam}`),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    staleTime: Infinity,
  });
}

/**
 * Changes what's cached **without forgetting it was stale**: `setQueryData` clears the
 * `invalidateQueries` mark, and with `staleTime: Infinity` what was marked stale while nobody
 * was looking (a `READY`, a save in another session) would no longer be requested again when
 * opened. It's marked again, without requesting it now (`refetchType: 'none'`).
 */
function changeKeepingStale<T>(
  queryClient: QueryClient,
  key: readonly unknown[],
  change: (data: T) => T,
): void {
  const stale = queryClient.getQueryState(key)?.isInvalidated ?? false;
  queryClient.setQueryData<T>(key, (data) => (data === undefined ? data : change(data)));
  if (stale) void queryClient.invalidateQueries({ queryKey: key, refetchType: 'none' });
}

function withIds(
  queryClient: QueryClient,
  change: (ids: readonly string[]) => readonly string[],
): void {
  changeKeepingStale(queryClient, SAVED_MESSAGE_IDS_KEY, change);
}

function withList(
  queryClient: QueryClient,
  change: (page: SavedMessagesPage) => SavedMessagesPage,
): void {
  changeKeepingStale<SavedList>(queryClient, SAVED_MESSAGES_LIST_KEY, (list) => ({
    ...list,
    pages: list.pages.map(change),
  }));
}

/** Takes a message out of the list (removed, or deleted: it stops showing). */
function removeFromList(queryClient: QueryClient, messageId: string): void {
  withList(queryClient, (page) =>
    page.saved.some((saved) => saved.message.id === messageId)
      ? { ...page, saved: page.saved.filter((saved) => saved.message.id !== messageId) }
      : page,
  );
}

/** `SAVED_MESSAGE_ADD`, from this session or another: into the ids, and the list, as stale. */
export function onSavedMessageAdd(queryClient: QueryClient, { messageId }: SavedMessagePayload) {
  withIds(queryClient, (ids) => (ids.includes(messageId) ? ids : [messageId, ...ids]));
  // The whole message is needed: if the list is open, it's requested again.
  void queryClient.invalidateQueries({ queryKey: SAVED_MESSAGES_LIST_KEY });
}

/** `SAVED_MESSAGE_REMOVE`: out of the ids and the list, without asking. */
export function onSavedMessageRemove(queryClient: QueryClient, { messageId }: SavedMessagePayload) {
  withIds(queryClient, (ids) => ids.filter((id) => id !== messageId));
  removeFromList(queryClient, messageId);
}

/** A deleted message stops showing in the list (its row stays: it counts toward the cap). */
export function onSavedMessageDeleted(queryClient: QueryClient, messageId: string): void {
  removeFromList(queryClient, messageId);
}

/** An edited message shows as it is now, with the reactions the list already had. */
export function onSavedMessageEdited(queryClient: QueryClient, message: Message): void {
  withList(queryClient, (page) =>
    page.saved.some((saved) => saved.message.id === message.id)
      ? {
          ...page,
          saved: page.saved.map((saved) =>
            saved.message.id === message.id
              ? {
                  ...saved,
                  message: {
                    ...message,
                    reactions: saved.message.reactions,
                    pinnedAt: saved.message.pinnedAt,
                  },
                }
              : saved,
          ),
        }
      : page,
  );
}

/** A `READY`: the ids and the list, as stale (docs/03). */
export function onSavedMessagesReady(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: ['saved-messages'] });
}

/** How each app tells a change: the web, a toast; the phone, a toast or a tick. */
export interface SavedMessageNotices {
  /** It's saved (`save`) or removed: the API said yes. */
  readonly onDone: (save: boolean) => void;
  /** The API said no (the cap of 500, or you can no longer see it), or there's no network. */
  readonly onFailed: (error: unknown, save: boolean) => void;
}

/**
 * Saves or removes a message, at once: the menu changes before the API answers (and the
 * list, when removing), with a notice that confirms it; if the API says no, it goes back to how
 * it was and the notice says why.
 */
export function useToggleSavedMessage(notices: SavedMessageNotices) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ message, save }: { message: Message; save: boolean }) =>
      save
        ? api.put(`${ROUTE}/${message.id}`, { channelId: message.channelId })
        : api.delete(`${ROUTE}/${message.id}`),
    onMutate: ({ message, save }) => {
      if (save) {
        withIds(queryClient, (ids) => (ids.includes(message.id) ? ids : [message.id, ...ids]));
      } else {
        withIds(queryClient, (ids) => ids.filter((id) => id !== message.id));
        removeFromList(queryClient, message.id);
      }
    },
    onSuccess: (_response, { save }) => {
      notices.onDone(save);
      // When saving, the list needs the whole message: it's requested when opened (or now, if it is).
      if (save) void queryClient.invalidateQueries({ queryKey: SAVED_MESSAGES_LIST_KEY });
    },
    onError: (error, { message, save }) => {
      // Only that message's change goes back: whatever else arrived meanwhile stays.
      if (save) {
        withIds(queryClient, (ids) => ids.filter((id) => id !== message.id));
      } else {
        withIds(queryClient, (ids) => (ids.includes(message.id) ? ids : [message.id, ...ids]));
        // It goes back to its place in the list: requested again (now, if it's open).
        void queryClient.invalidateQueries({ queryKey: SAVED_MESSAGES_LIST_KEY });
      }
      notices.onFailed(error, save);
    },
  });
}
