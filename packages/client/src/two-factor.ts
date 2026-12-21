/**
 * Whether your account has two-step verification on (docs/19, M1-O). It doesn't travel in the
 * user: it comes from Better Auth's session (`GET /api/auth/get-session`), as the web's
 * `useTwoFactor` reads it with its auth client. The phone asks for it when You › Account or You ›
 * Security opens, and takes it as stale on your `USER_UPDATE`, so turning it on or off elsewhere
 * shows there.
 */
import { useQuery } from '@tanstack/react-query';

import { api } from './api.js';

export const TWO_FACTOR_KEY = ['auth', 'two-factor'] as const;

interface AuthSession {
  readonly user?: { readonly twoFactorEnabled?: boolean | null } | null;
}

export function useTwoFactorEnabled() {
  return useQuery({
    queryKey: TWO_FACTOR_KEY,
    queryFn: async () => {
      const session = await api.get<AuthSession | null>('/api/auth/get-session');
      return session?.user?.twoFactorEnabled === true;
    },
    staleTime: 0,
  });
}
