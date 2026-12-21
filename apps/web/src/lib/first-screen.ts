/**
 * What the first screen needs, requested at startup and not when each component mounts.
 *
 * If it's left to the hooks, the chain when opening a conversation is: React paints the shell,
 * the shell asks who you are and shows nothing until it knows, and only **then** the
 * conversation mounts and requests its messages. Two round trips in series, when the messages
 * don't depend on the first one's answer: the cookie is enough. Here both go out at once,
 * while React is still starting.
 *
 * It uses the same options as the hooks (`currentUserQueryOptions`, `messagesQueryOptions`): it's the
 * same cache query, not a copy, with the same retries. If it fails completely, the error stays
 * in the cache and the hook doesn't repeat it on mount (that was the black-screen loop): the
 * shell shows it, with its "Try again".
 */
import { messagesQueryOptions } from '@klang/client/messages';
import type { QueryClient } from '@tanstack/react-query';

import { currentUserQueryOptions } from './session.js';

/** The channel opened with this address, if it's a conversation (DM or server). */
export function channelFromPath(pathname: string): string | null {
  const match = /^\/(?:messages|servers\/\d+)\/(\d+)\/?$/.exec(pathname);
  return match?.[1] ?? null;
}

export function prefetchFirstScreen(queryClient: QueryClient, pathname: string): void {
  // A failure here isn't handled: it stays in the cache and the shell sees it (routes/layout.tsx).
  queryClient.query(currentUserQueryOptions).catch(() => undefined);
  const channel = channelFromPath(pathname);
  if (channel) queryClient.infiniteQuery(messagesQueryOptions(channel)).catch(() => undefined);
}
