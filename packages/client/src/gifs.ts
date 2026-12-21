/**
 * GIFs (KLIPY), shared by the web's picker and the phone's (docs/19, M1-S): searching them,
 * always through our API (packages/shared/src/gifs.ts; the key never leaves the server), and
 * the saved GIFs (docs/02, `gif_favorites`).
 *
 * The saved ones are requested **once per session**, when the picker opens, and from then on
 * kept up to date with the gateway events (`GIF_FAVORITE_ADD` and `GIF_FAVORITE_REMOVE`,
 * docs/03): saving one on the laptop shows it on the phone without asking again and without
 * polling. A `READY` marks them as stale (what happened while the connection was down didn't
 * arrive) and they're requested again the next time it opens.
 *
 * Sending one is a message whose content is the clip's URL (`gifMessageContent` in
 * @klang/shared), by the same path as any other: the same `nonce` and the same optimistic row.
 */
import { GatewayEvent, type GifFavoriteRemovePayload } from '@klang/protocol';
import { ErrorCode, type FavoriteGif, type Gif, type GifPage } from '@klang/shared';
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';

import { ApiRequestError, api } from './api.js';

/** How long to wait after typing stops before searching. */
export const GIF_SEARCH_DEBOUNCE_MS = 300;

/** What it takes to send a GIF: the clip and its dimensions. */
export type GifToSend = Pick<Gif, 'url' | 'width' | 'height'>;

/** `GET /gifs`: a page of the search, or of what's trending if nothing is searched. */
export function gifsPath(query: string, page: number): string {
  const params = new URLSearchParams({ page: String(page) });
  if (query !== '') params.set('q', query);
  return `/api/v1/gifs?${params.toString()}`;
}

export function useGifs(query: string, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: ['gifs', query],
    enabled,
    initialPageParam: 1,
    queryFn: ({ pageParam }) => api.get<GifPage>(gifsPath(query, pageParam)),
    getNextPageParam: (last) => last.next ?? undefined,
    // The same for a while: the server already caches it, and so reopening is instant.
    staleTime: 5 * 60_000,
    retry: false,
  });
}

/** The API has no GIFs right now (no key, or KLIPY isn't answering): said apart from a failure. */
export function gifsUnavailable(error: unknown): boolean {
  return error instanceof ApiRequestError && error.status === 503;
}

// --- Saved ---

export const FAVORITE_GIFS_KEY = ['gifs', 'favorites'] as const;

/** From newest to oldest, as the API gives them. */
export function useFavoriteGifs(enabled: boolean) {
  return useQuery({
    queryKey: FAVORITE_GIFS_KEY,
    enabled,
    queryFn: async () =>
      (await api.get<{ gifs: FavoriteGif[] }>('/api/v1/users/@me/gif-favorites')).gifs,
    // What changes arrives through the gateway: no need to ask again.
    staleTime: Infinity,
  });
}

/** What is saved of a GIF from the search. */
export function toFavoriteGif(gif: Gif, now: Date = new Date()): FavoriteGif {
  return {
    id: gif.id,
    title: gif.title.slice(0, 200),
    url: gif.url,
    preview: gif.preview,
    poster: gif.poster,
    width: gif.width,
    height: gif.height,
    createdAt: now.toISOString(),
  };
}

/** A saved GIF (here or in another session): at the very top, without repeating it. */
export function onGifFavorited(queryClient: QueryClient, gif: FavoriteGif): void {
  queryClient.setQueryData<FavoriteGif[]>(FAVORITE_GIFS_KEY, (list) =>
    list === undefined ? list : [gif, ...list.filter((other) => other.id !== gif.id)],
  );
}

export function onGifUnfavorited(queryClient: QueryClient, id: string): void {
  queryClient.setQueryData<FavoriteGif[]>(FAVORITE_GIFS_KEY, (list) =>
    list?.filter((gif) => gif.id !== id),
  );
}

/** A removed GIF that the API didn't let go: back in its place, the one of its date. */
export function withFavoriteBack(
  list: readonly FavoriteGif[],
  prior: FavoriteGif,
): readonly FavoriteGif[] {
  return [...list.filter((other) => other.id !== prior.id), prior].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt),
  );
}

/** You already have the 500 that fit (`MAX_FAVORITE_GIFS`): the picker says so. */
export function gifFavoritesFull(error: unknown): boolean {
  return error instanceof ApiRequestError && error.code === ErrorCode.GIF_FAVORITES_FULL;
}

/**
 * Saves or removes a GIF, at once: the heart changes before the API answers, and if it says
 * no, it goes back to how it was.
 */
export function useToggleFavoriteGif() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ gif, save }: { gif: FavoriteGif; save: boolean }) => {
      const route = `/api/v1/users/@me/gif-favorites/${encodeURIComponent(gif.id)}`;
      return save
        ? api.put(route, {
            title: gif.title,
            url: gif.url,
            preview: gif.preview,
            poster: gif.poster,
            width: gif.width,
            height: gif.height,
          })
        : api.delete(route);
    },
    onMutate: ({ gif, save }) => {
      const previous = queryClient.getQueryData<FavoriteGif[]>(FAVORITE_GIFS_KEY);
      if (save) onGifFavorited(queryClient, gif);
      else onGifUnfavorited(queryClient, gif.id);
      return { previous };
    },
    onError: (_error, { gif, save }, context) => {
      // Only that GIF's change goes back: whatever else arrived meanwhile stays.
      if (save) {
        onGifUnfavorited(queryClient, gif.id);
      } else {
        const prior = context?.previous?.find((other) => other.id === gif.id);
        if (prior) {
          queryClient.setQueryData<FavoriteGif[]>(FAVORITE_GIFS_KEY, (list) =>
            list === undefined ? list : [...withFavoriteBack(list, prior)],
          );
        }
      }
    },
  });
}

/**
 * The gateway's events for the saved GIFs, for an app's `onEvent` (the phone's; the web has
 * them in its own switch): what another session saved or removed, in the list at once.
 */
export function onGifFavoritesEvent(event: string, data: unknown, queryClient: QueryClient): void {
  if (event === GatewayEvent.GIF_FAVORITE_ADD) onGifFavorited(queryClient, data as FavoriteGif);
  else if (event === GatewayEvent.GIF_FAVORITE_REMOVE) {
    onGifUnfavorited(queryClient, (data as GifFavoriteRemovePayload).id);
  }
}

/** After a `READY`, the saved GIFs as stale: asked again the next time the picker opens. */
export function onGifFavoritesReady(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: FAVORITE_GIFS_KEY });
}
