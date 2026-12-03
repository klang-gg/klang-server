/**
 * The query cache of the whole app. It lives in its own module, and not in `main.tsx`,
 * because the router also reads it: before entering a private route it checks whether
 * there's a session (router.tsx).
 */
import { QueryClient } from '@tanstack/react-query';

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // The client never polls: what changes arrives through the gateway (Phase 2).
      refetchOnWindowFocus: false,
      staleTime: 30_000,
    },
  },
});
