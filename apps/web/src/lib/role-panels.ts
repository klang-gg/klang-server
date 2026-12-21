/**
 * Role panels on the client (docs/02, role panels).
 *
 * - **In the conversation** the panel arrives with its message (`Message.rolePanel`) and which
 *   button is yours comes from your roles (`server.me.roleIds`). Pressing changes your roles and
 *   the response brings how they end up, which are painted at once; the `GUILD_MEMBER_UPDATE`
 *   and the rebuilt view arrive afterwards through the gateway with the same thing.
 * - **In Server settings** the list is requested when the section opens and kept up to date
 *   with what each change returns, like the AutoMod rules. The channel's message finds out by
 *   itself (`MESSAGE_CREATE`, `MESSAGE_UPDATE`, `MESSAGE_DELETE`).
 */
import { useGatewayStore } from '@klang/client/gateway-store';
import {
  grantsDangerousPermissions,
  moderationCeiling,
  type CreateRolePanel,
  type UpdateRolePanel,
  type GuildRole,
  type StoredRolePanel,
  type PressResponse,
  type Server,
} from '@klang/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { api } from './api.js';

function panelsKey(guildId: string): readonly unknown[] {
  return ['guilds', guildId, 'role-panels'];
}

export function useRolePanels(guildId: string, enabled: boolean) {
  return useQuery({
    queryKey: panelsKey(guildId),
    queryFn: () => api.get<StoredRolePanel[]>(`/api/v1/guilds/${guildId}/role-panels`),
    enabled,
  });
}

/** Puts or changes a panel in the cached list: newest to oldest (they go by id). */
function withPanel(list: readonly StoredRolePanel[] | undefined, panel: StoredRolePanel) {
  const withoutIt = (list ?? []).filter((p) => p.messageId !== panel.messageId);
  return [...withoutIt, panel].sort((a, b) => (BigInt(a.messageId) > BigInt(b.messageId) ? -1 : 1));
}

export function useSaveRolePanel(guildId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (
      change:
        | { readonly messageId: null; readonly panel: CreateRolePanel }
        | { readonly messageId: string; readonly panel: UpdateRolePanel },
    ) =>
      change.messageId === null
        ? api.post<StoredRolePanel>(`/api/v1/guilds/${guildId}/role-panels`, change.panel)
        : api.patch<StoredRolePanel>(
            `/api/v1/guilds/${guildId}/role-panels/${change.messageId}`,
            change.panel,
          ),
    onSuccess: (panel) => {
      queryClient.setQueryData<StoredRolePanel[]>(panelsKey(guildId), (list) =>
        withPanel(list, panel),
      );
    },
  });
}

export function useDeleteRolePanel(guildId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (messageId: string) =>
      api.delete(`/api/v1/guilds/${guildId}/role-panels/${messageId}`),
    onSuccess: (_nothing, messageId) => {
      queryClient.setQueryData<StoredRolePanel[]>(panelsKey(guildId), (list) =>
        (list ?? []).filter((p) => p.messageId !== messageId),
      );
    },
  });
}

/**
 * Pressing a button. The response is your roles in the server after the change, which are
 * put in your view without waiting for the gateway.
 */
export function usePressRolePanel(guildId: string, channelId: string, messageId: string) {
  return useMutation({
    // `quiere` doesn't travel: it's what is painted while it answers (role-panel.tsx).
    mutationFn: ({ roleId }: { readonly roleId: string; readonly wants: boolean }) =>
      api.post<PressResponse>(`/api/v1/channels/${channelId}/role-panels/${messageId}/press`, {
        roleId,
      }),
    onSuccess: ({ roleIds }) => {
      useGatewayStore.getState().onOwnRoles(guildId, roleIds);
    },
  });
}

/**
 * The height of the lowest role that moderates (docs/04, role panels), with what the
 * client knows: each role's permissions in the server. The channels' overwrites don't travel
 * in full; the API checks those.
 */
export function serverModerationCeiling(roles: readonly GuildRole[]): number {
  return moderationCeiling(
    roles.map((role) => ({
      position: role.position,
      permissions: BigInt(role.permissions),
      channelAllows: 0n,
    })),
  );
}

/**
 * The roles the viewer could put in a panel, top to bottom: below their own (the owner, all)
 * and below all those that moderate, without `@everyone` and without anything dangerous in the
 * server. It's what the editor offers; the API checks it again, plus the overwrites.
 */
export function rolesForPanel(server: Server, userId: string | undefined): GuildRole[] {
  const isOwner = userId !== undefined && server.ownerId === userId;
  const highest = isOwner
    ? Number.POSITIVE_INFINITY
    : server.roles
        .filter((role) => server.me.roleIds.includes(role.id))
        .reduce((max, role) => Math.max(max, role.position), 0);
  const ceiling = serverModerationCeiling(server.roles);
  return server.roles
    .filter(
      (role) =>
        !role.isEveryone &&
        // A bot's managed role is never given to anyone (docs/04, "Bots").
        role.applicationId === undefined &&
        role.position < highest &&
        role.position < ceiling &&
        !grantsDangerousPermissions(BigInt(role.permissions)),
    )
    .sort((a, b) => b.position - a.position);
}
