/**
 * A server's custom invite link (Tier 2, docs/06): read it, set it and remove it from
 * Server settings › Invites. Only those with `MANAGE_GUILD` see it.
 */
import type { CustomInvite } from '@klang/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { api } from './api.js';

const queryKey = (guildId: string) => ['servers', guildId, 'custom-invite'] as const;

export function useCustomInvite(guildId: string, enabled: boolean) {
  return useQuery({
    queryKey: queryKey(guildId),
    queryFn: () => api.get<CustomInvite>(`/api/v1/guilds/${guildId}/custom-invite`),
    enabled,
    // The uses change with every join: when the section opens it is requested again, without
    // waiting for the cache to expire (no event arrives through the gateway).
    refetchOnMount: 'always',
  });
}

/** Set it or change it; what comes back is already what was saved and is painted without asking again. */
export function useSetCustomInvite(guildId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (code: string) =>
      api.put<CustomInvite>(`/api/v1/guilds/${guildId}/custom-invite`, { code }),
    onSuccess: (invite) => {
      queryClient.setQueryData(queryKey(guildId), invite);
    },
  });
}

export function useRemoveCustomInvite(guildId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.delete(`/api/v1/guilds/${guildId}/custom-invite`),
    onSuccess: () => {
      queryClient.setQueryData<CustomInvite>(queryKey(guildId), { code: null, uses: 0 });
    },
  });
}
