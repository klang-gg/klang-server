/**
 * Where your account is signed in (docs/09; the web's Settings › Security › "Active sessions",
 * the phone's You › Security, docs/19 M1-O), to close the one you don't recognise.
 *
 * The list is fetched when the screen opens and again when the gateway says it changed
 * (`SESSIONS_UPDATE`: a session closed or a sign-in elsewhere) or after a gap (a new `READY`),
 * without polling: each client invalidates `OPEN_SESSIONS_KEY` then. Closing one is painted at
 * once (it leaves the list before the API answers, and comes back if it fails); the gateway sends
 * that device to the sign-in (4012, docs/03). Closing this one is signing out: what that means is
 * each client's (`onClosedHere`).
 */
import type { OpenSession } from '@klang/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { api } from './api.js';

export const OPEN_SESSIONS_KEY = ['open-sessions'] as const;

const DAY_MS = 86_400_000;

export function useOpenSessions() {
  return useQuery({
    queryKey: OPEN_SESSIONS_KEY,
    queryFn: () => api.get<OpenSession[]>('/api/v1/users/@me/sessions'),
    // When the screen opens, always the current list.
    staleTime: 0,
  });
}

/** What each client does when closing fails (the list has already come back). */
interface SessionHooks {
  readonly onFailure: (error: unknown) => void;
}

/** Removes what is closed from the list, at once; if the API says no, it comes back. */
function useOptimisticRemoval() {
  const queryClient = useQueryClient();
  return {
    remove: async (keep: (session: OpenSession) => boolean) => {
      await queryClient.cancelQueries({ queryKey: OPEN_SESSIONS_KEY });
      const before = queryClient.getQueryData<OpenSession[]>(OPEN_SESSIONS_KEY);
      queryClient.setQueryData<OpenSession[]>(OPEN_SESSIONS_KEY, before?.filter(keep));
      return { before };
    },
    restore: (context: { before?: OpenSession[] | undefined } | undefined) => {
      queryClient.setQueryData(OPEN_SESSIONS_KEY, context?.before);
    },
    refetch: () => queryClient.invalidateQueries({ queryKey: OPEN_SESSIONS_KEY }),
  };
}

/** Closes one session. This device's is signing out: `onClosedHere` once the API agrees. */
export function useCloseSession({
  onFailure,
  onClosedHere,
}: SessionHooks & { readonly onClosedHere: () => void }) {
  const list = useOptimisticRemoval();
  return useMutation({
    mutationFn: (session: OpenSession) => api.delete(`/api/v1/users/@me/sessions/${session.id}`),
    onMutate: (session) => list.remove((other) => other.id !== session.id),
    onError: (error, _session, context) => {
      list.restore(context);
      onFailure(error);
    },
    onSuccess: (_response, session) => {
      if (session.current) onClosedHere();
    },
    onSettled: (_response, _error, session) => {
      if (!session.current) void list.refetch();
    },
  });
}

/** Closes every session but this one. */
export function useCloseOtherSessions({ onFailure }: SessionHooks) {
  const list = useOptimisticRemoval();
  return useMutation({
    mutationFn: () => api.delete('/api/v1/users/@me/sessions'),
    onMutate: () => list.remove((session) => session.current),
    onError: (error, _variables, context) => {
      list.restore(context);
      onFailure(error);
    },
    onSettled: () => {
      void list.refetch();
    },
  });
}

/**
 * How a session is named, as a key under the web's `security.sessions` and its values: "Chrome on
 * Windows", "Desktop app on macOS", "Mobile app on iOS"… with whatever is known.
 */
export type SessionName =
  | { readonly key: 'app' }
  | { readonly key: 'appOn'; readonly os: string }
  | { readonly key: 'mobileApp' }
  | { readonly key: 'mobileAppOn'; readonly os: string }
  | { readonly key: 'browserOn'; readonly browser: string; readonly os: string }
  | { readonly key: 'browser'; readonly browser: string }
  | { readonly key: 'unknownBrowserOn'; readonly os: string }
  | { readonly key: 'unknown' };

export function sessionName(session: Pick<OpenSession, 'device' | 'browser' | 'os'>): SessionName {
  if (session.device === 'desktop-app') {
    return session.os === null ? { key: 'app' } : { key: 'appOn', os: session.os };
  }
  if (session.device === 'mobile-app') {
    return session.os === null ? { key: 'mobileApp' } : { key: 'mobileAppOn', os: session.os };
  }
  if (session.browser !== null && session.os !== null) {
    return { key: 'browserOn', browser: session.browser, os: session.os };
  }
  if (session.browser !== null) return { key: 'browser', browser: session.browser };
  if (session.os !== null) return { key: 'unknownBrowserOn', os: session.os };
  return { key: 'unknown' };
}

/**
 * Whether it was used today. Last activity has one-day precision (docs/02), so the list says
 * "Active today" or "Active 3 days ago", never a time.
 */
export function activeToday(session: Pick<OpenSession, 'lastActiveAt'>, now: number): boolean {
  return now - Date.parse(session.lastActiveAt) < DAY_MS;
}
