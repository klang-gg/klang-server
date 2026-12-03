/**
 * A server's AutoMod on the client (docs/02, AutoMod): the rules for Settings ›
 * AutoMod. They don't travel through the gateway: they're requested when the section opens
 * and kept up to date with what each change returns, like the emoji list with its author.
 */
import type { AutomodRule, AutomodRuleInput } from '@klang/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { api } from './api.js';

function rulesKey(guildId: string): readonly unknown[] {
  return ['guilds', guildId, 'automod'];
}

export function useAutomodRules(guildId: string, enabled: boolean) {
  return useQuery({
    queryKey: rulesKey(guildId),
    queryFn: () => api.get<AutomodRule[]>(`/api/v1/guilds/${guildId}/automod/rules`),
    enabled,
  });
}

/** Puts or changes a rule in the cached list, in its place (they go by id). */
function withRule(list: readonly AutomodRule[] | undefined, rule: AutomodRule) {
  const withoutIt = (list ?? []).filter((r) => r.id !== rule.id);
  return [...withoutIt, rule].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
}

export function useSaveAutomodRule(guildId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      rule,
    }: {
      /** Without id, a new one. */
      readonly id: string | null;
      readonly rule: AutomodRuleInput | { readonly enabled: boolean };
    }) =>
      id === null
        ? api.post<AutomodRule>(`/api/v1/guilds/${guildId}/automod/rules`, rule)
        : api.patch<AutomodRule>(`/api/v1/guilds/${guildId}/automod/rules/${id}`, rule),
    onSuccess: (rule) => {
      queryClient.setQueryData<AutomodRule[]>(rulesKey(guildId), (list) => withRule(list, rule));
    },
  });
}

export function useDeleteAutomodRule(guildId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.delete(`/api/v1/guilds/${guildId}/automod/rules/${id}`),
    onSuccess: (_nothing, id) => {
      queryClient.setQueryData<AutomodRule[]>(rulesKey(guildId), (list) =>
        (list ?? []).filter((r) => r.id !== id),
      );
    },
  });
}
