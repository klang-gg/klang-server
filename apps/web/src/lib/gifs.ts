/**
 * Searching GIFs, always through our API (packages/shared/src/gifs.ts), and the saved GIFs
 * (docs/02, `gif_favorites`).
 *
 * The saved ones are requested **once per session**, when the picker opens, and from then on
 * kept up to date with the gateway events (`GIF_FAVORITE_ADD` and `GIF_FAVORITE_REMOVE`,
 * docs/03): saving one on the laptop shows it on the phone without asking again and without
 * polling. A `READY` marks them as stale (what happened while the connection
 * was down didn't arrive) and they're requested again the next time it opens.
 */
import type { Gif, FavoriteGif, GifPage } from '@klang/shared';
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';

import { api } from './api.js';

export function useGifs(query: string, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: ['gifs', query],
    enabled,
    initialPageParam: 1,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ page: String(pageParam) });
      if (query !== '') params.set('q', query);
      return api.get<GifPage>(`/api/v1/gifs?${params.toString()}`);
    },
    getNextPageParam: (last) => last.next ?? undefined,
    // The same for a while: the server already caches it, and so reopening is instant.
    staleTime: 5 * 60_000,
    retry: false,
  });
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
export function toFavoriteGif(gif: Gif): FavoriteGif {
  return {
    id: gif.id,
    title: gif.title.slice(0, 200),
    url: gif.url,
    preview: gif.preview,
    poster: gif.poster,
    width: gif.width,
    height: gif.height,
    createdAt: new Date().toISOString(),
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
          // In its previous place, which is the one of its date.
          queryClient.setQueryData<FavoriteGif[]>(FAVORITE_GIFS_KEY, (list) =>
            list === undefined
              ? list
              : [...list.filter((other) => other.id !== gif.id), prior].sort((a, b) =>
                  b.createdAt.localeCompare(a.createdAt),
                ),
          );
        }
      }
    },
  });
}
