/**
 * What you have in common with someone: servers and friends (`GET /users/:id/mutuals`).
 * Shown by their profile (the dialog's tabs) and the right column of a DM.
 */
import { mutualsSchema, type Mutuals } from '@klang/shared';
import { useQuery } from '@tanstack/react-query';

import { api } from './api.js';

/**
 * Requested when the profile opens, without waiting to paint it: the card shows up at once
 * and the tabs put their number when it arrives. Valid for five minutes: it doesn't change
 * every minute, and there's no event that tells (opening again is enough). Not requested
 * for yourself.
 */
export function useMutuals(
  userId: string,
  { enabled = true }: { readonly enabled?: boolean } = {},
) {
  return useQuery({
    queryKey: ['users', userId, 'mutuals'],
    queryFn: async () =>
      mutualsSchema.parse(await api.get<Mutuals>(`/api/v1/users/${userId}/mutuals`)),
    staleTime: 5 * 60_000,
    enabled,
    // A 404 (you have nothing to do with each other) isn't fixed by retrying.
    retry: false,
  });
}
